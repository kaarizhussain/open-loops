/* Three medium findings of the 2026-12-01 stress test, each pinned so it cannot come back.
 *
 *   #14 A null (or otherwise not-a-conversation) entry in conversations or threads crashed the whole run.
 *   #8  A line "=== THREAD REPLIES ===" typed in a message ended the message there; the rest was dropped and not counted.
 *   #10 Two digest runs at once on one ledger: the last write won, and the first run's reference, rows and verdicts were lost.
 */
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var cp = require('child_process');
var slack = require('../src/slack.js');
var lock = require('../src/lock.js');
var { main } = require('../slack-run.js');

var NL = '\n', ME = 'alex@example.com', TS = '1790870400.000001';
var d = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-medium-')), n = 0;
var banner = function (who, uid, ts, body) { return '=== Message from ' + who + ' (' + uid + ') at now ===' + NL + 'Message TS: ' + ts + NL + body; };
var setup = function (run) {
  var cfg = path.join(d, 'cfg' + n + '.json'), input = path.join(d, 'in' + n + '.json');
  fs.writeFileSync(cfg, JSON.stringify({ you: ME, selfUid: 'U0EXAMPLE001', tzOffset: 0, spotCheck: 0, ledger: 'ledger' + n + '.json' }));
  fs.writeFileSync(input, JSON.stringify(Object.assign({ today: '2026-10-05', dm: { messages: [] }, dmLookup: 'searched_none' }, run)));
  n++;
  return { cfg: cfg, input: input, ledger: path.join(d, 'ledger' + (n - 1) + '.json') };
};
var ops = { channel: '#ops', members: [], complete: true, text: banner('Alex Rivera <alex@example.com>', 'U0EXAMPLE001', TS, "I'll send the deck to Pat by Friday.") };

/* ------------------------------ #14 entries that are not conversations ------------------------------ */
[null, '#ops', 5, []].forEach(function (bad) {
  var s = setup({ conversations: [bad, ops], threads: [bad] });
  var out;
  assert.doesNotThrow(function () { out = main([s.input, '--config', s.cfg, '--dry']); }, 'a ' + JSON.stringify(bad) + ' entry does not take the run down');
  assert.ok(/NOT READ — conversation 1 could not be parsed/.test(out), 'it is named as not read' + NL + out);
  assert.ok(/NOT READ — thread 1 could not be parsed/.test(out), 'the thread entry too' + NL + out);
  assert.ok(/read incomplete/.test(out) || /deck/.test(out), 'the read is not passed off as complete');
  assert.ok(/deck/.test(out), 'and the conversation beside it was still read' + NL + out);
});

/* ------------------------------ #8 a typed replies heading ------------------------------ */
var typed = ['Notes from the retro:', '=== THREAD REPLIES ===', "I'll send the summary to Pat by Friday."];
// In a channel read.
var ch = slack.parseChannel(banner('Pat Lee <pat@example.com>', 'U0EXAMPLE002', TS, typed.join(NL)), { channel: '#c', self: ME });
assert.strictEqual(ch.length, 1);
assert.strictEqual(ch[0].body, typed.join(NL), 'the whole message is kept');
// In a reply of a thread read, after the real heading; and the exact real form typed in a reply is text too.
var thread = function (replyBody) {
  return ['=== THREAD PARENT MESSAGE ===', 'From: Pat Lee <pat@example.com> (U0EXAMPLE002)', 'Message TS: ' + TS, 'Can someone own the summary?', '',
    '=== THREAD REPLIES (1 total) ===', '', '--- Reply 1 of 1 ---', 'From: Alex Rivera <alex@example.com> (U0EXAMPLE001)', 'Message TS: 1790870460.000002', replyBody].join(NL);
};
[typed.join(NL), ['Notes:', '=== THREAD REPLIES (3 total) ===', "I'll send the summary to Pat by Friday."].join(NL)].forEach(function (body) {
  var th = slack.parseChannel(thread(body), { channel: '#c', threadId: TS, self: ME, selfUid: 'U0EXAMPLE001' });
  assert.deepStrictEqual(th.map(function (m) { return m.body; }), ['Can someone own the summary?', body], 'parent and the whole reply');
});
// The connector's own heading still ends the parent and is not text.
var real = slack.parseChannel(thread('On it.'), { channel: '#c', threadId: TS });
assert.ok(real.every(function (m) { return m.body.indexOf('THREAD REPLIES') === -1; }));
/* And it still ends a QUOTED parent. The connector quotes an app-posted body line by line; the first version of this fix let the parent line pass
 * the heading check by, so the real heading was not seen, the parent's body ran on into it, stayed quoted, and the digest at the top of its own
 * thread was not a digest: the 2026-12-01 run reported the previous digest's thread as unmatched, and a correction typed there would not apply. */
var quotedThread = ['=== THREAD PARENT MESSAGE ===', 'From: Alex Rivera <alex@example.com> (U0EXAMPLE001)', 'Time: 2026-11-30 11:37:25 EST', 'Message TS: 1796056645.711779',
  '> ```OPEN LOOPS — for 2026-11-30 · Mon · ref 11d1', '> 0 open', '> Nothing outstanding. Genuinely — the list is empty.', '>', '> Reply  3 7 not real · k 1 4 already knew```',
  '> *Sent using* <@U0EXAMPLE009|Claude>', '', '=== THREAD REPLIES (1 total) ===', '', '--- Reply 1 of 1 ---', 'From: Alex Rivera <alex@example.com> (U0EXAMPLE001)',
  'Time: 2026-11-30 11:37:30 EST', 'Message TS: 1796056650.873299', '> ```OPEN LOOPS DETAILS — for 2026-11-30', '> Read 0 messages.```', '> *Sent using* <@U0EXAMPLE009|Claude>'].join(NL);
var qt = slack.parseChannel(quotedThread, { channel: 'DM', threadId: '1796056645.711779', self: ME, selfUid: 'U0EXAMPLE001' });
assert.strictEqual(qt.length, 2, 'parent and one reply');
assert.ok(/^```OPEN LOOPS — for 2026-11-30 · Mon · ref 11d1\n0 open/.test(qt[0].body), 'the quoted parent is unquoted: ' + JSON.stringify(qt[0].body.slice(0, 60)));
assert.ok(qt[0].body.indexOf('THREAD REPLIES') === -1, 'and ends at the heading');
var sq = setup({ conversations: [ops], dmThread: [{ root: '1796056645.711779', text: quotedThread }] });
var qout = main([sq.input, '--config', sq.cfg, '--dry']);
assert.ok(!/NOT APPLIED/.test(qout), 'the previous digest is found, so nothing is unmatched' + NL + qout);

/* ------------------------------ #10 one digest run at a time ------------------------------ */
var exited = cp.spawnSync(process.execPath, ['-e', '0']).pid;    // a process id that is no longer running
var held = function (s, pid, at) { fs.writeFileSync(s.ledger + '.lock', JSON.stringify({ pid: pid, at: at })); };
// Another run holds it: this one stops before reading or writing anything.
var s1 = setup({ conversations: [ops] });
held(s1, process.pid, new Date().toISOString());
assert.throws(function () { main([s1.input, '--config', s1.cfg]); }, /Another run is already writing .*ledger1?\d*\.json/);
assert.ok(!fs.existsSync(s1.ledger), 'nothing was written');
assert.ok(fs.existsSync(s1.ledger + '.lock'), 'and the other run keeps its lock');
// A preview takes no lock and is not refused.
assert.doesNotThrow(function () { main([s1.input, '--config', s1.cfg, '--dry']); });
// A lock left by a run that died, or one that has been held for hours, is taken over.
[[exited, new Date().toISOString()], [process.pid, new Date(Date.now() - 3 * 3600e3).toISOString()]].forEach(function (h) {
  var s = setup({ conversations: [ops] });
  held(s, h[0], h[1]);
  var out = main([s.input, '--config', s.cfg]);
  assert.ok(/deck/.test(out), 'the run went ahead');
  assert.ok(fs.existsSync(s.ledger), 'and wrote its ledger');
  assert.ok(!fs.existsSync(s.ledger + '.lock'), 'and let go of the lock');
});
// A normal run leaves no lock behind, and neither does one that fails.
var s2 = setup({ conversations: [ops] });
main([s2.input, '--config', s2.cfg]);
assert.ok(!fs.existsSync(s2.ledger + '.lock'));
var s3 = setup({ conversations: [ops], today: 'not a date' });
assert.throws(function () { main([s3.input, '--config', s3.cfg]); });
assert.ok(!fs.existsSync(s3.ledger + '.lock'));
// restores.json: a request made while another is being written is refused, not merged away.
var R = require('../src/restore.js'), rd = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-restores-'));
var rel = lock.acquire(path.join(rd, 'restores.json'));
assert.throws(function () { R.addRequest(rd, { ref: 'r1' }, {}, new Date('2026-10-05T12:00:00Z')); }, /Another run is already writing/);
rel();
assert.strictEqual(R.addRequest(rd, { ref: 'r1' }, {}, new Date('2026-10-05T12:00:00Z')).existing, false);
assert.ok(!fs.existsSync(path.join(rd, 'restores.json.lock')));

/* ------------------------------ #12 storeText is true or false ------------------------------ */
var cfgWith = function (v) {
  var f = path.join(d, 'store' + (n++) + '.json');
  var c = { you: ME, ledger: 'l' + n + '.json' };
  if (v !== undefined) c.storeText = v;
  fs.writeFileSync(f, JSON.stringify(c));
  return f;
};
['false', 'no', 'off', 0, 1, 'true', [], {}].forEach(function (v) {
  var f = cfgWith(v);
  assert.throws(function () { main(['--check-config', '--config', f]); }, /"storeText" must be true or false, got /, 'refused: ' + JSON.stringify(v));
  var s = setup({ conversations: [ops] });
  fs.writeFileSync(s.cfg, fs.readFileSync(f));
  assert.throws(function () { main([s.input, '--config', s.cfg, '--dry']); }, /"storeText" must be true or false/, 'and the run will not start: ' + JSON.stringify(v));
});
[true, false, undefined].forEach(function (v) {
  assert.doesNotThrow(function () { main(['--check-config', '--config', cfgWith(v)]); }, 'accepted: ' + v);
});

console.log('medium first pass: OK');
