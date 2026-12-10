import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const canvasSelector = '.remote-view__canvas';

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function fixture(request, response) {
  const { pathname } = new URL(request.url, 'http://fixture');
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

async function startOrbit(t, targetPort) {
  const child = spawn(process.execPath, ['server/index.js'], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      ORBIT_HOST: '127.0.0.1',
      ORBIT_PORT: '0',
      ORBIT_TEST_TARGET_PORT: String(targetPort),
      ORBIT_CHROMIUM_SANDBOX: '0',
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

async function connect(t, origin) {
  const socket = new WebSocket(new URL('/ws', origin.replace('http:', 'ws:')), { origin });
  t.after(() => socket.terminate());
  const events = [];
  socket.on('message', (data, isBinary) => {
    let entry;
    if (isBinary) {
      const delimiter = data.indexOf(0);
      const jpeg = data.subarray(delimiter + 1);
      entry = { type: 'frame', id: data.toString('utf8', 0, delimiter), jpeg: jpeg[0] === 0xff && jpeg[1] === 0xd8 };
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
    send(message) { socket.send(JSON.stringify(message)); },
    cursor() { return events.length; },
    waitFor,
  };
}

function activeTab(event) {
  if (event.type === 'tabs') return event.tabs.find((tab) => tab.id === event.activeTabId);
  return undefined;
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
    await wire.waitFor((event) => event.type === 'frame' && event.id === alphaId && event.jpeg);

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

  await t.test('keeps other local services outside the remote browser', async (t) => {
    let requests = 0;
    const privateSite = await listen((_request, response) => {
      requests += 1;
      response.end('<title>Private service</title>');
    });
    t.after(() => privateSite.close());
    const wire = await connect(t, origin);
    await wire.waitFor((event) => Boolean(activeTab(event)));
    const beforeNavigation = wire.cursor();
    wire.send({ type: 'navigate', url: `http://127.0.0.1:${privateSite.address().port}/private` });
    await wire.waitFor((event) => Boolean(activeTab(event)?.error) && !activeTab(event).loading, beforeNavigation);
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

  await t.test('renders the fixture in React, forwards input, and persists bookmarks', async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.ORBIT_CHROMIUM_EXECUTABLE || undefined,
      chromiumSandbox: false,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1250, height: 850 } });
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
    await page.getByRole('tab', { name: 'Typed orbit' }).waitFor();

    await page.getByRole('button', { name: 'Bookmark this page' }).click();
    await page.getByRole('button', { name: 'Remove bookmark' }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: 'Open quick tools' }).click();
    await page.locator('aside').getByRole('button', { name: /^Typed orbit/ }).click();
    await page.getByRole('tab', { name: 'Alpha fixture' }).waitFor();
  });
});
