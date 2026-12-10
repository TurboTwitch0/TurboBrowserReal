import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { PinnedHttpAgent } from '../server/egress.js';

async function localOrigins(t, maxTotalSockets, handler) {
  const fixture = http.createServer({ keepAliveTimeout: 30_000 }, handler);
  fixture.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    fixture.once('listening', resolve);
    fixture.once('error', reject);
  });
  const agent = new PinnedHttpAgent({ keepAlive: true, maxFreeSockets: 1, maxTotalSockets, timeout: 30_000 });
  t.after(async () => {
    agent.destroy();
    await new Promise((resolve) => fixture.close(resolve));
  });
  return {
    agent,
    get(authority, path = '/') {
      return new Promise((resolve, reject) => {
        const request = http.get({
          host: '127.0.0.1', port: fixture.address().port, agent, orbitAuthority: authority, path,
          signal: AbortSignal.timeout(2_000),
        }, (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
          response.once('error', reject);
        });
        request.once('error', reject);
      });
    },
  };
}

test('a full HTTP pool makes room for a different authority without waiting for idle expiry', async (t) => {
  const { agent, get } = await localOrigins(t, 6, (_request, response) => response.end('fixture'));
  for (let index = 0; index < 6; index += 1) {
    assert.equal(await get(`${index}.fixture:80`), 200);
  }
  assert.equal(Object.keys(agent.freeSockets).length, 6);
  assert.equal(await get('7.fixture:80'), 200);
  assert.equal(agent.totalSocketCount, 6);
});

test('a queued HTTP authority uses the next slot freed by an active request', async (t) => {
  const heldResponse = Promise.withResolvers();
  const { agent, get } = await localOrigins(t, 1, (request, response) => {
    if (request.url === '/held') heldResponse.resolve(response);
    else response.end('fixture');
  });
  const first = get('1.fixture:80', '/held');
  const held = await heldResponse.promise;
  const second = get('2.fixture:80');
  assert.equal(Object.keys(agent.requests).length, 1);
  held.end('fixture');
  assert.deepEqual(await Promise.all([first, second]), [200, 200]);
  assert.equal(agent.totalSocketCount, 1);
});
