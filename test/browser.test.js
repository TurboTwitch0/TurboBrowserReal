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
  if (pathname === '/first-layout') {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html>
      <title>Layout</title>
      <body style="height:1800px;background:#a03134">
        <button style="position:fixed;left:200px;top:160px;width:90px;height:45px">Touch target</button>
        <a style="position:fixed;left:160px;top:350px;width:90px;height:45px;background:white" href="/beta">Swipe target</a>
        <script>
          document.title = 'First layout ' + innerWidth + 'x' + innerHeight + ' at DPR ' + devicePixelRatio;
          document.querySelector('button').addEventListener('click', (event) => {
            document.title = 'Tapped ' + event.clientX + 'x' + event.clientY;
          });
          let wheel = '';
          addEventListener('wheel', (event) => {
            wheel = 'Wheel ' + event.clientX + 'x' + event.clientY + ' delta ' + Math.round(event.deltaY);
            document.title = wheel + ' scroll ' + Math.round(scrollY);
          }, { passive: true });
          addEventListener('scroll', () => {
            if (wheel) document.title = wheel + ' scroll ' + Math.round(scrollY);
          });
        </script>
      </body>`);
    return;
  }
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

async function canvasPoint(page, remoteX, remoteY) {
  return page.locator(canvasSelector).evaluate((canvas, { x, y }) => {
    const rect = canvas.getBoundingClientRect();
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    return {
      x: rect.left + (rect.width - canvas.width * scale) / 2 + x * scale,
      y: rect.top + (rect.height - canvas.height * scale) / 2 + y * scale,
      scale,
    };
  }, { x: remoteX, y: remoteY });
}

async function waitForFirstLayout(page) {
  const title = /^First layout (\d+)x(\d+) at DPR 1$/;
  const tab = page.getByRole('tab', { name: title });
  await tab.waitFor({ timeout: 8_000 });
  const [, widthText, heightText] = (await tab.textContent()).match(title);
  const [width, height] = [Number(widthText), Number(heightText)];
  await page.waitForFunction(({ selector, width, height }) => {
    const canvas = document.querySelector(selector);
    if (!(canvas instanceof HTMLCanvasElement) || canvas.width !== width || canvas.height !== height) return false;
    const pixel = canvas.getContext('2d').getImageData(width - 5, height - 5, 1, 1).data;
    return pixel[0] > 110 && pixel[1] < 75 && pixel[2] < 80;
  }, { selector: canvasSelector, width, height }, { timeout: 8_000 });
  return [width, height];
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

async function connect(t, backend, { origin = backend, protocols = [], headers, onFrame } = {}) {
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
      onFrame?.(image);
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
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2.5,
    });
    let sockets;
    await page.routeWebSocket(/\/ws$/, (route) => {
      sockets = [route, route.connectToServer()];
    });
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Orbit Hub' }).waitFor();
    const address = page.getByRole('textbox', { name: 'Address and search' }).or(page.getByRole('combobox', { name: 'Address and search' }));
    const [surfaceWidth, surfaceHeight] = await page.locator('#orbit-surface').evaluate((el) => [el.clientWidth, el.clientHeight]);
    await address.fill(`${siteOrigin}/first-layout`);
    await address.press('Enter');
    const [width, height] = await waitForFirstLayout(page);
    assert.equal(await page.evaluate(() => devicePixelRatio), 2.5);
    assert.equal(width, 1280);
    assert.ok(height <= 720 && Math.abs(height - surfaceHeight * width / surfaceWidth) <= 1);

    const wheel = await canvasPoint(page, 200, 250);
    await page.locator(canvasSelector).evaluate((canvas) => {
      canvas.addEventListener('wheel', (event) => {
        canvas.dataset.wheelSample = JSON.stringify({ delta: event.deltaY, mode: event.deltaMode });
      }, { once: true });
    });
    await page.mouse.move(wheel.x, wheel.y);
    await page.mouse.wheel(0, 120);
    const wheelTitle = /^Wheel (\d+)x(\d+) delta (\d+) scroll [1-9]\d*$/;
    const wheelTab = page.getByRole('tab', { name: wheelTitle });
    await wheelTab.waitFor({ timeout: 8_000 });
    const [, wheelX, wheelY, delta] = (await wheelTab.textContent()).match(wheelTitle).map(Number);
    const sample = JSON.parse(await page.locator(canvasSelector).getAttribute('data-wheel-sample'));
    assert.equal(sample.mode, 0);
    const expectedDelta = sample.delta / wheel.scale;
    assert.ok(Math.abs(wheelX - 200) <= 1 && Math.abs(wheelY - 250) <= 1);
    assert.ok(Math.abs(delta - expectedDelta) <= 1, `Wheel delta ${delta}, expected ${expectedDelta}`);
    await address.fill(`${siteOrigin}/alpha`);
    await address.press('Enter');
    await page.getByRole('tab', { name: 'Alpha fixture' }).waitFor();

    await page.waitForFunction((selector) => {
      const canvas = document.querySelector(selector);
      if (!(canvas instanceof HTMLCanvasElement)) return false;
      const pixel = canvas.getContext('2d').getImageData(canvas.width - 5, canvas.height - 5, 1, 1).data;
      return pixel[0] > 110 && pixel[1] < 75 && pixel[2] < 80 && pixel[3] === 255;
    }, canvasSelector);

    const point = await canvasPoint(page, 90, 90);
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

  await t.test('maps touches through letterboxing in a tall, high-DPR viewer', async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.ORBIT_CHROMIUM_EXECUTABLE || undefined,
      chromiumSandbox: false,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 375, height: 1200 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true,
    });
    const initialResize = Promise.withResolvers();
    let attemptedURL;
    let touches = 0;
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const message = JSON.parse(payload);
      if (message.type === 'resize') initialResize.resolve(message);
      if (message.type === 'navigate') attemptedURL = message.url;
      if (message.type === 'mouse' && message.action === 'down') touches++;
    }));
    await page.goto(origin);
    await page.locator('.connection[data-status="connected"]').waitFor({ timeout: 8_000 });
    const resize = await Promise.race([initialResize.promise, delay(8_000, null, { ref: false })]);
    assert.ok(resize, 'The mobile viewer did not send its initial viewport to the worker.');
    const address = page.getByRole('combobox', { name: 'Address and search' });
    await address.fill(`${siteOrigin}/first-layout`);
    assert.equal(await address.inputValue(), `${siteOrigin}/first-layout`);
    await address.press('Enter');
    let dimensions;
    try {
      dimensions = await waitForFirstLayout(page);
    } catch (error) {
      const titles = await page.getByRole('tab').allTextContents();
      t.diagnostic(`Mobile viewport failed: ${JSON.stringify({ resize, attemptedURL, titles })}`);
      throw error;
    }
    assert.equal(await page.evaluate(() => devicePixelRatio), 3);
    assert.deepEqual(dimensions, [320, 720]);

    const imageTop = await canvasPoint(page, 0, 0);
    const bounds = await page.locator(canvasSelector).boundingBox();
    assert.ok(imageTop.y - bounds.y > 10);
    await page.touchscreen.tap(bounds.x + 15, bounds.y + 5);
    const tap = await canvasPoint(page, 245, 180);
    await page.touchscreen.tap(tap.x, tap.y);
    const tapTitle = /^Tapped (\d+)x(\d+)$/;
    const tapTab = page.getByRole('tab', { name: tapTitle });
    await tapTab.waitFor({ timeout: 8_000 });
    const [, tapX, tapY] = (await tapTab.textContent()).match(tapTitle).map(Number);
    assert.ok(Math.abs(tapX - 245) <= 1 && Math.abs(tapY - 180) <= 1);
    assert.equal(touches, 1);

    const start = await canvasPoint(page, 205, 370);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: start.x, y: start.y }],
    });
    for (const offset of [35, 70, 105, 140]) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: start.x, y: start.y - offset }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.getByRole('tab', { name: /^Wheel .* scroll [1-9]\d*$/ }).waitFor({ timeout: 8_000 });
    assert.equal(touches, 1);
    assert.equal(await address.inputValue(), `${siteOrigin}/first-layout`);
  });

  await t.test('offers the original search on the device after a verification redirect', async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.ORBIT_CHROMIUM_EXECUTABLE || undefined,
      chromiumSandbox: false,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1250, height: 850 } });
    const redirectedURL = `${siteOrigin}/verification?session=fixture`;
    let submittedURL;
    let publish;
    let submissions = 0;
    await page.routeWebSocket(/\/ws$/, (socket) => {
      publish = (url, title, loading = false) => {
        const tab = { id: 'search-fixture', url, title, loading };
        socket.send(JSON.stringify({ type: 'tabs', tabs: [tab], activeTabId: tab.id }));
      };
      publish('', 'New Tab');
      socket.onMessage((payload) => {
        const message = JSON.parse(payload);
        if (message.type !== 'navigate') return;
        submittedURL = message.url;
        publish(submittedURL, 'Loading search', true);
        publish(redirectedURL, 'Loading verification', true);
        publish(redirectedURL, `Verification fixture ${++submissions}`);
      });
    });

    await page.goto(origin);
    const query = page.getByRole('textbox', { name: 'Search the web' });
    await query.fill("what's orbit");
    await query.press('Enter');
    await page.getByRole('tab', { name: 'Verification fixture 1' }).waitFor();
    assert.equal(new URL(submittedURL).searchParams.get('q'), "what's orbit");
    await page.waitForFunction((expected) =>
      document.querySelector('input[aria-label="Address and search"]')?.value === expected, redirectedURL);
    const link = page.getByRole('link', { name: 'Open on my device' });
    assert.equal(await link.getAttribute('href'), submittedURL);
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.deepEqual(new Set((await link.getAttribute('rel')).split(' ')), new Set(['noopener', 'noreferrer']));
    assert.equal(await link.getAttribute('referrerpolicy'), 'no-referrer');

    const cleanSearch = new URL(submittedURL);
    cleanSearch.search = '?q=another%20search';
    const searchWithMetadata = new URL(cleanSearch);
    searchWithMetadata.searchParams.append('session', 'fixture');
    searchWithMetadata.searchParams.append('source', 'fixture');
    const address = page.getByRole('combobox', { name: 'Address and search' });
    await address.fill(searchWithMetadata.href);
    await address.press('Enter');
    await page.getByRole('tab', { name: 'Verification fixture 2' }).waitFor();
    assert.equal(await link.getAttribute('href'), cleanSearch.href);

    const onPageSearch = new URL(cleanSearch);
    onPageSearch.search = '?q=streamed%20page';
    const onPageWithMetadata = new URL(onPageSearch);
    onPageWithMetadata.searchParams.append('session', 'fixture');
    publish(onPageWithMetadata.href, 'Search started on page', true);
    publish(redirectedURL, 'Loading verification', true);
    publish(redirectedURL, 'On-page verification fixture');
    await page.getByRole('tab', { name: 'On-page verification fixture' }).waitFor();
    assert.equal(await link.getAttribute('href'), onPageSearch.href);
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

test('a frozen authenticated viewer only queues five frames and resumes with the latest image', { timeout: 30_000 }, async (t) => {
  const site = await listen((request, response) => {
    if (request.url !== '/flow') return response.writeHead(404).end();
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Frame window fixture</title>
      <body style="background:#cc1333">
      <button id="latest" style="position:fixed;top:10px;left:10px;width:170px;height:50px">Change frame</button>
      <script>
        let turn = false;
        const animation = setInterval(() => {
          turn = !turn;
          document.body.style.background = turn ? '#2033cc' : '#cc1333';
        }, 80);
        document.getElementById('latest').onclick = () => {
          clearInterval(animation);
          document.body.style.background = '#00e560';
          document.title = 'Latest frame fixture';
        };
      </script>`);
  });
  t.after(() => site.close());
  const origin = `http://127.0.0.1:${site.address().port}`;
  const accessToken = 'orbit-local-frame-window-fixture-token';
  const backend = await startOrbit(t, site.address().port, {
    ORBIT_TEST_SPLIT_AUTH: '1',
    ORBIT_ORIGIN: origin,
    ORBIT_ACCESS_TOKEN: accessToken,
  });
  const login = await requestApi(backend, '/api/login', {
    method: 'POST', headers: { Origin: origin }, body: { token: accessToken },
  });
  assert.equal(login.status, 200);
  const { token } = JSON.parse(login.body);
  const issued = await requestApi(backend, '/api/session-ticket', {
    method: 'POST', headers: { Origin: origin, Authorization: 'Bearer ' + token },
  });
  assert.equal(issued.status, 200);
  const { ticket } = JSON.parse(issued.body);
  let count = 0;
  let latestImage;
  const wire = await connect(t, backend, {
    origin, protocols: ['orbit.v1', 'ticket.' + ticket],
    onFrame(image) { count++; latestImage = image; },
  });
  assert.equal(wire.protocol, 'orbit.v1');
  await wire.waitFor((event) => Boolean(activeTab(event)));
  wire.send({ type: 'frameFlow', version: 1 });
  const { window } = await wire.waitFor((event) => event.type === 'frameFlow');
  assert.equal(window, 5);
  wire.send({ type: 'navigate', url: origin + '/flow' });
  await wire.waitFor((event) => activeTab(event)?.title === 'Frame window fixture');
  await wire.waitFor((event) => event.type === 'frame' && count >= window);
  const preAck = wire.cursor();
  wire.send({ type: 'frameAck', received: window + 1, displayed: 0 });
  wire.send({ type: 'frameAck', received: window, displayed: window + 1 });
  const pingAt = performance.now();
  wire.send({ type: 'ping', id: 'frozen' });
  await wire.waitFor((event) => event.type === 'pong' && event.id === 'frozen', preAck);
  const pingMs = Math.round(performance.now() - pingAt);

  wire.send({ type: 'mouse', action: 'down', button: 'left', x: 45, y: 30 });
  wire.send({ type: 'mouse', action: 'up', button: 'left', x: 45, y: 30 });
  await wire.waitFor((event) => activeTab(event)?.title === 'Latest frame fixture', preAck);
  await delay(260);
  assert.equal(count, window, 'Withheld or invalid acknowledgments must not advance the frame window.');

  const resumeAt = performance.now();
  const preResume = wire.cursor();
  wire.send({ type: 'frameAck', received: window, displayed: 0 });
  const frame = await wire.waitFor((event) => event.type === 'frame', preResume);
  assert.equal(frame.webp, true);
  const resumeMs = Math.round(performance.now() - resumeAt);
  const resumedImage = latestImage;
  const { default: sharp } = await import('sharp');
  const [red, green, blue] = await sharp(resumedImage).extract({ left: 200, top: 200, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(green > 200 && red < 30 && blue < 130, 'Resume should show the latest green frame.');
  t.diagnostic(`Outstanding frame ceiling ${window}. Frozen-viewer pong ${pingMs} ms. Latest frame after acknowledgment ${resumeMs} ms.`);
});
