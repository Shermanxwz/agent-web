import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function failure(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }
function inside(root, candidate) { const relative = path.relative(root, candidate); return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); }

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/u.test(value) || value.length > 4096) throw failure('DIRECTORY_PATH_INVALID', '请输入有效的系统绝对路径。');
  const result = path.resolve(value);
  if (['/proc', '/sys', '/dev', '/run'].some(root => inside(root, result))) throw failure('DIRECTORY_PATH_UNAVAILABLE', '该系统目录不用于项目集合。', 403);
  return result;
}

async function openDirectory(value) {
  const directory = absolute(value);
  let current = directory;
  try {
    for (;;) {
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('DIRECTORY_PATH_UNSAFE', '目录路径不能包含文件或符号链接。');
      const parent = path.dirname(current); if (current === parent) break; current = parent;
    }
    const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const identity = await handle.stat();
    const check = async () => {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino || await fs.realpath(directory) !== directory) throw failure('DIRECTORY_PATH_REPLACED', '目录已改变，请重新浏览。', 409);
    };
    try { await check(); } catch (error) { await handle.close(); throw error; }
    return { directory, handle, check, pinned: process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : directory };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw failure('DIRECTORY_NOT_FOUND', '目录不存在，请先浏览父目录并新建文件夹。', 404);
    if (error.code === 'EACCES' || error.code === 'EPERM') throw failure('DIRECTORY_PERMISSION_DENIED', '没有权限访问该目录。', 403);
    throw error;
  }
}

export async function browseCollectionDirectories(value, { stateDir = '' } = {}) {
  const opened = await openDirectory(value);
  try {
    const iterator = await fs.opendir(opened.pinned);
    const directories = []; let scanned = 0, truncated = false;
    for await (const item of iterator) {
      scanned += 1;
      if (item.isDirectory()) directories.push({ name: item.name, path: path.join(opened.directory, item.name) });
      if (directories.length >= 500 || scanned >= 8000) { truncated = true; break; }
    }
    await opened.check();
    let writable = true;
    try { await fs.access(opened.pinned, constants.W_OK | constants.X_OK); } catch { writable = false; }
    const directory = opened.directory;
    return { path: directory, parent: directory === path.parse(directory).root ? null : path.dirname(directory), directories: directories.sort((a, b) => a.name.localeCompare(b.name)), truncated, writable,
      selectable: writable && directory !== path.parse(directory).root && directory !== os.homedir() && directory !== stateDir };
  } finally { await opened.handle.close(); }
}

export async function createCollectionDirectory(parent, name, { pathGuard = null } = {}) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name === '.' || name === '..' || /[\\/\0-\x1f\x7f]/u.test(name) || Buffer.byteLength(name) > 255) throw failure('DIRECTORY_NAME_INVALID', '文件夹名称不能含路径分隔符或控制字符。');
  const opened = await openDirectory(parent);
  try {
    const target = path.join(opened.directory, name);
    if (pathGuard) await pathGuard(target);
    await opened.check();
    try { await fs.mkdir(path.join(opened.pinned, name), { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST') throw failure('DIRECTORY_EXISTS', '同名文件或文件夹已存在，不会覆盖。', 409);
      if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw failure('DIRECTORY_PERMISSION_DENIED', '没有权限在此新建文件夹。', 403);
      throw error;
    }
    await opened.check();
    return { path: target, created: true };
  } finally { await opened.handle.close(); }
}
