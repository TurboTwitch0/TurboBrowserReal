import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { open, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright';
import { WebSocketServer, WebSocket } from 'ws';
import { createAccess, createClientAddress, createRateLimiter } from './access.js';
import { createBrowserSession } from './browser.js';
import { createEgressProxy } from './egress.js';
import { createDownloadScratch } from './scratch.js';

const production = process.argv.includes('--production') || process.env.NODE_ENV === 'production';
const testing = !production && process.env.NODE_ENV === 'test';
const authRequired = production || (testing && process.env.ORBIT_TEST_SPLIT_AUTH === '1');
const host = process.env.ORBIT_HOST || '127.0.0.1';
const port = Number(process.env.ORBIT_PORT ?? process.env.PORT ?? 3001);
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const sandbox = process.env.ORBIT_CHROMIUM_SANDBOX !== '0';
const trusted = process.env.ORBIT_TRUST_PLATFORM_PROXY === '1';
const upstream = trusted ? process.env.HTTPS_PROXY || process.env.https_proxy : undefined;
const origin = authRequired ? process.env.ORBIT_ORIGIN : undefined;
const maxSessions = Number(process.env.ORBIT_MAX_SESSIONS ?? 4);
const maxDownloadBytes = 20 * 1024 * 1024;
const maxScratchBytes = 120 * 1024 * 1024;
const downloadLifetime = 15 * 60_000;
const defaultIdleLifetime = 30 * 60_000;
const idleLifetime = testing ?
  Math.max(100, Math.min(defaultIdleLifetime, Number(process.env.ORBIT_TEST_IDLE_MS) || defaultIdleLifetime)) :
  defaultIdleLifetime;
const accessProtocol = 'orbit.v1';
const frameWindow = 5;
const downloads = new Map();
const sessions = new Map();
const retainedQuota = { bytes: 0 };
let shuttingDown = false;

if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid ORBIT_PORT or PORT.');
if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 16) throw new Error('ORBIT_MAX_SESSIONS must be between 1 and 16.');
if (production && (!sandbox || process.getuid?.() === 0)) {
  throw new Error('Production requires a non-root user and Chromium sandboxing.');
}
if (production && trusted) throw new Error('Production requires direct public egress with DNS validation.');
if (trusted && !upstream) throw new Error('ORBIT_TRUST_PLATFORM_PROXY requires HTTPS_PROXY.');
if (!production && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('Development mode binds to loopback. Use production mode to expose the service.');
}

const access = createAccess({
  authRequired, origin, token: process.env.ORBIT_ACCESS_TOKEN,
  backendHost: authRequired ? process.env.ORBIT_BACKEND_HOST : undefined,
});
const clientAddress = createClientAddress(authRequired ? process.env.ORBIT_TRUST_PROXY_NETWORKS : undefined);
const loginRate = createRateLimiter({ limit: 10, interval: 60_000 });
const ticketRate = createRateLimiter({ limit: 14, interval: 60_000 });
const principalRate = createRateLimiter({ limit: 8, interval: 60_000 });
const upgradeRate = createRateLimiter({ limit: 24, interval: 60_000 });
const inputRate = createRateLimiter({ limit: 500, interval: 1_000 });

const egress = await createEgressProxy({
  localTargetPort: testing ? Number(process.env.ORBIT_TEST_TARGET_PORT) || undefined : undefined,
  trustedUpstream: upstream,
  upstreamHosts: trusted ? (process.env.ORBIT_PROXY_HOSTS || '').split(',').map((host) => host.trim()).filter(Boolean) : [],
});
let scratch;
let browser;
try {
  scratch = await createDownloadScratch(process.env.ORBIT_DOWNLOAD_DIR);
  const executablePath = process.env.ORBIT_CHROMIUM_EXECUTABLE || undefined;
  const browserEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_.*|TZ|SSL_CERT_FILE|SSL_CERT_DIR|XDG_.*_HOME|XDG_RUNTIME_DIR|FONTCONFIG_PATH|FONTCONFIG_FILE|LD_LIBRARY_PATH)$/.test(key)));
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: sandbox,
    executablePath,
    channel: executablePath ? undefined : 'chromium',
    ignoreDefaultArgs: ['--disable-popup-blocking'],
    env: browserEnvironment,
    proxy: { server: egress.url, bypass: '<-loopback>' },
    args: [
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
    downloadsPath: scratch,
  });
} catch (error) {
  if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  await egress.close();
  console.error('Orbit could not start Chromium. Check the browser installation, Linux dependencies and sandbox support.');
  throw error;
}

const app = express();
app.disable('x-powered-by');
app.use((request, response, next) => {
  const healthProbe = request.path === '/api/health' && ['GET', 'HEAD'].includes(request.method);
  if (!healthProbe && !access.hostAllowed(request)) return response.sendStatus(421);
  const socketSource = origin ? ' ' + origin.replace(/^http/, 'ws') : '';
  response.set({
    'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'${socketSource}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});

app.use('/api', (request, response, next) => {
  response.set('Cache-Control', 'no-store');
  response.vary('Origin');
  if (request.headers.origin) {
    if (!access.originAllowed(request)) return apiError(response, 403, 'This origin is not allowed.');
    response.set('Access-Control-Allow-Origin', request.headers.origin);
  }
  if (request.method !== 'OPTIONS') return next();
  const method = request.headers['access-control-request-method'];
  const headers = (request.headers['access-control-request-headers'] || '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (!request.headers.origin || !['GET', 'POST'].includes(method) ||
      !headers.every((name) => ['authorization', 'content-type'].includes(name))) {
    return apiError(response, 403, 'This cross-origin request is not allowed.');
  }
  response.set({
    'Access-Control-Allow-Methods': 'GET, POST',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '300',
  });
  return response.status(204).end();
});

function apiError(response, status, error) {
  return response.status(status).json({ error });
}

function slowDown(response) {
  response.set('Retry-After', '60');
  return apiError(response, 429, 'Too many requests. Wait a minute and try again.');
}

app.get('/api/config', (_request, response) => response.json({ authRequired }));
app.get('/api/health', (_request, response) => {
  const ready = browser.isConnected() && !shuttingDown;
  response.status(ready ? 200 : 503).json({ ready });
});

if (authRequired) {
  app.post('/api/login', (request, response, next) => {
    if (!access.originAllowed(request)) return apiError(response, 403, 'This origin is not allowed.');
    if (!loginRate.allow(clientAddress(request))) return slowDown(response);
    if (!request.is('application/json')) return apiError(response, 415, 'Send a JSON access token.');
    next();
  }, express.json({ limit: '4kb' }), (request, response) => {
    const session = access.login(request.body?.token);
    if (!session) return apiError(response, 401, 'Access token is incorrect.');
    return response.json(session);
  });

  app.post('/api/session-ticket', (request, response) => {
    if (!access.originAllowed(request)) return apiError(response, 403, 'This origin is not allowed.');
    if (!ticketRate.allow(clientAddress(request))) return slowDown(response);
    const session = access.principal(request);
    if (!session) return apiError(response, 401, 'Sign in to start a browser session.');
    if (!principalRate.allow(session.id)) return slowDown(response);
    const live = [...sessions.values()].filter((state) => state.principal.id === session.id && !state.closed);
    if (live.length >= 2) return apiError(response, 409, 'Close another Orbit session before connecting.');
    if (!browser.isConnected() || shuttingDown || sessions.size >= maxSessions) {
      return apiError(response, 503, 'Browser capacity is unavailable. Try again shortly.');
    }
    const ticket = access.issueTicket(session);
    if (!ticket) return apiError(response, 503, 'Browser capacity is unavailable. Try again shortly.');
    return response.json({ ticket });
  });
}

app.get('/api/downloads/:id', async (request, response) => {
  const principal = access.principal(request);
  if (!principal) return apiError(response, 401, 'Sign in to retrieve your download.');
  const entry = downloads.get(request.params.id);
  if (!entry || entry.principal !== principal.id || entry.expires <= Date.now()) {
    return apiError(response, 404, 'This download is no longer available.');
  }
  const file = await open(entry.path, 'r').catch(() => null);
  if (!file) return apiError(response, 404, 'This download is no longer available.');
  response.attachment(entry.name).type('application/octet-stream').set('Content-Length', String(entry.size));
  const stream = file.createReadStream();
  stream.on('error', () => response.destroy());
  response.on('close', () => stream.destroy());
  stream.pipe(response);
});

app.use('/api', (_request, response) => apiError(response, 404, 'This API route does not exist.'));
app.use('/api', (error, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error.type === 'entity.too.large') return apiError(response, 413, 'The request is too large.');
  if (error.type === 'entity.parse.failed') return apiError(response, 400, 'The JSON request is invalid.');
  return apiError(response, 500, 'The browser engine could not complete this request.');
});
app.use(express.static(dist, { index: 'index.html' }));
app.use((_request, response) => response.status(404).send('Orbit frontend unavailable. Run npm run dev:web or npm run build.'));

const server = createServer({ headersTimeout: 15_000, requestTimeout: 20_000, maxHeaderSize: 12 * 1024 }, app);
const sockets = new WebSocketServer({
  noServer: true,
  maxPayload: 64 * 1024,
  perMessageDeflate: false,
  handleProtocols: (protocols) => protocols.has(accessProtocol) ? accessProtocol : false,
});

function rejectUpgrade(socket, status, phrase) {
  socket.end(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`);
}

server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/ws' || !access.hostAllowed(request) || !access.originAllowed(request)) {
    return rejectUpgrade(socket, 403, 'Forbidden');
  }
  const ip = clientAddress(request);
  if (!upgradeRate.allow(ip)) return rejectUpgrade(socket, 429, 'Too Many Requests');
  if (shuttingDown || !browser.isConnected() || sessions.size >= maxSessions) {
    return rejectUpgrade(socket, 503, 'Service Unavailable');
  }
  let principal = { id: 'local-development', expires: Infinity };
  if (authRequired) {
    const protocols = (request.headers['sec-websocket-protocol'] || '').split(',').map((value) => value.trim());
    const ticket = protocols[1]?.match(/^ticket\.([\w.-]+)$/)?.[1];
    if (protocols[0] !== accessProtocol || protocols.length !== 2 || !ticket) {
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    principal = access.consumeTicket(ticket);
    if (!principal) return rejectUpgrade(socket, 403, 'Forbidden');
    const live = [...sessions.values()].filter((state) => !state.closed);
    if (live.filter((state) => state.ip === ip).length >= 3 ||
        live.filter((state) => state.principal.id === principal.id).length >= 2) {
      return rejectUpgrade(socket, 429, 'Too Many Requests');
    }
  }
  sockets.handleUpgrade(request, socket, head, (connection) => {
    sockets.emit('connection', connection, { ip, principal });
  });
});

function removeDownload(id, state) {
  const entry = downloads.get(id);
  if (!entry) return;
  downloads.delete(id);
  state.downloads.delete(id);
  state.downloadBytes -= entry.size;
  retainedQuota.bytes -= entry.size;
  void entry.download.delete().catch(() => {});
}

sockets.on('connection', (socket, { principal, ip }) => {
  const state = {
    principal, ip, lastSeen: Date.now(), pong: true, count: 0, intervalStarted: Date.now(),
    downloads: new Set(), pendingDownloads: new Set(), downloadBytes: 0, closed: false,
  };
  sessions.set(socket, state);
  const frameFlow = { enabled: false, sent: 0, received: 0, displayed: 0 };
  let idleTimer = setTimeout(checkIdle, idleLifetime).unref();
  let closeDeadline;
  let expiration;
  if (Number.isFinite(principal.expires)) {
    expiration = setTimeout(() => closeSocket(4001, 'Sign-in expired'), Math.max(0, principal.expires - Date.now()));
    expiration.unref();
  }

  function closeSocket(code, reason) {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.close(code, reason);
    closeDeadline = setTimeout(() => socket.terminate(), 2_000).unref();
  }

  function checkIdle() {
    if (socket.readyState !== WebSocket.OPEN) return;
    const remaining = state.lastSeen + idleLifetime - Date.now();
    if (remaining > 0) {
      idleTimer = setTimeout(checkIdle, remaining).unref();
      return;
    }
    closeSocket(4000, 'Idle timeout');
  }

  function getStreamBudget() {
    const amount = socket.bufferedAmount;
    const windowFull = frameFlow.enabled && frameFlow.sent - frameFlow.received >= frameWindow;
    if (socket.readyState !== WebSocket.OPEN || windowFull || amount > 512 * 1024) {
      return { fps: 6, quality: 36, drop: true };
    }
    const unpainted = frameFlow.enabled ? frameFlow.received - frameFlow.displayed : 0;
    if (amount > 256 * 1024 || unpainted >= 8) return { fps: 9, quality: 44, drop: false };
    if (amount > 128 * 1024 || unpainted >= 3) return { fps: 16, quality: 55, drop: false };
    return { fps: 24, quality: 72, drop: false };
  }

  function send(message) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 2 * 1024 * 1024) return closeSocket(1013, 'Connection too slow');
    if (Buffer.isBuffer(message)) {
      if (!getStreamBudget().drop) {
        socket.send(message);
        frameFlow.sent++;
      }
    } else {
      socket.send(JSON.stringify(message));
    }
  }

  async function onDownload(download) {
    if (state.closed || state.pendingDownloads.size >= 2 ||
        state.downloads.size + state.pendingDownloads.size >= 8) {
      await download.cancel().catch(() => {});
      await download.delete().catch(() => {});
      throw new Error('This session has reached its download limit.');
    }
    state.pendingDownloads.add(download);
    let timeout;
    let saved = false;
    try {
      const path = await Promise.race([
        download.path(),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Download timed out.')), 35_000);
        }),
      ]);
      const info = await stat(path);
      if (state.closed) return undefined;
      if (info.size > maxDownloadBytes || state.downloadBytes + info.size > 40 * 1024 * 1024 ||
          retainedQuota.bytes + info.size > 80 * 1024 * 1024) {
        throw new Error('This download exceeds the file or temporary storage limit.');
      }
      const id = randomUUID();
      const name = download.suggestedFilename().split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160) || 'download';
      downloads.set(id, { principal: principal.id, path, name, size: info.size, download, expires: Date.now() + downloadLifetime });
      state.downloads.add(id);
      state.downloadBytes += info.size;
      retainedQuota.bytes += info.size;
      saved = true;
      return { id, name, url: '/api/downloads/' + id };
    } finally {
      clearTimeout(timeout);
      state.pendingDownloads.delete(download);
      if (!saved) {
        void download.cancel().catch(() => {});
        void download.delete().catch(() => {});
      }
    }
  }

  const ready = createBrowserSession({
    browser, send, onDownload, getStreamBudget,
    onActivity: () => { state.lastSeen = Date.now(); },
  });
  ready.catch(() => {
    send({ type: 'error', message: 'Chromium could not create a browser session.' });
    closeSocket(1011);
  });

  socket.on('pong', () => { state.pong = true; });
  socket.on('message', (bytes, binary) => {
    if (binary) return closeSocket(1003, 'Expected JSON');
    const now = Date.now();
    if (now - state.intervalStarted > 1_000) {
      state.intervalStarted = now;
      state.count = 0;
    }
    if (++state.count > 180 || !inputRate.allow(ip, now)) return closeSocket(1008, 'Input rate exceeded');
    let message;
    try { message = JSON.parse(bytes.toString()); } catch { return; }
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'frameFlow') {
      if (message.version === 1 && !frameFlow.enabled) {
        frameFlow.enabled = true;
        send({ type: 'frameFlow', version: 1, window: frameWindow });
      }
      return;
    }
    if (message.type === 'frameAck') {
      const { received, displayed } = message;
      if (frameFlow.enabled && Number.isSafeInteger(received) && Number.isSafeInteger(displayed) &&
          received >= frameFlow.received && received <= frameFlow.sent &&
          displayed >= frameFlow.displayed && displayed <= received) {
        frameFlow.received = received;
        frameFlow.displayed = displayed;
      }
      return;
    }
    if (message.type === 'ping') {
      if ((typeof message.id === 'string' && message.id.length <= 64) || Number.isSafeInteger(message.id)) {
        send({ type: 'pong', id: message.id });
      }
      return;
    }
    void ready.then((session) => {
      if (!state.closed) return session.handle(message);
    }).catch(() => send({ type: 'error', message: 'That browser action could not be completed.' }));
  });
  socket.on('error', () => socket.terminate());
  socket.once('close', () => {
    state.closed = true;
    clearTimeout(idleTimer);
    clearTimeout(closeDeadline);
    clearTimeout(expiration);
    for (const pending of state.pendingDownloads) void pending.cancel().catch(() => {});
    for (const id of state.downloads) removeDownload(id, state);
    const abandon = setTimeout(() => {
      console.error('Orbit found an unresponsive Chromium context. Restarting the worker is required.');
      process.exitCode = 1;
      void shutdown();
    }, 10_000).unref();
    void ready.then((session) => session.close()).catch(() => {}).finally(() => {
      clearTimeout(abandon);
      sessions.delete(socket);
    });
  });
});

let scanningScratch = false;
const scratchWatcher = setInterval(async () => {
  if (scanningScratch || shuttingDown) return;
  scanningScratch = true;
  try {
    const files = await readdir(scratch, { withFileTypes: true });
    const sizes = await Promise.all(files.filter((entry) => entry.isFile()).map((entry) =>
      stat(join(scratch, entry.name)).then((info) => ({ name: entry.name, size: info.size })).catch(() => null)));
    const current = sizes.filter(Boolean);
    if (current.some((entry) => entry.name.endsWith('.crdownload') && entry.size > maxDownloadBytes) ||
        current.reduce((sum, entry) => sum + entry.size, 0) > maxScratchBytes) {
      for (const state of sessions.values()) {
        for (const pending of state.pendingDownloads) void pending.cancel().catch(() => {});
      }
    }
  } catch {
    if (!shuttingDown) console.error('Orbit could not inspect temporary download storage.');
  } finally {
    scanningScratch = false;
  }
}, 800).unref();

const heartbeat = setInterval(() => {
  const now = Date.now();
  access.prune(now);
  for (const limiter of [loginRate, ticketRate, principalRate, upgradeRate, inputRate]) limiter.prune(now);
  for (const [socket, state] of sessions) {
    if (state.closed) continue;
    if (!state.pong) {
      socket.terminate();
      continue;
    }
    for (const id of state.downloads) {
      if (downloads.get(id)?.expires <= now) removeDownload(id, state);
    }
    state.pong = false;
    socket.ping();
  }
}, 30_000).unref();

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeat);
  clearInterval(scratchWatcher);
  const forceExit = setTimeout(() => process.exit(1), 15_000).unref();
  for (const socket of sockets.clients) socket.terminate();
  server.close();
  server.closeAllConnections();
  await browser.close().catch(() => {});
  await egress.close();
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
  clearTimeout(forceExit);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
browser.once('disconnected', () => {
  if (!shuttingDown) {
    console.error('Orbit lost its Chromium process. Restarting the worker is required.');
    process.exitCode = 1;
    void shutdown();
  }
});
server.once('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
  void shutdown();
});
server.listen(port, host, () => {
  const address = server.address();
  console.log(`Orbit listening on http://${host.includes(':') ? '[' + host + ']' : host}:${address.port}`);
});
