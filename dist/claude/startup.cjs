const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { assertNoSymlinks } = require('../util/safe-path.cjs');

const STARTUP_DEDUP_MS = 5000;

// An indexed workspace can load both the account and project hook registrations.
// Suppress only simultaneous, identical startup orientation. A resume/compact,
// changed index list, different session, or later startup still gets its context.
// Atomic creation also covers concurrent registrations; cache failures emit.
function claimStartup(contextDir, input, context, now = Date.now()) {
  const id = input.session_id || input.thread_id || process.env.CODEX_THREAD_ID;
  if (process.env.GRAFLY_READONLY === '1' || !id || (input.source && input.source !== 'startup')) return true;
  const key = createHash('sha256').update(JSON.stringify([id, context])).digest('hex');
  try {
    const file = path.join(contextDir, '.cache', 'hook-startup', `${key}.stamp`);
    assertNoSymlinks(file);
    try {
      // NTFS and the Windows coarse wall clock can differ by a few milliseconds.
      // A slightly future timestamp still belongs to the same startup burst.
      const age = now - Math.floor(fs.statSync(file).mtimeMs);
      if (age >= -1000 && age < STARTUP_DEDUP_MS) return false;
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') return true;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '', { flag: 'wx' });
      return true;
    } catch (error) {
      return error.code !== 'EEXIST';
    }
  } catch { return true; }
}
module.exports = { claimStartup };
