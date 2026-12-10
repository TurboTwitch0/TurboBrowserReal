import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { createPublicResolver } from '../server/egress.js';

const canvasSelector = '.remote-view__canvas';

test('egress checks every DNS answer and resolves again for a new connection', async () => {
  const publicAddress = { address: '2606:4700:4700::1111', family: 6 };
  const privateAddress = { address: 'fd00::1', family: 6 };
  const answers = [[publicAddress], [publicAddress, privateAddress]];
  const resolve = createPublicResolver(async () => answers.shift());
  assert.deepEqual(await resolve('public.fixture'), publicAddress);
  await assert.rejects(resolve('public.fixture'), { status: 403 });
  for (const blocked of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.0.1', '::1', 'fe80::1', '::ffff:127.0.0.1']) {
    await assert.rejects(resolve(blocked), { status: 403 });
  }
});

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function fixture(request, response) {
  const { pathname, searchParams } = new URL(request.url, 'http://fixture');
  if (pathname === '/redirect') {
    response.writeHead(302, { Location: searchParams.get('destination') });
    response.end();
    return;
  }
  if (pathname === '/download') {
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('Content-Disposition', 'attachment; filename="fixture.txt"');
    response.end('Orbit download fixture');
    return;
  }
  const title = pathname === '/beta' ? 'Beta fixture' : 'Alpha fixture';
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  response.end(`<!doctype html>
    <html lang="en">
      <meta charset="utf-8">
      <title>${title}</title>
      <body style="background:#a03134">
        <label style="position:absolute;top:52px;left:40px" for="field">Remote input</label>
        <input style="position:absolute;top:75px;left:40px;width:200px;height:30px" id="field">
        <a style="position:absolute;top:132px;left:40px" href="/beta">Open Beta</a>
        <a style="position:absolute;top:160px;left:40px" href="/download">Download fixture</a>
        <script>
          document.querySelector('#field').addEventListener('input', (event) => {
            document.title = 'Typed ' + event.target.value;
          });
        </script>
      </body>
    </html>`);
}

async function startOrbit(t, targetPort, environment = {}) {
  const child = spawn(process.execPath, ['server/index.js'], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      ORBIT_HOST: '127.0.0.1',
      ORBIT_PORT: '0',
      ORBIT_TEST_TARGET_PORT: String(targetPort),
      ORBIT_CHROMIUM_SANDBOX: '0',
      ORBIT_TEST_SPLIT_AUTH: '0',
      ORBIT_TEST_IDLE_MS: '',
      ORBIT_TRUST_PLATFORM_PROXY: '0',
      ORBIT_ORIGIN: '',
      ORBIT_BACKEND_HOST: '',
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  exited.catch(() => {});
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const forceStop = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      await exited;
    } finally {
      clearTimeout(forceStop);
    }
  });

  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Orbit startup timed out.\n${stderr}`)), 15_000);
    child.stdout.on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-8_000);
      const match = stdout.match(/Orbit listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolve(match[1]);
    });
    exited.then(([status]) => {
      clearTimeout(timeout);
      reject(new Error(`Orbit exited with status ${status}.\n${stderr}`));
    }, (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function webSocketUrl(backend) {
  return new URL('/ws', backend.replace('http:', 'ws:'));
}

async function connect(t, backend, { origin = backend, protocols = [], headers } = {}) {
  const socket = new WebSocket(webSocketUrl(backend), protocols, { origin, headers, handshakeTimeout: 5_000 });
  t.after(() => socket.terminate());
  const events = [];
  socket.on('message', (data, isBinary) => {
    let entry;
    if (isBinary) {
      const delimiter = data.indexOf(0);
      const image = data.subarray(delimiter + 1);
      const webp = image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP';
      entry = { type: 'frame', id: data.toString('utf8', 0, delimiter), webp };
    } else {
      entry = JSON.parse(data.toString('utf8'));
    }
    events.push(entry);
  });
  await once(socket, 'open');

  function waitFor(predicate, after = 0) {
    const existing = events.slice(after).find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      function dispose() {
        clearTimeout(timeout);
        socket.off('message', inspect);
        socket.off('close', closed);
      }
      function inspect() {
        const match = events.slice(after).find(predicate);
        if (match) {
          dispose();
          resolve(match);
        }
      }
      function closed() {
        dispose();
        reject(new Error('Orbit closed the browser session while waiting for an event.'));
      }
      const timeout = setTimeout(() => {
        dispose();
        const lastMetadata = events.filter((event) => event.type !== 'frame').slice(-5);
        reject(new Error(`Timed out waiting for an Orbit browser event. Recent metadata:\n${JSON.stringify(lastMetadata, null, 2)}`));
      }, 12_000);
      socket.on('message', inspect);
      socket.once('close', closed);
    });
  }

  return {
    protocol: socket.protocol,
    send(message) { socket.send(JSON.stringify(message)); },
    cursor() { return events.length; },
    waitForClose(signal) { return once(socket, 'close', { signal }); },
    waitFor,
  };
}

function activeTab(event) {
  if (event.type === 'tabs') return event.tabs.find((tab) => tab.id === event.activeTabId);
  return undefined;
}

function requestApi(backend, path, { method = 'GET', headers = {}, body } = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, backend), {
      method,
      headers: payload ? { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : headers,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (data) => { body += data; });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.setTimeout(5_000, () => request.destroy(new Error('Orbit HTTP request timed out.')));
    request.end(payload);
  });
}

function rejectedUpgrade(t, backend, { origin, protocols = [], headers }) {
  const socket = new WebSocket(webSocketUrl(backend), protocols, { origin, headers, handshakeTimeout: 5_000 });
  t.after(() => socket.terminate());
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('open', () => reject(new Error('Orbit accepted an invalid WebSocket upgrade.')));
    socket.once('unexpected-response', (request, response) => {
      response.resume();
      request.destroy();
      resolve(response.statusCode);
    });
  });
}

test('Orbit runs real browser tabs and forwards interaction from its React interface', { timeout: 70_000 }, async (t) => {
  const site = await listen(fixture);
  t.after(() => site.close());
  const siteOrigin = `http://127.0.0.1:${site.address().port}`;
  const origin = await startOrbit(t, site.address().port);

  await t.test('streams non-embeddable pages and retains separate tab history', async (t) => {
    const wire = await connect(t, origin);
    const initial = await wire.waitFor((event) => Boolean(activeTab(event)));
    const alphaId = initial.activeTabId;
    wire.send({ type: 'navigate', url: `${siteOrigin}/alpha` });
    await wire.waitFor((event) => activeTab(event)?.title === 'Alpha fixture' && !activeTab(event).loading);
    await wire.waitFor((event) => event.type === 'frame' && event.id === alphaId && event.webp);

    wire.send({ type: 'navigate', url: `${siteOrigin}/beta` });
    await wire.waitFor((event) => activeTab(event)?.title === 'Beta fixture' && activeTab(event).canGoBack);
    const beforeBack = wire.cursor();
    wire.send({ type: 'back' });
    await wire.waitFor((event) => activeTab(event)?.title === 'Alpha fixture' && activeTab(event).canGoForward, beforeBack);

    wire.send({ type: 'newTab', url: `${siteOrigin}/beta` });
    const newTab = await wire.waitFor((event) => event.type === 'tabs' && event.tabs.length === 2
      && event.activeTabId !== alphaId && activeTab(event)?.title === 'Beta fixture');
    assert.equal(newTab.tabs.find((tab) => tab.id === alphaId).title, 'Alpha fixture');

    const next = wire.cursor();
    wire.send({ type: 'activateTab', tabId: alphaId });
    await wire.waitFor((event) => activeTab(event)?.id === alphaId && activeTab(event).canGoForward, next);
    const beforeForward = wire.cursor();
    wire.send({ type: 'forward' });
    await wire.waitFor((event) => activeTab(event)?.id === alphaId && activeTab(event).title === 'Beta fixture', beforeForward);

    const beforeClose = wire.cursor();
    wire.send({ type: 'closeTab', tabId: newTab.activeTabId });
    await wire.waitFor((event) => event.type === 'tabs' && event.tabs.length === 1 && event.activeTabId === alphaId, beforeClose);
  });

  await t.test('blocks other local services on direct requests and redirects', async (t) => {
    let requests = 0;
    const privateSite = await listen((_request, response) => {
      requests += 1;
      response.end('<title>Private service</title>');
    });
    t.after(() => privateSite.close());
    const wire = await connect(t, origin);
    await wire.waitFor((event) => Boolean(activeTab(event)));
    const privateUrl = `http://127.0.0.1:${privateSite.address().port}/private`;
    async function checkBlocked(url) {
      const beforeNavigation = wire.cursor();
      wire.send({ type: 'navigate', url });
      await wire.waitFor((event) => Boolean(activeTab(event)?.error) && !activeTab(event).loading, beforeNavigation);
    }
    await checkBlocked(privateUrl);
    assert.equal(requests, 0);

    const redirect = new URL('/redirect', siteOrigin);
    redirect.searchParams.set('destination', privateUrl);
    await checkBlocked(redirect.href);
    assert.equal(requests, 0);
  });

  await t.test('pastes and copies text and retrieves a remote download', async (t) => {
    const wire = await connect(t, origin);
    const { activeTabId: tabId } = await wire.waitFor((event) => Boolean(activeTab(event)));
    wire.send({ type: 'navigate', url: `${siteOrigin}/alpha` });
    await wire.waitFor((event) => activeTab(event)?.title === 'Alpha fixture' && !activeTab(event).loading);
    function click(x, y) {
      wire.send({ type: 'mouse', tabId, action: 'down', button: 'left', x, y });
      wire.send({ type: 'mouse', tabId, action: 'up', button: 'left', x, y });
    }
    click(90, 90);
    wire.send({ type: 'clipboard', tabId, action: 'paste', text: 'clipboard fixture' });
    await wire.waitFor((event) => activeTab(event)?.title === 'Typed clipboard fixture');
    wire.send({ type: 'key', tabId, action: 'down', key: 'Home', code: 'Home' });
    wire.send({ type: 'key', tabId, action: 'up', key: 'Home', code: 'Home' });
    wire.send({ type: 'key', tabId, action: 'down', key: 'End', code: 'End', modifiers: { shift: true } });
    wire.send({ type: 'key', tabId, action: 'up', key: 'End', code: 'End', modifiers: { shift: false } });
    wire.send({ type: 'clipboard', tabId, action: 'copy' });
    const copied = await wire.waitFor((event) => event.type === 'clipboard');
    assert.equal(copied.text, 'clipboard fixture');

    click(95, 168);
    const { download } = await wire.waitFor((event) => event.type === 'download');
    assert.equal(download.name, 'fixture.txt');
    const response = await fetch(new URL(download.url, origin));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'Orbit download fixture');
  });

  await t.test('renders the fixture in React, forwards input, and restores bookmarks after reconnect', async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.ORBIT_CHROMIUM_EXECUTABLE || undefined,
      chromiumSandbox: false,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1250, height: 850 } });
    let sockets;
    await page.routeWebSocket(/\/ws$/, (route) => {
      sockets = [route, route.connectToServer()];
    });
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Orbit Hub' }).waitFor();
    const address = page.getByRole('textbox', { name: 'Address and search' }).or(page.getByRole('combobox', { name: 'Address and search' }));
    await address.fill(`${siteOrigin}/alpha`);
    await address.press('Enter');
    await page.getByRole('tab', { name: 'Alpha fixture' }).waitFor();

    await page.waitForFunction((selector) => {
      const canvas = document.querySelector(selector);
      if (!(canvas instanceof HTMLCanvasElement)) return false;
      const pixel = canvas.getContext('2d').getImageData(canvas.width - 5, canvas.height - 5, 1, 1).data;
      return pixel[0] > 110 && pixel[1] < 75 && pixel[2] < 80 && pixel[3] === 255;
    }, canvasSelector);

    const point = await page.locator(canvasSelector).evaluate((canvas) => {
      const rect = canvas.getBoundingClientRect();
      const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
      return {
        x: rect.left + (rect.width - canvas.width * scale) / 2 + 90 * scale,
        y: rect.top + (rect.height - canvas.height * scale) / 2 + 90 * scale,
      };
    });
    await page.mouse.click(point.x, point.y);
    await page.keyboard.type('orbit');
    try {
      await page.getByRole('tab', { name: 'Typed orbit' }).waitFor({ timeout: 8_000 });
    } catch (error) {
      const input = await page.evaluate(({ point, selector }) => {
        const canvas = document.querySelector(selector);
        return {
          focused: document.activeElement?.className,
          hit: document.elementFromPoint(point.x, point.y)?.className,
          canvas: canvas && { width: canvas.width, height: canvas.height, rect: canvas.getBoundingClientRect().toJSON() },
          captions: Array.from(document.querySelectorAll('[role=tab]'), (tab) => tab.textContent),
        };
      }, { point, selector: canvasSelector });
      t.diagnostic(`Viewport at input failure: ${JSON.stringify({ point, ...input })}`);
      throw error;
    }

    await page.getByRole('button', { name: 'Bookmark this page' }).click();
    await page.getByRole('button', { name: 'Remove bookmark' }).waitFor();
    const beforeDisconnect = await page.getByRole('tab', { name: 'Typed orbit' }).getAttribute('id');
    const [pageSocket, engineSocket] = sockets;
    const disconnect = { code: 1011, reason: 'Test connection loss' };
    await pageSocket.close(disconnect);
    await page.locator(canvasSelector).waitFor({ state: 'hidden' });
    await engineSocket.close(disconnect);
    await page.getByRole('heading', { name: 'Orbit Hub' }).waitFor();
    await page.getByRole('button', { name: 'Open quick tools' }).click();
    await page.locator('aside').getByRole('button', { name: /^Typed orbit/ }).click();
    const reconnectedTab = page.getByRole('tab', { name: 'Alpha fixture' });
    await reconnectedTab.waitFor();
    assert.notEqual(await reconnectedTab.getAttribute('id'), beforeDisconnect);

    await page.reload();
    await page.getByRole('button', { name: 'Open quick tools' }).click();
    await page.locator('aside').getByRole('button', { name: /^Typed orbit/ }).click();
    await page.getByRole('tab', { name: 'Alpha fixture' }).waitFor();
  });
});

test('Orbit protects split-origin API requests and issues one-use WebSocket tickets', { timeout: 40_000 }, async (t) => {
  const ui = await listen((_request, response) => response.end('Orbit UI origin fixture'));
  t.after(() => ui.close());
  const other = await listen((_request, response) => response.end('Unconfigured origin fixture'));
  t.after(() => other.close());
  const origin = `http://127.0.0.1:${ui.address().port}`;
  const otherOrigin = `http://127.0.0.1:${other.address().port}`;
  const backendHost = 'orbit-backend.test';
  const accessToken = 'orbit-integration-test-access-key';
  const backend = await startOrbit(t, ui.address().port, {
    ORBIT_TEST_SPLIT_AUTH: '1',
    ORBIT_ORIGIN: origin,
    ORBIT_BACKEND_HOST: backendHost,
    ORBIT_ACCESS_TOKEN: accessToken,
  });

  const headers = { Origin: origin, Host: backendHost };
  const config = await requestApi(backend, '/api/config', { headers });
  assert.equal(config.status, 200);
  assert.equal(JSON.parse(config.body).authRequired, true);
  assert.equal(config.headers['access-control-allow-origin'], origin);
  assert.equal(config.headers['access-control-allow-credentials'], undefined);

  const preflightHeaders = {
    ...headers,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type',
  };
  const preflight = await requestApi(backend, '/api/login', { method: 'OPTIONS', headers: preflightHeaders });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], origin);
  const rejectedPreflight = await requestApi(backend, '/api/login', {
    method: 'OPTIONS', headers: { ...preflightHeaders, Origin: otherOrigin },
  });
  assert.equal(rejectedPreflight.status, 403);
  assert.equal(rejectedPreflight.headers['access-control-allow-origin'], undefined);
  const wrongHost = await requestApi(backend, '/api/config', { headers: { ...headers, Host: 'other-backend.test' } });
  assert.equal(wrongHost.status, 421);

  const login = await requestApi(backend, '/api/login', { method: 'POST', headers, body: { token: accessToken } });
  assert.equal(login.status, 200);
  const session = JSON.parse(login.body);
  assert.equal(typeof session.token, 'string');
  const anonymousTicket = await requestApi(backend, '/api/session-ticket', { method: 'POST', headers });
  assert.equal(anonymousTicket.status, 401);
  const ticketResponse = await requestApi(backend, '/api/session-ticket', {
    method: 'POST', headers: { ...headers, Authorization: `Bearer ${session.token}` },
  });
  assert.equal(ticketResponse.status, 200);
  const { ticket } = JSON.parse(ticketResponse.body);
  assert.equal(typeof ticket, 'string');
  const protocols = ['orbit.v1', `ticket.${ticket}`];
  const wsHeaders = { Host: backendHost };
  assert.equal(await rejectedUpgrade(t, backend, { origin: otherOrigin, protocols, headers: wsHeaders }), 403);
  assert.equal(await rejectedUpgrade(t, backend, { origin, protocols, headers: { Host: 'other-backend.test' } }), 403);

  const wire = await connect(t, backend, { origin, protocols, headers: wsHeaders });
  assert.equal(wire.protocol, 'orbit.v1');
  await wire.waitFor((event) => Boolean(activeTab(event)));
  wire.send({ type: 'ping', id: 17 });
  const pong = await wire.waitFor((event) => event.type === 'pong');
  assert.equal(pong.id, 17);
  assert.equal(await rejectedUpgrade(t, backend, { origin, protocols, headers: wsHeaders }), 403);
});

test('browser activity extends the idle deadline while passive traffic leaves it unchanged', { timeout: 30_000 }, async (t) => {
  const idleMs = 2_400;
  const site = await listen(fixture);
  t.after(() => site.close());
  const siteOrigin = `http://127.0.0.1:${site.address().port}`;
  const backend = await startOrbit(t, site.address().port, {
    ORBIT_TEST_IDLE_MS: String(idleMs),
    ORBIT_MAX_SESSIONS: '1',
  });
  const wire = await connect(t, backend);
  const initial = await wire.waitFor((event) => Boolean(activeTab(event)));
  wire.send({ type: 'navigate', url: `${siteOrigin}/alpha` });
  await wire.waitFor((event) => activeTab(event)?.title === 'Alpha fixture' && !activeTab(event).loading);
  let width = 790;
  const passive = setInterval(() => {
    wire.send({ type: 'ping', id: 23 });
    wire.send({ type: 'mouse', action: 'move', x: width / 10, y: 15 });
    wire.send({ type: 'resize', width, height: 600 });
    width = width === 790 ? 800 : 790;
  }, 150);
  t.after(() => clearInterval(passive));
  await wire.waitFor((event) => event.type === 'pong' && event.id === 23);
  await delay(700);

  const activityAt = performance.now();
  wire.send({ type: 'newTab', url: `${siteOrigin}/beta` });
  await wire.waitFor((event) => activeTab(event)?.title === 'Beta fixture' && event.activeTabId !== initial.activeTabId);
  const [code, reason] = await wire.waitForClose(AbortSignal.timeout(5_000));
  clearInterval(passive);
  assert.equal(code, 4000);
  assert.equal(reason.toString(), 'Idle timeout');
  assert.ok(performance.now() - activityAt >= idleMs - 100, 'Valid browser activity should restart the idle deadline.');

  const deadline = performance.now() + 3_000;
  let replacement;
  while (!replacement) {
    try {
      replacement = await connect(t, backend);
    } catch (error) {
      if (!error.message.includes('Unexpected server response: 503') || performance.now() >= deadline) throw error;
      await delay(200);
    }
  }
  const fresh = await replacement.waitFor((event) => Boolean(activeTab(event)));
  assert.equal(fresh.tabs.length, 1);
  assert.notEqual(fresh.activeTabId, initial.activeTabId);
});
