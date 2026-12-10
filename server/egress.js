import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, connect, isIP } from 'node:net';

const connectTimeout = 10_000;
const idleTimeout = 120_000;
const maxDnsLookups = 64;
const blocked = new BlockList();
const globalIPv6 = new BlockList();

for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['168.63.129.16', 32], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');

globalIPv6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20],
]) blocked.addSubnet(address, prefix, 'ipv6');

const specialSuffixes = new Set([
  'localhost', 'local', 'localdomain', 'internal', 'intranet', 'corp', 'lan',
  'home', 'arpa', 'alt', 'onion', 'invalid', 'test', 'example',
]);
const hopHeaders = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'x-orbit-proxy-error',
]);

class ProxyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class PinnedHttpAgent extends http.Agent {
  getName(options) {
    // The default key includes the pinned address and port. Keep virtual hosts separate too.
    return `${super.getName(options)}:${options.orbitAuthority}`;
  }

  addRequest(request, options) {
    if (this.totalSocketCount >= this.maxTotalSockets) {
      const key = this.getName(options);
      const reusable = this.freeSockets[key]?.some((socket) => !socket.destroyed);
      if (!reusable) {
        // Closing one idle connection lets the Agent service the newly queued destination.
        const spare = Object.values(this.freeSockets).flat().find((socket) => !socket.destroyed);
        spare?.destroy();
      }
    }
    return super.addRequest(request, options);
  }

  keepSocketAlive(socket) {
    // Same-destination requests already have first claim before this hook runs.
    if (this.totalSocketCount >= this.maxTotalSockets && Object.keys(this.requests).length) return false;
    return super.keepSocketAlive(socket);
  }
}

function isPublic(address, family) {
  if (isIP(address) !== family) return false;
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function isPublicName(hostname) {
  const labels = hostname.split('.');
  return hostname.length <= 253 && labels.length >= 2 && !specialSuffixes.has(labels.at(-1)) &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function parseTarget(rawUrl, type) {
  try {
    const tunnel = type === 'connect';
    if (tunnel && !/^(?:\[[a-f0-9:.]+\]|[a-z0-9.-]+):[0-9]{1,5}$/i.test(rawUrl)) throw Error();
    const url = new URL(tunnel ? `https://${rawUrl}` : rawUrl);
    const protocols = type === 'upgrade' ? ['ws:', 'http:'] : [tunnel ? 'https:' : 'http:'];
    if (!protocols.includes(url.protocol) || url.username || url.password || url.hash) throw Error();

    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const port = Number(url.port || (tunnel ? 443 : 80));
    if (port < 1 || port > 65_535) throw Error();
    url.hostname = isIP(host) === 6 ? `[${host}]` : host;
    const authority = `${url.hostname}:${port}`;
    return { host, port, authority, url };
  } catch {
    throw new ProxyError(400, 'Invalid browsing destination.');
  }
}

async function withDnsDeadline(query) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ProxyError(504, 'Name resolution timed out.')), connectTimeout);
      timer.unref();
    });
    return await Promise.race([query, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createPublicResolver(resolveAll = lookup) {
  const pending = new Map();
  return async (host) => {
    const family = isIP(host);
    if (family) {
      if (!isPublic(host, family)) throw new ProxyError(403, 'This destination is blocked.');
      return { address: host, family };
    }

    try {
      if (!pending.has(host)) {
        if (pending.size >= maxDnsLookups) throw new ProxyError(503, 'The browser network is busy.');
        const query = resolveAll(`${host}.`, { all: true });
        const clear = () => pending.delete(host);
        // Keep the slot until the OS lookup finishes, even if callers have timed out.
        void query.then(clear, clear);
        pending.set(host, withDnsDeadline(query));
      }
      const records = await pending.get(host);
      if (!records.length || records.some(({ address, family }) => !isPublic(address, family))) {
        throw new ProxyError(403, 'This destination is blocked.');
      }
      // Return a numeric address so connecting cannot trigger a second DNS lookup.
      return records.find((record) => record.family === 4) ?? records[0];
    } catch (error) {
      if (error instanceof ProxyError) throw error;
      throw new ProxyError(502, 'Could not resolve the destination.');
    }
  };
}

function cleanHeaders(headers, upgrade = false) {
  const named = new Set(String(headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()));
  const clean = Object.fromEntries(Object.entries(headers).filter(([name]) => !hopHeaders.has(name) && !named.has(name)));
  if (upgrade) {
    clean.connection = 'Upgrade';
    clean.upgrade = 'websocket';
  }
  return clean;
}

function socketResponse(socket, status, headers = {}, body = '') {
  if (socket.destroyed) return;
  const lines = [`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}`];
  for (const [name, values] of Object.entries(headers)) {
    for (const value of [values].flat()) lines.push(`${name}: ${value}`);
  }
  return socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
}

function failSocket(socket, error) {
  const status = error instanceof ProxyError ? error.status : 502;
  const message = error instanceof ProxyError ? error.message : 'Could not connect to the destination.';
  socketResponse(socket, status, {
    connection: 'close',
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(message),
  }, message);
  socket.end();
}

function pipeSockets(client, remote, clientHead, remoteHead = Buffer.alloc(0)) {
  client.setTimeout(idleTimeout, () => client.destroy());
  remote.setTimeout(idleTimeout, () => remote.destroy());
  client.on('error', () => remote.destroy());
  remote.on('error', () => client.destroy());
  client.on('close', () => remote.destroy());
  remote.on('close', (hadError) => { if (hadError) client.destroy(); });
  if (clientHead.length) remote.write(clientHead);
  if (remoteHead.length) client.write(remoteHead);
  client.pipe(remote);
  remote.pipe(client);
}

function boundConnection(request) {
  const timer = setTimeout(() => request.destroy(new ProxyError(504, 'Connecting to the destination timed out.')), connectTimeout);
  const clear = () => clearTimeout(timer);
  timer.unref();
  request.once('socket', (socket) => {
    if (socket.encrypted) socket.once('secureConnect', clear);
    else if (socket.connecting) socket.once('connect', clear);
    else clear();
  });
  request.once('close', clear);
  return request;
}

function readUpstream(value, hostnames) {
  if (!value) return null;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The trusted browsing proxy must be an HTTP or HTTPS origin.');
  }
  const hosts = new Set(hostnames.map((name) => name.trim().toLowerCase().replace(/\.$/, '')));
  if (hosts.size === 0 || [...hosts].some((name) => !isPublicName(name) || isIP(name))) {
    throw new Error('The trusted browsing proxy requires an explicit list of public hostnames.');
  }
  const auth = url.username || url.password
    ? `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`
    : null;
  return {
    client: url.protocol === 'https:' ? https : http,
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    hosts,
    auth,
  };
}

export async function createEgressProxy({ localTargetPort, trustedUpstream, upstreamHosts = [] } = {}) {
  let upstream;
  try {
    upstream = readUpstream(trustedUpstream, upstreamHosts);
  } catch {
    throw new Error('Configure the trusted browsing proxy with an HTTP or HTTPS origin and exact public hostnames.');
  }
  if (localTargetPort !== undefined && (!Number.isInteger(localTargetPort) || localTargetPort < 1 || localTargetPort > 65_535)) {
    throw new Error('The local test target must have a valid TCP port.');
  }

  const resolvePublic = createPublicResolver();
  const directAgents = new WeakMap();
  function directAgent(socket) {
    if (!directAgents.has(socket)) {
      // A browser connection can reuse its own sockets, without sharing them with other clients.
      const agent = new PinnedHttpAgent({ keepAlive: true, maxTotalSockets: 6, maxFreeSockets: 1, timeout: 5_000 });
      directAgents.set(socket, agent);
      socket.once('close', () => agent.destroy());
    }
    return directAgents.get(socket);
  }

  async function route(rawUrl, type) {
    const target = parseTarget(rawUrl, type);
    if (target.host === '127.0.0.1' && target.port === localTargetPort) {
      return { target, address: target.host, family: 4 };
    }
    // Chromium may tunnel an ordinary WebSocket over port 80, in addition to TLS on port 443.
    if ((target.port !== 80 && (type !== 'connect' || target.port !== 443)) ||
        (!isIP(target.host) && !isPublicName(target.host))) {
      throw new ProxyError(403, 'This destination is blocked.');
    }
    if (upstream) {
      // In this mode the administrator's upstream proxy must enforce the resolved destination policy.
      if (!upstream.hosts.has(target.host)) throw new ProxyError(403, 'This host is outside the browsing policy.');
      return { target, upstream };
    }
    return { target, ...await resolvePublic(target.host) };
  }

  function requestTarget(req, routeInfo, upgrade = false) {
    const { target, address, family, upstream } = routeInfo;
    const headers = cleanHeaders(req.headers, upgrade);
    headers.host = target.url.host;
    if (upstream?.auth) headers['proxy-authorization'] = upstream.auth;
    return boundConnection((upstream?.client ?? http).request({
      hostname: upstream?.hostname ?? address,
      port: upstream?.port ?? target.port,
      family,
      method: req.method,
      path: upstream ? target.url.href.replace(/^ws:/, 'http:') : `${target.url.pathname}${target.url.search}`,
      headers,
      orbitAuthority: target.authority,
      agent: upstream || upgrade ? false : directAgent(req.socket),
    }));
  }

  const server = http.createServer({ headersTimeout: 15_000, requestTimeout: 30_000 }, async (req, res) => {
    function fail(error) {
      if (res.headersSent) return res.destroy();
      const status = error instanceof ProxyError ? error.status : 502;
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8', connection: 'close', 'x-orbit-proxy-error': '1',
      });
      res.end(error instanceof ProxyError ? error.message : 'Could not connect to the destination.');
    }
    try {
      const destination = await route(req.url, 'http');
      if (res.destroyed) return;
      const outgoing = requestTarget(req, destination);
      outgoing.setTimeout(idleTimeout, () => outgoing.destroy(new ProxyError(504, 'The destination timed out.')));
      outgoing.on('error', fail);
      outgoing.on('response', (response) => {
        response.on('error', () => res.destroy());
        res.writeHead(response.statusCode, cleanHeaders(response.headers));
        response.pipe(res);
      });
      res.on('close', () => { if (!res.writableFinished) outgoing.destroy(); });
      req.pipe(outgoing);
    } catch (error) { fail(error); }
  });

  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy());
    client.pause();
    try {
      const { target, address, family, upstream } = await route(req.url, 'connect');
      if (client.destroyed) return;
      if (upstream) {
        const headers = { host: target.authority };
        if (upstream.auth) headers['proxy-authorization'] = upstream.auth;
        const outgoing = boundConnection(upstream.client.request({
          hostname: upstream.hostname, port: upstream.port, method: 'CONNECT',
          path: target.authority, headers, agent: false,
        }));
        outgoing.setTimeout(connectTimeout, () => outgoing.destroy(new ProxyError(504, 'The trusted proxy timed out.')));
        outgoing.on('error', (error) => failSocket(client, error));
        outgoing.on('connect', (response, remote, remoteHead) => {
          if (response.statusCode !== 200 || client.destroyed) {
            remote.destroy();
            failSocket(client, new ProxyError(502, 'The trusted proxy refused the destination.'));
            return;
          }
          socketResponse(client, 200);
          pipeSockets(client, remote, head, remoteHead);
        });
        client.once('close', () => outgoing.destroy());
        outgoing.end();
        return;
      }

      const remote = connect({ host: address, port: target.port, family });
      const onConnectError = (error) => failSocket(client, error);
      remote.once('error', onConnectError);
      remote.setTimeout(connectTimeout, () => remote.destroy(new ProxyError(504, 'Connecting to the destination timed out.')));
      client.once('close', () => remote.destroy());
      remote.once('connect', () => {
        remote.off('error', onConnectError);
        if (client.destroyed) return remote.destroy();
        remote.removeAllListeners('timeout');
        socketResponse(client, 200);
        pipeSockets(client, remote, head);
      });
    } catch (error) { failSocket(client, error); }
  });

  server.on('upgrade', async (req, client, head) => {
    client.on('error', () => client.destroy());
    client.pause();
    try {
      if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
        throw new ProxyError(400, 'Only WebSocket upgrades are supported.');
      }
      const destination = await route(req.url, 'upgrade');
      if (client.destroyed) return;
      const outgoing = requestTarget(req, destination, true);
      outgoing.setTimeout(connectTimeout, () => outgoing.destroy(new ProxyError(504, 'The destination timed out.')));
      outgoing.on('error', (error) => failSocket(client, error));
      outgoing.on('response', (response) => {
        response.resume();
        failSocket(client, new ProxyError(502, 'The destination declined the WebSocket connection.'));
      });
      outgoing.on('upgrade', (response, remote, remoteHead) => {
        if (client.destroyed) return remote.destroy();
        socketResponse(client, 101, cleanHeaders(response.headers, true));
        pipeSockets(client, remote, head, remoteHead);
      });
      client.once('close', () => outgoing.destroy());
      outgoing.end();
    } catch (error) { failSocket(client, error); }
  });

  const sockets = new Set();
  server.maxConnections = 512;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
