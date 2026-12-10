import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { createBrowserSession } from '../server/browser.js';

async function waitFor(predicate, description) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  assert.fail(description);
}

function frameObserver() {
  const frames = [];
  return {
    frames,
    send(value) {
      if (!Buffer.isBuffer(value)) return;
      frames.push(value.subarray(value.indexOf(0) + 1));
    },
    async expectColor(channel, cursor = 0, firstOnly = false) {
      await waitFor(async () => {
        while (cursor < frames.length) {
          const frame = frames[cursor++];
          assert.equal(frame.toString('ascii', 0, 4), 'RIFF');
          assert.equal(frame.toString('ascii', 8, 12), 'WEBP');
          const pixel = await sharp(frame)
            .extract({ left: 25, top: 25, width: 1, height: 1 }).raw().toBuffer();
          if (pixel[channel] > 150 && pixel[channel === 0 ? 2 : 0] < 80) return true;
          if (firstOnly) assert.fail(`The first resumed frame showed the stale color ${[...pixel].join(', ')}`);
        }
        return false;
      }, 'Expected the browser to deliver the updated static page color');
    },
  };
}

test('capture resumes at the final paint and can fall back from native WebP', { timeout: 30_000 }, async (t) => {
  const fixture = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><title>Capture fixture</title><body style="background:#c02e25">');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => fixture.close());

  const browser = await chromium.launch({ executablePath: process.env.ORBIT_CHROMIUM_EXECUTABLE || undefined });
  t.after(() => browser.close());
  const url = `http://127.0.0.1:${fixture.address().port}`;

  await t.test('delivers the latest static frame after backpressure clears', async (t) => {
    const observer = frameObserver();
    let drop = false;
    const session = await createBrowserSession({
      browser, send: observer.send, getStreamBudget: () => ({ fps: 24, quality: 60, drop }),
    });
    t.after(() => session.close());
    await session.handle({ type: 'resize', width: 640, height: 360 });
    await session.handle({ type: 'navigate', url });
    await observer.expectColor(0);

    drop = true;
    const cursor = observer.frames.length;
    const [page] = browser.contexts().at(-1).pages();
    await page.evaluate(() => { document.body.style.background = '#c07518'; });
    await delay(150);
    await page.evaluate(async () => {
      document.body.style.background = '#2029bd';
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await delay(150);
    assert.equal(observer.frames.length, cursor);
    drop = false;
    await observer.expectColor(2, cursor, true);
  });

  await t.test('streams WebP from real JPEG capture when Chromium rejects native WebP', async (t) => {
    const observer = frameObserver();
    const attempted = [];
    let receivedJpeg = false;
    const browserWithOlderCapture = {
      async newContext(options) {
        const context = await browser.newContext(options);
        const newCDPSession = context.newCDPSession.bind(context);
        context.newCDPSession = async (page) => {
          const client = await newCDPSession(page);
          const send = client.send.bind(client);
          client.on('Page.screencastFrame', ({ data }) => { receivedJpeg ||= data.startsWith('/9j/'); });
          client.send = async (command, params) => {
            if (command === 'Page.startScreencast') {
              attempted.push(params.format);
              if (params.format === 'webp') throw new Error('Chromium does not support WebP screencasting');
            }
            return send(command, params);
          };
          return client;
        };
        return context;
      },
    };
    const session = await createBrowserSession({ browser: browserWithOlderCapture, send: observer.send });
    t.after(() => session.close());
    await session.handle({ type: 'resize', width: 640, height: 360 });
    await session.handle({ type: 'navigate', url });
    await waitFor(() => receivedJpeg, 'Expected a real JPEG source frame');
    await observer.expectColor(0);
    assert.deepEqual(attempted, ['webp', 'jpeg']);

    const cursor = observer.frames.length;
    const [page] = browser.contexts().at(-1).pages();
    await page.evaluate(() => { document.body.style.background = '#2029bd'; });
    await observer.expectColor(2, cursor);
  });
});
