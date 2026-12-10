import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright';
import { WebSocketServer, WebSocket } from 'ws';
import { createAccess, loginPage } from './access.js';
import { createBrowserSession } from './browser.js';
import { createEgressProxy } from './egress.js';

const production = process.argv.includes('--production') || process.env.NODE_ENV === 'production';
const host = process.env.ORBIT_HOST || '127.0.0.1';
const port = Number(process.env.ORBIT_PORT ?? 3001);
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const sandbox = process.env.ORBIT_CHROMIUM_SANDBOX !== '0';
const trusted = process.env.ORBIT_TRUST_PLATFORM_PROXY === '1';
const upstream = trusted ? process.env.HTTPS_PROXY || process.env.https_proxy : undefined;
const origin = process.env.ORBIT_ORIGIN;
const maxSessions = Number(process.env.ORBIT_MAX_SESSIONS ?? 4);
const maxDownloadBytes = 20 * 1024 * 1024;
const downloadLifetime = 15 * 60 * 1000;
const downloads = new Map();
const sessions = new Map();
let shuttingDown = false;

if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid ORBIT_PORT.');
if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 32) throw new Error('Invalid ORBIT_MAX_SESSIONS.');
if (trusted && !upstream) throw new Error('ORBIT_TRUST_PLATFORM_PROXY requires HTTPS_PROXY.');
if (production && (!sandbox || !existsSync(dist + 'index.html'))) {
  throw new Error('Production requires the Chromium sandbox and a frontend built with npm run build.');
}
if (!production && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('Development mode binds to loopback. Use production mode to expose the service.');
}

const access = createAccess({ production, origin, token: process.env.ORBIT_ACCESS_TOKEN });
const websocketOrigin = origin ? ' ' + origin.replace(/^http/, 'ws') : '';
const egress = await createEgressProxy({
  localTargetPort: !production && process.env.NODE_ENV === 'test' ? Number(process.env.ORBIT_TEST_TARGET_PORT) || undefined : undefined,
  trustedUpstream: upstream,
  upstreamHosts: trusted ? (process.env.ORBIT_PROXY_HOSTS || '').split(',').map((host) => host.trim()).filter(Boolean) : [],
});
let browser;
try {
  const { ORBIT_ACCESS_TOKEN, ...browserEnvironment } = process.env;
  const executablePath = process.env.ORBIT_CHROMIUM_EXECUTABLE || undefined;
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
    downloadsPath: tmpdir(),
  });
} catch (error) {
  await egress.close();
  throw error;
}

const app = express();
app.disable('x-powered-by');
app.use((request, response, next) => {
  response.set({
    'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'${websocketOrigin}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});
app.get('/api/health', (_request, response) => {
  const ready = browser.isConnected() && !shuttingDown;
  response.status(ready ? 200 : 503).json({ ready });
});

if (production) {
  app.get('/login', (request, response) => {
    response.set('Cache-Control', 'no-store');
    if (access.principal(request)) return response.redirect('/');
    return response.type('html').send(loginPage());
  });
  app.post('/login', express.urlencoded({ extended: false, limit: '4kb' }), (request, response) => {
    response.set('Cache-Control', 'no-store');
    return access.login(request, response);
  });
  app.use((request, response, next) => {
    if (access.principal(request)) return next();
    response.set('Cache-Control', 'no-store');
    if (request.path.startsWith('/api/')) return response.sendStatus(401);
    return response.redirect('/login');
  });
}

app.get('/api/downloads/:id', async (request, response) => {
  const entry = downloads.get(request.params.id);
  if (!entry || entry.principal !== access.principal(request) || entry.expires < Date.now()) {
    return response.sendStatus(404);
  }
  const file = await open(entry.path, 'r').catch(() => null);
  if (!file) return response.sendStatus(404);
  response.set('Cache-Control', 'no-store');
  response.attachment(entry.name).type('application/octet-stream').set('Content-Length', String(entry.size));
  const stream = file.createReadStream();
  stream.on('error', () => response.destroy());
  response.on('close', () => stream.destroy());
  stream.pipe(response);
});
app.use(express.static(dist, { index: 'index.html' }));
app.use((_request, response) => response.status(404).send('Orbit frontend unavailable. Run npm run dev:web or npm run build.'));

const server = createServer(app);
const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
server.on('upgrade', (request, socket, head) => {
  const principal = access.principal(request);
  if (request.url !== '/ws' || !access.sameOrigin(request) || !principal) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (shuttingDown) return socket.destroy();
  sockets.handleUpgrade(request, socket, head, (connection) => {
    if (!browser.isConnected() || sessions.size >= maxSessions) {
      connection.send(JSON.stringify({ type: 'error', message: 'Orbit has reached its session limit. Reconnect after another session closes.' }));
      connection.close(1013);
      return;
    }
    sockets.emit('connection', connection, principal);
  });
});

sockets.on('connection', (socket, principal) => {
  const state = { lastSeen: Date.now(), pong: true, count: 0, intervalStarted: Date.now(), downloads: new Set(), pendingDownloads: 0 };
  sessions.set(socket, state);
  const send = (message) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 4 * 1024 * 1024) return socket.close(1013, 'Connection too slow');
    if (Buffer.isBuffer(message)) {
      if (socket.bufferedAmount < 512 * 1024) socket.send(message);
    } else {
      socket.send(JSON.stringify(message));
    }
  };
  const ready = createBrowserSession({
    browser,
    send,
    onDownload: async (download) => {
      if (state.downloads.size + state.pendingDownloads >= 8) {
        await download.cancel().catch(() => {});
        throw new Error('This session has reached its download limit.');
      }
      state.pendingDownloads += 1;
      let timeout;
      let saved = false;
      try {
        const path = await Promise.race([
          download.path(),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Download timed out.')), 45_000);
          }),
        ]);
        const file = await open(path, 'r');
        const stats = await file.stat().finally(() => file.close());
        if (stats.size > maxDownloadBytes) throw new Error('Downloads are limited to 20 MB per file.');
        if (!sessions.has(socket)) return undefined;
        const id = randomUUID();
        const name = download.suggestedFilename().split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160) || 'download';
        downloads.set(id, { principal, path, name, size: stats.size, download, expires: Date.now() + downloadLifetime });
        state.downloads.add(id);
        saved = true;
        return { id, name, url: '/api/downloads/' + id };
      } finally {
        clearTimeout(timeout);
        state.pendingDownloads -= 1;
        if (!saved) {
          void download.cancel().catch(() => {});
          void download.delete().catch(() => {});
        }
      }
    },
  });

  ready.catch(() => {
    send({ type: 'error', message: 'Chromium could not create a browser session.' });
    socket.close(1011);
  });
  socket.on('pong', () => { state.pong = true; });
  socket.on('message', (bytes, binary) => {
    if (binary) return socket.close(1003, 'Expected JSON');
    const now = Date.now();
    state.lastSeen = now;
    if (now - state.intervalStarted > 1000) {
      state.intervalStarted = now;
      state.count = 0;
    }
    if (++state.count > 360) return socket.close(1008, 'Input rate exceeded');
    let message;
    try { message = JSON.parse(bytes.toString()); } catch { return; }
    if (!message || typeof message.type !== 'string') return;
    void ready.then((session) => session.handle(message)).catch(() => {
      send({ type: 'error', message: 'That browser action could not be completed.' });
    });
  });
  socket.on('error', () => socket.terminate());
  socket.once('close', () => {
    sessions.delete(socket);
    for (const id of state.downloads) downloads.delete(id);
    void ready.then((session) => session.close()).catch(() => {});
  });
});

const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const [socket, state] of sessions) {
    if (!state.pong || now - state.lastSeen > 30 * 60_000) {
      socket.terminate();
      continue;
    }
    for (const id of state.downloads) {
      const entry = downloads.get(id);
      if (entry && entry.expires <= now) {
        downloads.delete(id);
        state.downloads.delete(id);
        void entry.download.delete().catch(() => {});
      }
    }
    state.pong = false;
    socket.ping();
  }
}, 30_000).unref();

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeat);
  for (const socket of sockets.clients) socket.terminate();
  server.close();
  await browser.close().catch(() => {});
  await egress.close();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
browser.once('disconnected', () => {
  if (!shuttingDown) {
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
