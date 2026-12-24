import fs from 'node:fs/promises';
import path from 'node:path';

// Remove only explicitly owned local artifacts, never descend into a mount or
// through a symlink ancestor. Partial failures propagate so cleanup is retried.
export async function inspectOwnedLocalTree(target, { mountinfo = '/proc/self/mountinfo' } = {}) {
  const root = path.resolve(target);
  if (['/', '/root', '/home', '/opt', '/tmp', '/var', '/mnt', '/media'].includes(root)) throw new Error('Refusing broad cleanup root');
  let st;
  try { st = await fs.lstat(root); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const lines = (await fs.readFile(mountinfo, 'utf8')).split('\n').filter(Boolean);
  const mounts = lines.map(line => line.split(' ')[4]?.replace(/\\040/g, ' ').replace(/\\134/g, '\\'));
  for (const line of lines) {
    const [left,right] = line.split(' - '), fields = left.split(' '), mount = fields[4]?.replace(/\\040/g,' ');
    if (mount !== '/' && (root === mount || root.startsWith(mount + '/')) && (/^(?:fuse|nfs|cifs|smb|9p|ceph)/.test(right || '') || fields[3] !== '/')) throw new Error('Cleanup target is on remote/bind storage');
  }
  if (/^\/(?:mnt|media)(?:\/|$)/.test(root)) throw new Error('Cleanup target is outside local application storage');
  for (const mount of mounts) if (mount === root || mount?.startsWith(root + '/')) throw new Error('Cleanup target contains a mount');
  if (await fs.realpath(path.dirname(root)) !== path.dirname(root)) throw new Error('Cleanup ancestor is a symlink');
  if (st.isSymbolicLink()) throw new Error('Cleanup target is a symlink');
  return {root,stat:st,mounts};
}

export function treeIdentity(stat) {
  return stat ? [stat.dev, stat.ino, stat.birthtimeMs].join(':') : 'absent';
}

export async function removeOwnedLocalTree(target, options = {}) {
  const info = await inspectOwnedLocalTree(target, options); if (!info) return;
  const {root,stat:st,mounts}=info;
  if (options.identity && options.identity !== treeIdentity(st)) throw new Error('目录身份已变化，已停止清理。');
  const device = st.dev, deadline = Date.now() + 30_000; let visited = 0;
  async function remove(current) {
    if (++visited > 100_000 || Date.now() > deadline) throw new Error('Cleanup work budget reached; retry required');
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) return;
    if (current === root && (stat.dev !== st.dev || stat.ino !== st.ino)) throw new Error('Cleanup root changed');
    if (stat.dev !== device || mounts.includes(current)) throw new Error('Cleanup crossed a filesystem boundary');
    options.checkEntry?.(current, stat);
    if (stat.isSymbolicLink()) { await fs.unlink(current); return; }
    if (!stat.isDirectory()) { await fs.unlink(current); return; }
    for (const name of await fs.readdir(current)) await remove(path.join(current, name));
    await fs.rmdir(current);
  }
  await remove(root);
}
