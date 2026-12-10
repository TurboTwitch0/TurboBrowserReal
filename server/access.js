import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

const bearerLifetime = 60 * 60 * 1000;
const ticketLifetime = 30_000;
const maxTickets = 1_024;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const signedValueShape = /^[a-f0-9-]{36}(?:\.[a-f0-9-]{36})?\.\d{13}\.[\w-]{43}$/;

function loopbackHost(host) {
  try {
    const url = new URL('http://' + host);
    return url.host === host && loopback.has(url.hostname);
  } catch {
    return false;
  }
}

function canonicalIp(value) {
  if (typeof value !== 'string') return null;
  const candidate = value.trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
  const family = isIP(candidate);
  if (family === 4) return candidate;
  if (family === 6 && !candidate.includes('%')) return new URL('http://[' + candidate + ']').hostname.slice(1, -1);
  return null;
}

export function createClientAddress(trustedNetworks = '') {
  const trusted = new BlockList();
  for (const input of trustedNetworks.split(',').map((value) => value.trim()).filter(Boolean)) {
    const [address, rawPrefix, extra] = input.split('/');
    const ip = canonicalIp(address);
    if (!ip || extra !== undefined || (rawPrefix !== undefined && !/^\d{1,3}$/.test(rawPrefix))) {
      throw new Error('ORBIT_TRUST_PROXY_NETWORKS must contain IP addresses or CIDR subnets.');
    }
    const isIPv4 = isIP(ip) === 4;
    const bits = isIPv4 ? 32 : 128;
    const prefix = rawPrefix === undefined ? bits : Number(rawPrefix);
    if (prefix < 1 || prefix > bits) throw new Error('ORBIT_TRUST_PROXY_NETWORKS has an invalid or unrestricted prefix.');
    trusted.addSubnet(ip, prefix, isIPv4 ? 'ipv4' : 'ipv6');
  }

  return (request) => {
    let address = canonicalIp(request.socket.remoteAddress) || 'unknown';
    const forwarded = request.headers['x-forwarded-for'];
    if (typeof forwarded !== 'string' || forwarded.length > 512) return address;
    const chain = forwarded.split(',');
    if (chain.length > 10) return address;
    for (const hop of chain.reverse()) {
      const family = isIP(address);
      if (!family || !trusted.check(address, family === 4 ? 'ipv4' : 'ipv6')) break;
      const next = canonicalIp(hop);
      if (!next) break;
      address = next;
    }
    return address;
  };
}

export function createRateLimiter({ limit, interval, maxKeys = 2_048 }) {
  const windows = new Map();
  function prune(now = Date.now()) {
    for (const [key, entry] of windows) {
      if (entry.resetAt <= now) windows.delete(key);
    }
  }
  function allow(key, now = Date.now()) {
    const current = windows.get(key);
    if (current?.resetAt > now) {
      if (current.count >= limit) return false;
      current.count += 1;
      return true;
    }
    if (!current && windows.size >= maxKeys) return false;
    windows.set(key, { count: 1, resetAt: now + interval });
    return true;
  }
  return { allow, prune };
}

export function createAccess({ authRequired, origin, token, backendHost }) {
  if (authRequired && (!origin || Buffer.byteLength(token || '') < 24)) {
    throw new Error('Production requires ORBIT_ORIGIN and an ORBIT_ACCESS_TOKEN of at least 24 bytes.');
  }
  if (origin) {
    let url;
    try { url = new URL(origin); } catch {}
    if (url?.origin !== origin || url.hostname.includes('*') || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && loopback.has(url.hostname)))) {
      throw new Error('ORBIT_ORIGIN must be an exact HTTPS origin or an HTTP loopback origin.');
    }
  }
  if (backendHost) {
    let parsed;
    try { parsed = new URL('https://' + backendHost); } catch {}
    if (parsed?.host !== backendHost.toLowerCase() || parsed.hostname.includes('*')) {
      throw new Error('ORBIT_BACKEND_HOST must be a hostname with an optional non-default port.');
    }
  }

  const tickets = new Map();
  const key = token ? createHmac('sha256', token).update('Orbit signed access v1').digest() : null;
  const sign = (kind, value) => createHmac('sha256', key).update(kind + '\0' + value).digest('base64url');
  function equal(a, b) {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  }

  function hostAllowed(request) {
    const { host } = request.headers;
    if (typeof host !== 'string') return false;
    if (backendHost) return host.toLowerCase() === backendHost.toLowerCase();
    return authRequired || loopbackHost(host);
  }

  function originAllowed(request) {
    if (origin) return request.headers.origin === origin;
    return hostAllowed(request) && request.headers.origin === 'http://' + request.headers.host;
  }

  function mint(kind, data) {
    const payload = data.join('.');
    return payload + '.' + sign(kind, payload);
  }

  function unpack(kind, value) {
    if (typeof value !== 'string' || !signedValueShape.test(value)) return null;
    const fields = value.split('.');
    const signature = fields.pop();
    if (!equal(signature, sign(kind, fields.join('.')))) return null;
    return fields;
  }

  function login(candidate) {
    if (!authRequired || typeof candidate !== 'string' || !equal(sign('login', candidate), sign('login', token))) return null;
    const expires = Date.now() + bearerLifetime;
    return {
      token: mint('access', [randomUUID(), expires]),
      expiresAt: new Date(expires).toISOString(),
    };
  }

  function principal(request) {
    if (!authRequired) return { id: 'local-development', expires: Infinity };
    const value = /^Bearer ([\w.-]+)$/i.exec(request.headers.authorization || '')?.[1];
    const fields = unpack('access', value);
    if (!fields || fields.length !== 2) return null;
    const [id, rawExpiry] = fields;
    const expires = Number(rawExpiry);
    return expires > Date.now() ? { id, expires } : null;
  }

  function prune(now = Date.now()) {
    for (const [nonce, { expires }] of tickets) {
      if (expires <= now) tickets.delete(nonce);
    }
  }

  function issueTicket(session) {
    if (tickets.size >= maxTickets) prune();
    if (tickets.size >= maxTickets) return null;
    const expires = Math.min(Date.now() + ticketLifetime, session.expires);
    const nonce = randomUUID();
    tickets.set(nonce, { id: session.id, expires, sessionExpires: session.expires });
    return mint('ticket', [nonce, session.id, expires]);
  }

  function consumeTicket(value) {
    const fields = unpack('ticket', value);
    if (!fields || fields.length !== 3) return null;
    const [nonce, id, rawExpiry] = fields;
    const issued = tickets.get(nonce);
    if (!issued || issued.id !== id || issued.expires !== Number(rawExpiry)) return null;
    tickets.delete(nonce);
    return issued.expires > Date.now() ? { id, expires: issued.sessionExpires } : null;
  }

  return { hostAllowed, originAllowed, login, principal, issueTicket, consumeTicket, prune };
}
