import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** Private gateway bookkeeping; never stores the browser's bearer cookie. */
export function sessionState(file) {
  return {
    async read() {
      try {
        if (fs.statSync(file).size > 2 * 1024 * 1024) return null;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
      }
    },
    async write(state) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, file);
      } finally { try { fs.unlinkSync(temporary); } catch { /* renamed or not created */ } }
    },
  };
}
