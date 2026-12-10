import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createDownloadScratch } from '../server/scratch.js';

async function worker(base) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createDownloadScratch } from ${JSON.stringify(new URL('../server/scratch.js', import.meta.url).href)};
    console.log(await createDownloadScratch(process.argv[1]));
    setInterval(() => {}, 1000);
  `, base], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const path = await Promise.race([
    once(lines, 'line').then(([line]) => line),
    exit.then(([code]) => { throw new Error('Download storage worker exited before setup: ' + code); }),
  ]);
  return { child, exit, path };
}

test('download scratch reclaims only tagged abandoned workers', {
  skip: process.getuid === undefined,
  timeout: 10_000,
}, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'orbit-scratch-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sibling = await worker(base);
  t.after(async () => {
    sibling.child.kill('SIGTERM');
    await sibling.exit;
  });

  const abandoned = await worker(base);
  t.after(async () => {
    abandoned.child.kill('SIGTERM');
    await abandoned.exit;
  });
  const tag = JSON.parse(await readFile(join(abandoned.path, '.orbit-worker-v1'), 'utf8'));
  if (!tag.namespace) return t.skip('The host does not expose the worker PID namespace.');
  const root = dirname(abandoned.path);
  const unrelated = join(root, basename(abandoned.path).slice(0, -6) + 'empty0');
  const outside = join(base, 'unrelated');
  const link = join(root, basename(abandoned.path).slice(0, -6) + 'slink0');
  await mkdir(unrelated, { mode: 0o700 });
  await mkdir(outside, { mode: 0o700 });
  await writeFile(join(outside, 'keep.txt'), 'unrelated contents');
  await symlink(outside, link, 'dir');
  await writeFile(join(abandoned.path, 'partial.crdownload'), 'orphan download');
  abandoned.child.kill('SIGKILL');
  await abandoned.exit;

  const next = await createDownloadScratch(base);
  await assert.rejects(access(abandoned.path), { code: 'ENOENT' });
  await access(sibling.path);
  await access(unrelated);
  await access(next);
  assert.equal(await readFile(join(link, 'keep.txt'), 'utf8'), 'unrelated contents');
});
