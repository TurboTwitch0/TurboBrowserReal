import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

const marker = '.orbit-worker-v1';
const workerName = /^worker-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/;

function privateDirectory(info, uid) {
  return info.isDirectory() && info.uid === uid && (info.mode & 0o777) === 0o700;
}

async function processNamespace() {
  if (process.platform !== 'linux') return process.platform + ':' + hostname();
  try {
    const [namespace, boot] = await Promise.all([
      readlink('/proc/self/ns/pid'),
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    ]);
    return namespace + ':' + boot.trim();
  } catch {
    // A mounted workspace may outlive its PID namespace. Skip stale cleanup if we cannot identify it.
    return null;
  }
}

function definitelyExited(pid) {
  if (pid === process.pid || pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function isAbandoned(directory, uid, pid, namespace) {
  if (!definitelyExited(pid)) return false;
  let file;
  try {
    const info = await lstat(directory);
    if (!privateDirectory(info, uid)) return false;
    const markerPath = join(directory, marker);
    const markerInfo = await lstat(markerPath);
    if (!markerInfo.isFile()) return false;
    file = await open(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const owned = await file.stat();
    if (!owned.isFile() || owned.uid !== uid || owned.nlink !== 1 ||
        (owned.mode & 0o777) !== 0o600 || owned.size > 320) return false;
    const tag = JSON.parse(await file.readFile('utf8'));
    return tag.version === 1 && tag.pid === pid && tag.namespace === namespace;
  } catch {
    return false;
  } finally {
    await file?.close();
  }
}

async function cleanAbandoned(root, uid, namespace) {
  if (!namespace) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = workerName.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (await isAbandoned(path, uid, Number(match[1]), namespace)) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

export async function createDownloadScratch(base = tmpdir()) {
  const uid = process.getuid?.();
  if (uid === undefined) return mkdtemp(join(base, 'orbit-downloads-'));

  const parent = await realpath(base);
  const parentInfo = await lstat(parent);
  const sticky = (parentInfo.mode & 0o1000) !== 0;
  // Some rootless containers expose the system temporary directory under the unmapped UID.
  const trustedOwner = [0, uid].includes(parentInfo.uid) || (sticky && parentInfo.uid === 65534 && parent === await realpath(tmpdir()));
  if (!parentInfo.isDirectory() || !trustedOwner || ((parentInfo.mode & 0o022) !== 0 && !sticky)) {
    throw new Error('Orbit download storage needs an owned private directory or a sticky temporary directory.');
  }
  const root = join(parent, '.orbit-downloads-v1-' + uid);
  try {
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!privateDirectory(await lstat(root), uid)) {
    throw new Error('Orbit download storage needs a private, owned Orbit directory.');
  }
  const namespace = await processNamespace();
  await cleanAbandoned(root, uid, namespace);
  const path = await mkdtemp(join(root, 'worker-' + process.pid + '-'));
  try {
    await writeFile(join(path, marker), JSON.stringify({ version: 1, pid: process.pid, namespace }), {
      flag: 'wx', mode: 0o600,
    });
    return path;
  } catch (error) {
    await rm(path, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
