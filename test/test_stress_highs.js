/* The three high-severity findings of the 2026-12-01 stress test, each pinned so it cannot come back.
 *
 *   1. A calendar response that is not a calendar ({}, an empty file, {"message": "Rate limit exceeded"}, {"events": null}) read as an empty diary:
 *      no CALENDAR NOT READ, "0 meetings", and the read counted as complete, so meeting items could be cleared.
 *   2. The housekeeping-notice filter swallowed real messages: "I pinned a message with the schedule and I will send the agenda tomorrow" was dropped
 *      whole and not even counted, because "pinned a message" accepted anything after it.
 *   3. The banner pattern backtracked without limit: a line beginning "=== Message from a (U0A) at " followed by 3,000 spaces took 20 seconds.
 */
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var slack = require('../src/slack.js');
var sj = require('../src/slack-json.js');
var { parseEvents } = require('../src/calendar.js');
var { main } = require('../slack-run.js');

var NL = '\n', ME = 'alex@example.com';

/* ------------------------------ 1. not a calendar ------------------------------ */
[{}, '{}', '', '   ', [], '[]', 0, 123, '"hello"', { message: 'Rate limit exceeded' }, { result: 'Error: too big' }, { events: null },
 { isError: true, content: [{ type: 'text', text: 'failed' }] }].forEach(function (bad) {
  assert.throws(function () { parseEvents(bad); }, Error, 'not a calendar: ' + JSON.stringify(bad));
});
// What a calendar is: an events list, or the calendar's own fields on an empty window.
assert.strictEqual(parseEvents({ events: [] }).length, 0);
assert.strictEqual(parseEvents({ kind: 'calendar#events', summary: 'you@example.com', updated: '2026-12-01T00:00:00Z', timeZone: 'America/New_York' }).length, 0);
assert.strictEqual(parseEvents(undefined).length, 0, 'nothing handed over is not an error here');

// Through the runner: such a response is CALENDAR NOT READ, the read is incomplete, and nothing is called a quiet diary.
var d = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-highs-')), n = 0;
var digest = function (events) {
  var cfg = path.join(d, 'cfg' + n + '.json'), input = path.join(d, 'in' + n + '.json');
  fs.writeFileSync(cfg, JSON.stringify({ you: ME, selfUid: 'U0EXAMPLE001', tzOffset: 0, spotCheck: 0, ledger: 'ledger' + n + '.json' }));
  var run = { today: '2026-10-05', conversations: [{ channel: '#ops', members: [], complete: true, messages: [] }], dm: { messages: [] }, dmLookup: 'searched_none' };
  if (events !== undefined) run.events = events;
  fs.writeFileSync(input, JSON.stringify(run));
  n++;
  return main([input, '--config', cfg, '--dry']);
};
[{}, { message: 'Rate limit exceeded' }, { events: null }, ''].forEach(function (bad) {
  var out = digest(bad);
  assert.ok(/CALENDAR NOT READ — the calendar response could not be parsed/.test(out), 'says so for ' + JSON.stringify(bad) + NL + out);
  assert.ok(/read incomplete/.test(out), 'and the read is not complete for ' + JSON.stringify(bad));
});
assert.ok(!/CALENDAR NOT READ/.test(digest({ accessRole: 'owner', timeZone: 'UTC' })), 'a real empty window is a quiet diary');

/* ------------------------------ 2. notices ------------------------------ */
var banner = function (body) { return '=== Message from Pat Lee <pat@example.com> (U0EXAMPLE002) at now ===' + NL + 'Message TS: 1790870400.000001' + NL + body; };
var text = function (body) { return slack.parseChannel(banner(body), { channel: '#c', self: ME }); };
[ 'I pinned a message with the schedule and I will send the agenda tomorrow',
  'I set the channel topic to Q4 launch, will update the doc by Friday',
  'We added an integration for Jira and I will migrate the board Monday',
  'pinned a message? I will send the deck Friday',
  'added an integration, and will send the keys Thursday'
].forEach(function (s) {
  var got = text(s);
  assert.deepStrictEqual(got.map(function (m) { return m.body; }), [s], 'kept: ' + s);
  assert.strictEqual(got.dropped.length, 0, 'and not counted as dropped: ' + s);
  assert.deepStrictEqual(sj.parseMessages([{ ts: '1790870400.000001', user: 'U0EXAMPLE002', text: s }], { channel: '#c' }).map(function (m) { return m.body; }), [s], 'the structured path keeps it too: ' + s);
});
// What Slack itself writes is still a notice.
[ 'You pinned a message.', 'pinned a message to this channel.', 'Pat pinned a message', 'set the channel topic: Q4 launch, I will send the deck Friday',
  'set the channel purpose', 'added an integration to this channel: Zapier', '<@U0EXAMPLE003|Sana> has joined the channel'
].forEach(function (s) { assert.deepStrictEqual(text(s).map(function (m) { return m.body; }), [], 'still a notice: ' + s); });

/* ------------------------------ 3. the banner pattern ------------------------------ */
var timed = function (line) { var t = Date.now(); slack.parseChannel(line + NL + 'Message TS: 1790870400.000001' + NL + 'hi', { channel: '#c' }); return Date.now() - t; };
[ '=== Message from a (U0A) at ' + ' '.repeat(20000) + 'x',
  '=== Message from a (U0A) at ' + ' '.repeat(20000) + 'x ===',
  '=== Message from ' + ' '.repeat(20000) + 'x',
  '=== Message from ' + 'a (U0A) '.repeat(3000) + 'x',
  '=== Message from a (U0A) at ' + 'x '.repeat(20000)
].forEach(function (line, i) {
  var ms = timed(line);
  assert.ok(ms < 1500, 'adversarial banner line ' + i + ' (' + line.length + ' chars) parsed in ' + ms + ' ms');
});
// A real banner, trailing spaces included, still parses with every field.
var real = slack.parseChannel('=== Message from Alex Rivera <alex@example.com> (U0EXAMPLE001) at 2026-09-01 11:06:12 EDT ===   ' + NL + 'Message TS: 1788275172.381139' + NL + "I'll send the deck Friday.", { channel: '#c', self: ME });
assert.strictEqual(real.length, 1);
assert.strictEqual(real[0].from, 'alex@example.com');
assert.strictEqual(real[0].fromName, 'Alex Rivera');
assert.strictEqual(real[0].body, "I'll send the deck Friday.");
// A banner without an address, and one from a bot id, as the connector sends them.
assert.strictEqual(slack.parseChannel('=== Message from Reminder (B0EXAMPLE09) at 2026-09-01 11:06:12 EDT ===' + NL + 'Message TS: 1788275172.381139' + NL + 'Standup in 5', { channel: '#c' }).length, 1);

console.log('stress highs: OK');
