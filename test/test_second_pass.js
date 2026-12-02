/* The second pass over the 2026-12-01 stress test's medium findings, each pinned so it cannot come back.
 *
 *   #9a A page that is text with no message in it (an error sentence) passed unseen whenever another page parsed: the read counted as complete.
 *   #9c A calendar response that said more pages remain counted as the whole diary.
 *   #11a An edited reply keeps its timestamp, so it was never read again, even a paste the digest held back and asked to be resent shorter.
 *   #11b "k 3" could never become "3": the first mark on an item won, and the later rejection did nothing, silently.
 */
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var L = require('../src/ledger.js');
var { parseEvents } = require('../src/calendar.js');
var { main } = require('../slack-run.js');

var NL = '\n', ME = 'alex@example.com';
var tmp = function () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ol-second-')); };
var ts = function (mo, d, h, mi) { return (Date.UTC(2026, mo - 1, d, h, mi || 0) / 1000).toFixed(6); };
var banner = function (t, body) { return '=== Message from Lena Borg <lena@vf.example> (U0EXAMPLE002) at ' + t + ' UTC ===' + NL + 'Message TS: ' + t + NL + body; };
var fenced = function (t, d) { return banner(t, '```' + NL + d + NL + '```'); };

/* ------------------------------ #9a a page that is not a page of messages ------------------------------ */
var END = 'There are no more messages available.', HEAD = 'Channel: #ops (C0EXAMPLE1)' + NL + NL;
var good = HEAD + banner(ts(10, 2, 9), 'Please send the deck Friday.');
var readOf = function (pages, extraCfg, extraIn) {
  var d = tmp(), cfg = path.join(d, 'c.json'), inp = path.join(d, 'i.json');
  fs.writeFileSync(cfg, JSON.stringify(Object.assign({ you: ME, selfDm: 'U0EXAMPLE001', tzOffset: 0, spotCheck: 0, ledger: path.join(d, 'l.json'), lookbackDays: 21, channels: { include: ['#ops'] } }, extraCfg || {})));
  fs.writeFileSync(inp, JSON.stringify(Object.assign({ today: '2026-10-05', conversations: [{ channel: '#ops', members: [], oldest: '1757000000', pages: pages }], dm: { channel: 'D0', text: '' } }, extraIn || {})));
  return main([inp, '--config', cfg, '--dry']);
};
var ERR = 'Error: rate limited. Please try again later.';
assert.ok(!/INCOMPLETE/.test(readOf([{ text: good, pagination_info: END }])), 'one good page is a complete read');
assert.ok(readOf([{ text: good, pagination_info: 'next_cursor: abc' }, { text: ERR, pagination_info: END }]).split(NL)
  .indexOf('INCOMPLETE — #ops: page 2 of 2 could not be parsed; completion cannot be verified from missing items.') > -1, 'an error page after a good one');
assert.ok(readOf([{ text: ERR, pagination_info: 'next_cursor: abc' }, { text: good, pagination_info: END }]).split(NL)
  .indexOf('INCOMPLETE — #ops: page 1 of 2 could not be parsed; completion cannot be verified from missing items.') > -1, 'and before one');
assert.ok(!/INCOMPLETE/.test(readOf([{ text: good, pagination_info: 'next_cursor: abc' }, { text: HEAD, pagination_info: END }])), 'an empty last page is not a bad one');

/* ------------------------------ #9c a calendar with more pages ------------------------------ */
var cal = function (extra) { return Object.assign({ kind: 'calendar#events', summary: 'x', timeZone: 'UTC', events: [] }, extra); };
assert.throws(function () { parseEvents(cal({ nextPageToken: 'tok' })); }, function (e) { return e.morePages === true; });
assert.deepStrictEqual(parseEvents(cal({ nextPageToken: '' })), [], 'an empty token is no token');
assert.deepStrictEqual(parseEvents(cal({})), []);
var cout = readOf([{ text: good, pagination_info: END }], { useCalendar: true }, { events: cal({ nextPageToken: 'tok' }) });
assert.ok(cout.split(NL).indexOf('CALENDAR NOT READ — the calendar response said more pages remain and only the first was handed over, so unprepped meetings and unbooked calls were not checked this run.') > -1, cout);
assert.ok(!/CALENDAR NOT READ/.test(readOf([{ text: good, pagination_info: END }], { useCalendar: true }, { events: cal({}) })));

/* ------------------------------ #11 corrections that change ------------------------------ */
var setup = function () {
  var dir = tmp(), cfg = path.join(dir, 'c.json'), ledger = path.join(dir, 'ledger.json'), n = 0;
  fs.writeFileSync(cfg, JSON.stringify({ you: ME, selfDm: 'U0EXAMPLE001', tzOffset: 0, spotCheck: 0, ledger: ledger, channels: { include: ['#ops'] } }));
  var chat = 'alpha bravo charlie delta echo foxtrot golf hotel'.split(' ').map(function (w, i) { return banner(ts(9, 28, 1 + i), 'Please send the ' + w + ' report Thursday Oct 8.'); }).join(NL);
  var run = function (today, extra) { var p = path.join(dir, 'i' + (n++) + '.json'); fs.writeFileSync(p, JSON.stringify(Object.assign({ today: today, conversations: [{ channel: '#ops', members: [], text: chat, complete: true }], dm: { channel: 'D0', text: '' } }, extra || {}))); return main([p, '--config', cfg]); };
  var digest = run('2026-09-30'), root = ts(9, 30, 22);
  return {
    ledger: ledger,
    reply: function (today, replies) {
      return run(today, { dm: { channel: 'D0', text: fenced(root, digest) }, dmThread: [{ root: root, text: fenced(root, digest) + NL + replies.map(function (r) { return banner(r[0], r[1]); }).join(NL) }] });
    },
    verdicts: function () { return JSON.parse(fs.readFileSync(ledger, 'utf8')).rows.map(function (r) { return L.cell(r[L.COL.verdict]) || '-'; }).join(''); }
  };
};
var R1 = ts(10, 1, 9), R2 = ts(10, 2, 9);
var EDITED = function (t) { return 'Read your edited reply "' + t + '" again. An edit adds to what the earlier version marked; it does not undo it.'; };

// #11a A held paste, edited down to what the digest asked for.
var a = setup();
assert.ok(/NOT APPLIED — "1 2 3 4 5 6" would reject 6 of 8/.test(a.reply('2026-10-01', [[R1, '1 2 3 4 5 6']])));
assert.strictEqual(a.verdicts(), '--------', 'the paste is held');
var a2 = a.reply('2026-10-02', [[R1, '1']]);
assert.strictEqual(a.verdicts(), 'x-------', 'the edit is read and applied');
assert.ok(a2.split(NL).indexOf('Took your last reply — 1 marked not real, dropped for good.') > -1, a2);
assert.ok(a2.split(NL).indexOf(EDITED('1')) > -1, a2);
// Read once: the same text the next day is the old reply and says nothing.
var a3 = a.reply('2026-10-03', [[R1, '1']]);
assert.ok(a3.indexOf('Read your edited reply') === -1 && a3.indexOf('Took your last reply') === -1, a3);
// An applied reply edited to another number adds that one; the first stays.
var b = setup();
b.reply('2026-10-01', [[R1, '2']]);
assert.strictEqual(b.verdicts(), '-x------');
assert.ok(b.reply('2026-10-02', [[R1, '3']]).split(NL).indexOf(EDITED('3')) > -1);
assert.strictEqual(b.verdicts(), '-xx-----');
// A reply read before replies were fingerprinted has nothing to compare with, and is left as it was.
var c = setup();
c.reply('2026-10-01', [[R1, '2']]);
var raw = JSON.parse(fs.readFileSync(c.ledger, 'utf8'));
raw.replyHashes = {};
fs.writeFileSync(c.ledger, JSON.stringify(raw));
assert.ok(c.reply('2026-10-02', [[R1, '3']]).indexOf('Read your edited reply') === -1);
assert.strictEqual(c.verdicts(), '-x------');

// #11b A rejection replaces an earlier "already known"; "known" does not bring a rejected item back.
var k = setup();
k.reply('2026-10-01', [[R1, 'k 3']]);
assert.strictEqual(k.verdicts(), '--k-----');
var k2 = k.reply('2026-10-02', [[R1, 'k 3'], [R2, '3']]);
assert.strictEqual(k.verdicts(), '--x-----', 'the later rejection wins');
assert.ok(k2.split(NL).indexOf('Took your last reply — 1 marked not real, dropped for good.') > -1, k2);
var x = setup();
x.reply('2026-10-01', [[R1, '3']]);
x.reply('2026-10-02', [[R1, '3'], [R2, 'k 3']]);
assert.strictEqual(x.verdicts(), '--x-----', 'k after a rejection changes nothing');
var rows = [['a', '', '', '', '', '', '', 'k'], ['b', '', '', '', '', '', '', 'x'], ['c', '', '', '', '', '', '', '']];
rows.forEach(function (r) { var v = r[7]; r[7] = ''; r[L.COL.verdict] = v; r[L.COL.key] = r[0]; });
assert.strictEqual(L.applyMarks(rows, ['a', 'b', 'c'], { wrong: [1, 2] }), 1, 'k becomes x; x stays x');
assert.strictEqual(L.applyMarks(rows, ['a', 'b', 'c'], { knew: [1, 3] }), 1, 'k never replaces x');
assert.deepStrictEqual(rows.map(function (r) { return r[L.COL.verdict]; }), ['x', 'x', 'k']);

console.log('second pass: OK');
