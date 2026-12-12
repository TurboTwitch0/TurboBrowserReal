import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright';

test('the viewer reaches sign-in after the engine returns startup responses', async t => {
  const app = express();
  let configRequests = 0;
  let sessionRequests = 0;
  app.get('/api/config', (_request, response) => {
    configRequests++;
    if (configRequests === 1) {
      response.status(503).type('html').send('<p>Starting the engine</p>');
    } else if (configRequests === 2) {
      response.type('html').send('<p>Still starting the engine</p>');
    } else {
      response.json({ authRequired: true });
    }
  });
  app.use('/api', (_request, response) => {
    sessionRequests++;
    response.sendStatus(400);
  });
  app.use(express.static(fileURLToPath(new URL('../dist/', import.meta.url))));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  await once(server, 'listening');

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.getByText('Checking the browser engine.', { exact: false }).waitFor();
    await page.getByLabel('Access token', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(configRequests, 3);
    assert.equal(sessionRequests, 0);
    assert.equal(await page.getByText('Browser engine unavailable').count(), 0);
  } finally {
    await browser.close();
  }
});
