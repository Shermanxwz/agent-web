import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isSafeLocalPath, loadForbiddenMounts } from './lifecycle-maintenance.mjs';

const MiB = 1024 * 1024;
const runtime = '/run/user/' + process.getuid?.();
const configRoots = [
  ['systemd', '/etc/systemd/system', '/etc/systemd/user', '/usr/local/lib/systemd/system',
    '/usr/lib/systemd/system', '/usr/lib/systemd/user', '/run/systemd/system',
    runtime + '/systemd/user', path.join(os.homedir(), '.config/systemd/user')],
  ['定时任务', '/etc/crontab', '/etc/cron.d', '/var/spool/cron/crontabs', '/etc/cron.hourly', '/etc/cron.daily', '/etc/cron.weekly', '/etc/cron.monthly'],
  ['网站配置', '/etc/nginx/sites-available', '/etc/nginx/sites-enabled', '/etc/nginx/conf.d',
    '/etc/nginx/nginx.conf', '/etc/caddy/Caddyfile', '/etc/apache2/sites-available', '/etc/apache2/sites-enabled'],
  ['启动配置', '/etc/supervisor/conf.d', '/etc/fstab', '/etc/rc.local', path.join(os.homedir(), '.pm2/dump.pm2')],
];
const sockets = ['/run/docker.sock', '/run/podman/podman.sock', runtime + '/docker.sock', runtime + '/podman/podman.sock'];

function block(kind, name) {
  // Never include configuration contents, environment variables or command lines in responses.
  const label = kind + (name ? '（' + path.basename(name) + '）' : '');
  throw Object.assign(new Error('集合目录仍被' + label + '引用。请先迁出部署或解除引用，再删除集合。'),
    { status: 409, code: 'COLLECTION_DEPLOYMENT_REFERENCE' });
}
function incomplete(kind) {
  throw Object.assign(new Error('无法完整核对' + kind + '，已停止删除。请检查后重试。'),
    { status: 409, code: 'COLLECTION_DEPLOYMENT_UNVERIFIED' });
}
const decode = value => value.replace(/\\(040|011|012|134)/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
const within = (root, target) => target === root || target.startsWith(root + '/');

function references(text, root) {
  const expanded = decode(text).replace(/\\x([0-9a-f]{2})/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/\\ /g, ' ').replace(/(?:%h|\$HOME|\$\{HOME\}|~)(?=\/)/g, () => os.homedir());
  let start = 0;
  for (;;) {
    const i = expanded.indexOf(root, start);
    if (i === -1) return false;
    start = i + root.length;
    if (start === expanded.length || /[\/\s\0:;"',)}\]]/.test(expanded[start])) return true;
  }
}

// GET only, on a known local Unix socket. Include stopped containers: a
// restart or compose redeploy may still require a bind source or project dir.
function containers(socketPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: '/containers/json?all=1', agent: false, signal: AbortSignal.timeout(2500) }, res => {
      let length = 0;
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => {
        if ((length += chunk.length) > 16 * MiB) res.destroy(new Error('limit'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          if (!res.complete || res.statusCode !== 200) throw new Error('inventory');
          const items = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!Array.isArray(items)) throw new Error('inventory');
          resolve(items);
        } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
  });
}

const isPermErr = err => err?.code === 'EACCES' || err?.code === 'EPERM';
const isUnprivileged = () => typeof process.getuid === 'function' && process.getuid() !== 0;

async function checkConfigs(root, roots, mounts, deadline) {
  const unprivileged = isUnprivileged();
  let count = 0, bytes = 0;
  async function visit(kind, file, depth, device) {
    if (++count > 8000 || depth > 5 || Date.now() > deadline) incomplete(kind);
    if (!isSafeLocalPath(path.dirname(file), mounts) || mounts.mountPoints.includes(file)) incomplete(kind);
    const st = await fs.lstat(file).catch(e => {
      if (e.code === 'ENOENT' || (unprivileged && isPermErr(e))) return null;
      throw e;
    });
    if (!st) return;
    if (st.isSymbolicLink()) {
      const target = path.resolve(path.dirname(file), await fs.readlink(file));
      if (within(root, target)) block(kind, file);
      return;
    }
    if (device != null && st.dev !== device) incomplete(kind);
    if (st.isDirectory()) {
      const entries = await fs.readdir(file).catch(e => {
        if (unprivileged && isPermErr(e)) return null;
        throw e;
      });
      if (!entries) return;
      for (const name of entries) {
        if (name.startsWith('.') || /(?:\.bak|\.pem|\.key|\.env|~)$/i.test(name)) continue;
        if (kind === 'systemd' && !/\.(?:service|socket|path|timer|mount|automount|conf|target|d|wants|requires|upholds)$/.test(name)) continue;
        await visit(kind, path.join(file, name), depth + 1, st.dev);
      }
      return;
    }
    if (!st.isFile()) return;
    if (st.size > 2 * MiB || (bytes += st.size) > 32 * MiB) incomplete(kind);
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(e => {
      if (unprivileged && isPermErr(e)) return null;
      throw e;
    });
    if (!handle) return;
    try {
      const current = await handle.stat();
      if (current.dev !== st.dev || current.ino !== st.ino || current.size !== st.size) incomplete(kind);
      const buf = Buffer.alloc(st.size + 1);
      const { bytesRead } = await handle.read(buf);
      if (bytesRead !== st.size) incomplete(kind);
      if (references(buf.toString('utf8'), root)) block(kind, file);
    } finally { await handle.close(); }
  }
  for (const [kind, ...dirs] of roots) for (const dir of dirs) await visit(kind, dir, 0);
}

async function checkProcesses(root, deadline) {
  const unprivileged = isUnprivileged();
  const gone = err => {
    if (!['ENOENT', 'ESRCH', 'EINVAL', 'ENOTDIR'].includes(err.code) && !(unprivileged && isPermErr(err))) throw err;
  };
  const pids = (await fs.readdir('/proc')).filter(name => /^\d+$/.test(name) && Number(name) !== process.pid);
  for (const pid of pids) {
    if (Date.now() > deadline) incomplete('进程引用');
    const dir = '/proc/' + pid;
    const fds = await fs.readdir(dir + '/fd').catch(gone);
    if (fds) {
      const links = ['cwd', 'root', 'exe', ...fds.map(fd => 'fd/' + fd)];
      for (let i = 0; i < links.length; i += 32) {
        const values = await Promise.all(links.slice(i, i + 32).map(link => fs.readlink(dir + '/' + link).catch(gone)));
        if (values.some(target => target && within(root, target.replace(/ \(deleted\)$/, '')))) block('进程', pid);
      }
    }
    const cmd = await fs.readFile(dir + '/cmdline', 'utf8').catch(gone);
    if (cmd && references(cmd, root)) block('进程', pid);
  }
}

export async function assertNoDeploymentReferences(target, {
  roots = configRoots, socketPaths = sockets, mountinfo = '/proc/self/mountinfo',
} = {}) {
  if (process.platform !== 'linux') incomplete('本机部署');
  const root = path.resolve(target);
  const deadline = Date.now() + 10_000;
  let stage = '挂载关系';
  try {
    const mounts = loadForbiddenMounts(mountinfo);
    if (mounts.unavailable || !isSafeLocalPath(root, mounts)) incomplete(stage);
    for (const line of (await fs.readFile(mountinfo, 'utf8')).split('\n').filter(Boolean)) {
      const [, , , source, dest] = line.split(' ');
      if (within(root, decode(source)) || within(root, decode(dest))) block('挂载点');
    }
    // Only allow the explicit local runtime tmpfs mounts for units and sockets.
    mounts.mountPoints = mounts.mountPoints.filter(p => p !== '/run' && p !== runtime);
    stage = '本机服务与定时任务';
    await checkConfigs(root, roots, mounts, deadline);
    stage = '容器挂载';
    const defaultSockets = socketPaths === sockets;
    for (const socketPath of socketPaths) {
      if (!isSafeLocalPath(path.dirname(socketPath), mounts) || mounts.mountPoints.includes(socketPath)) {
        if (defaultSockets && isUnprivileged()) continue;
        incomplete(stage);
      }
      const st = await fs.lstat(socketPath).catch(e => {
        if (e.code === 'ENOENT' || (defaultSockets && isUnprivileged() && isPermErr(e))) return null;
        throw e;
      });
      if (!st) continue;
      if (!st.isSocket()) {
        if (defaultSockets && isUnprivileged() && st.isSymbolicLink()) continue;
        incomplete(stage);
      }
      let items;
      try {
        items = await containers(socketPath);
      } catch (e) {
        if (defaultSockets && isUnprivileged() && isPermErr(e)) continue;
        throw e;
      }
      for (const item of items) {
        if (!Array.isArray(item?.Mounts)) incomplete(stage);
        const sources = item.Mounts.map(m => m.Source).filter(Boolean);
        const compose = ['project.working_dir', 'project.config_files'].map(key => item.Labels?.['com.docker.compose.' + key]);
        if (sources.some(s => within(root, path.resolve(s))) || compose.some(s => s && references(s, root))) {
          block('容器', item.Names?.[0] || item.Id?.slice(0, 12));
        }
      }
    }
    stage = '正在使用目录的进程';
    await checkProcesses(root, deadline);
  } catch (err) {
    if (err?.code?.startsWith('COLLECTION_DEPLOYMENT_')) throw err;
    incomplete(stage);
  }
}
