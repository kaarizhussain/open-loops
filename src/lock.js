/* One writer at a time, for a file that is read whole and written whole.
 *
 * The ledger is loaded at the start of a run and written back at the end. Two digest runs on the same day (a catch-up run beside one started by
 * hand) each loaded it, each wrote it, and the last write won: the first run's reference, rows and verdicts were gone, and replies typed under the
 * digest it had posted were then read as replies to nothing (stress test 2026-12-01). restores.json had the same read-then-write race.
 *
 * So a writer takes a lock file beside the file first: created only if absent, holding the process id and the time. A lock left by a process that
 * is no longer running, or one older than `staleMs`, is taken over, so a run that died cannot block every run after it. Anyone else is refused
 * before they have changed anything.
 */
var fs = require('fs');

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function busyError(file, held) {
  var when = held && typeof held.at === 'string' ? held.at.slice(11, 16) + ' UTC' : 'an unknown time';
  var e = new Error('Another run is already writing ' + file + ' (process ' + ((held && held.pid) || '?') + ', started ' + when +
    '). This run stopped before changing anything. Let that run finish; if no run is going, delete ' + file + '.lock and run again.');
  e.exitCode = 5;
  return e;
}

/* Takes the lock on `file`, or throws. Returns the function that releases it; releasing twice, or after a takeover, removes nothing of anyone else's. */
function acquire(file, opts) {
  var staleMs = (opts && opts.staleMs) || 30 * 60000, lock = file + '.lock';
  var mine = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  for (var attempt = 0; attempt < 2; attempt++) {
    try {
      var fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, mine); } finally { fs.closeSync(fd); }
      var released = false;
      return function release() {
        if (released) return;
        released = true;
        try { if (fs.readFileSync(lock, 'utf8') === mine) fs.unlinkSync(lock); } catch (ignore) { /* already gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      var held = null;
      try { held = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch (ignore) { /* being written, or damaged: judged by its age below */ }
      var age = Date.now() - (held && Date.parse(held.at) || fs.statSync(lock).mtimeMs);
      var dead = held && Number.isInteger(held.pid) && !alive(held.pid);
      if (attempt === 0 && (dead || !(age < staleMs))) { try { fs.unlinkSync(lock); } catch (ignore) { /* someone else took it over first */ } continue; }
      throw busyError(file, held);
    }
  }
  throw busyError(file, null);
}

/* Runs fn while holding the lock on `file`. */
function withLock(file, fn, opts) {
  var release = acquire(file, opts);
  try { return fn(); } finally { release(); }
}

module.exports = { acquire: acquire, withLock: withLock, alive: alive };
