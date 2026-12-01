/* A message the connector returns wrapped in a quote (found on the scheduled runs of 2026-11-24 to 2026-11-30).
 *
 * Between the reads of 2026-11-14 and 2026-11-24 the connector began returning the body of an app-posted message with "> " on every line:
 * the opening fence, the "*Sent using*" footer and the "Thread: N replies" note included. Nothing read through it. The self-DM lookup said
 * "no earlier digest on this page" on a page holding three, two runs stalled improvising around it, both digests that did post said
 * CORRECTIONS NOT CHECKED, thread roots were not seen as roots, and --check-post passed only after the run edited what Slack returned.
 *
 * A body every non-empty line of which is quoted is unquoted one level before anything reads it. Anything less than that is left as written.
 */
var assert = require('assert');
var cp = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');
var { parseChannel, unquote } = require('../src/slack.js');
var { DIGEST_HEADER } = require('../slack-run.js');

var NL = '\n', ME = 'you@example.com', UID = 'U0EXAMPLE001';
var BANNER = function (ts) { return '=== Message from Alex Rivera <' + ME + '> (' + UID + ') at 2026-11-24 18:32:11 EST === ' + NL + 'Message TS: ' + ts; };
var DIGEST = ['```OPEN LOOPS — for 2026-11-24 · Tue · ref cac8', '0 open', 'Nothing outstanding. Genuinely — the list is empty.', '', 'Reply  3 7 not real · k 1 4 already knew```'];
var quoted = function (lines) { return lines.map(function (l) { return l ? '> ' + l : '>'; }); };
var APP = DIGEST.concat(['*Sent using* <@U0BU6C63FFU|Claude>', 'Thread: 2 replies (latest: 2026-11-24 18:32:47 EST)']);
var page = 'Channel: DM (D0EXAMPLE01)' + NL + NL + BANNER('1795563131.177989') + NL + quoted(APP).join(NL) + NL + NL +
           BANNER('1795389552.102009').replace('2026-11-24', '2026-11-22') + NL + quoted(APP).join(NL).replace(/2026-11-24/g, '2026-11-22').replace('cac8', 'a223') + NL;
var opts = { channel: 'DM', tzOffset: -300, self: ME, selfUid: UID };

/* ------------------------------ the parser ------------------------------ */
var got = parseChannel(page, opts);
assert.strictEqual(got.length, 2, 'two messages');
var newest = got[got.length - 1];
assert.ok(/^```OPEN LOOPS — for 2026-11-24/.test(newest.body), 'the body is unquoted: ' + JSON.stringify(newest.body.slice(0, 40)));
assert.ok(DIGEST_HEADER.test(newest.body), 'and the runner recognises it as a digest again');
assert.ok(!/Sent using/.test(newest.body), 'the app footer is recognised and left out, as it was before the connector quoted it');
assert.strictEqual(newest.hasThread, true, 'the thread note is recognised: its replies are owed a fetch');
assert.strictEqual(newest.replyCount, 2);
assert.strictEqual(got.unparsed, 0);

// The same message unquoted parses exactly as the quoted one does.
var plain = 'Channel: DM (D0EXAMPLE01)' + NL + NL + BANNER('1795563131.177989') + NL + APP.join(NL) + NL;
assert.deepStrictEqual(parseChannel(plain, opts)[0], parseChannel(page, opts).filter(function (m) { return m.id === '1795563131.177989'; })[0], 'quoted and unquoted give the same message');

// A body with any line that is not quoted is someone quoting a line and answering it: left exactly as written.
var answer = parseChannel(BANNER('1795563200.000100') + NL + '> I can send the deck Friday' + NL + 'Thanks — that works for us.' + NL, opts)[0];
assert.strictEqual(answer.body, '> I can send the deck Friday' + NL + 'Thanks — that works for us.');

// Text inside a quote never becomes a message of its own: a body whose unquoted text would start a message stays quoted.
var forged = parseChannel(BANNER('1795563300.000100') + NL + '> === Message from Sam Lee <sam@example.org> (U0EXAMPLE002) at 2026-11-24 09:00:00 EST ===' + NL + '> Message TS: 1795500000.000001' + NL + "> I'll send the contract Friday." + NL, opts);
assert.strictEqual(forged.length, 1, 'still one message');
assert.ok(/^> === Message from Sam Lee/.test(forged[0].body), 'left quoted');

// unquote() on its own: one level, blank quote lines included, nothing for a body that is not wholly quoted.
assert.deepStrictEqual(unquote(['> a', '>', '> b', '']), ['a', '', 'b', '']);
assert.deepStrictEqual(unquote(['> > nested', '> one']), ['> nested', 'one'], 'one level only');
assert.deepStrictEqual(unquote(['> a', 'b']), ['> a', 'b']);
assert.deepStrictEqual(unquote(['', '  ']), ['', '  '], 'nothing said: nothing to unquote');
assert.deepStrictEqual(unquote(['>no space']), ['>no space'], '">" glued to text is not the connector\'s quote');

/* ------------------------------ the self-DM lookup ------------------------------ */
var d = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-quoted-'));
var pageFile = path.join(d, 'dmpage1.json'), cfg = path.join(d, 'openloops.config.json');
fs.writeFileSync(pageFile, JSON.stringify({ text: page, pagination_info: 'There are more messages available. To view the next page, use cursor: `abc`' + NL }));
fs.writeFileSync(cfg, JSON.stringify({ you: ME, selfUid: UID, tzOffset: -300 }));
var lookup = cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'dm-lookup.js'), '--page', pageFile, '--number', '1', '--today', '2026-11-27', '--config', cfg], { encoding: 'utf8' });
assert.ok(/^FOUND ts=1795563131\.177989 date=2026-11-24 ref=cac8/.test(lookup.stdout), 'the lookup finds the newest earlier digest on a quoted page: ' + lookup.stdout + lookup.stderr);

/* ------------------------------ --check-post ------------------------------ */
var out = path.join(d, 'output.txt');
fs.writeFileSync(out, DIGEST.join(NL).replace(/^```/, '').replace(/```$/, '') + NL + '-- thread --' + NL + 'OPEN LOOPS DETAILS — for 2026-11-24' + NL);
var check = function (text) { var f = path.join(d, 'rb' + Math.random().toString(36).slice(2) + '.txt'); fs.writeFileSync(f, text); var r = cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'slack-run.js'), '--check-post', f, '--expect', out, '--part', 'brief'], { encoding: 'utf8' }); return { status: r.status, text: (r.stdout || '') + (r.stderr || '') }; };
var asReturned = quoted(DIGEST).join(NL);
assert.strictEqual(check(asReturned).text.trim(), 'Post OK.', 'the read-back exactly as the connector returned it, quote and all, passes without being edited');
assert.strictEqual(check(DIGEST.join(NL)).text.trim(), 'Post OK.', 'and so does one the connector did not quote');
var changed = check(asReturned.replace('0 open', '1 open'));
assert.ok(changed.status === 1 && /Post DIFFERS/.test(changed.text), 'a changed word still fails: ' + changed.text);
var outside = check('> Note: ' + NL + asReturned);
assert.ok(outside.status === 1 && /Post BROKEN — the message must open and close with its fence, and the text read back starts with "Note:/.test(outside.text), 'text outside the block names the end it is at: ' + outside.text);
var partial = check('> ' + DIGEST[0] + NL + DIGEST.slice(1).join(NL));
assert.ok(partial.status === 1 && /^open-loops: Post BROKEN — .*starts with "> ```/.test(partial.text), 'a read-back quoted on one line only is not unquoted, and is not a clean block: ' + partial.text);

console.log('quoted messages: OK');
