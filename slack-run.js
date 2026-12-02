#!/usr/bin/env node
/* Open Loops over Slack.
 *
 *   node slack-run.js input.json [--ledger ledger.json] [--today YYYY-MM-DD]
 *
 * Reads a dump of Slack conversations, runs the detector over them, folds the result
 * into the ledger, and prints the digest. It does not talk to Slack itself — fetching
 * and posting are the caller's job, which is what keeps the judgement in here
 * deterministic. A model retrieves and delivers; this decides.
 *
 * input.json:
 *   {
 *     "self": "you@example.com",
 *     "today": "2026-09-01",                       // optional, defaults to the clock
 *     "conversations": [
 *       { "channel": "#deals", "members": [], "text": "<connector output>" }
 *       // members only for a DM: one other member means every item is theirs
 *     ],
 *     "dm": { "channel": "D0123", "text": "<connector output for your self-DM>" }
 *   }
 *
 * The self-DM is where the digest gets posted and where corrections come back. Both
 * directions of that conversation are you, so a digest is told from a reply by the
 * only thing that reliably distinguishes them: digests start with a known header.
 */
var fs = require('fs');
var crypto = require('crypto');
var loops = require('./src/loops.js');
var L = require('./src/ledger.js');

// The renderer and the ledger read these as free variables, the same way they do
// inside Apps Script where every file shares one global scope.
global.OWNER = loops.OWNER;
global.LABEL = loops.LABEL;
global.loopKey = loops.loopKey;

var digest = require('./src/digest.js');
var { readConversation } = require('./src/slack-json.js');
var { unquote } = require('./src/slack.js');
var { coverage, emptyResponse, withoutHeader } = require('./src/slack-coverage.js');
var { fileStore } = require('./src/store.js');
var lock = require('./src/lock.js');
var restoreLib = require('./src/restore.js');
var identity = require('./src/identity.js');
var { parseEvents } = require('./src/calendar.js');
var { settings, loadConfig, scopeProblems, configError, ledgerFor } = require('./src/config.js');
var outbox = require('./src/outbox.js');
var alerts = require('./src/alerts.js');
var status = require('./src/status.js');
var diag = require('./src/diagnostics.js');
var path = require('path');

var DIGEST_HEADER = /^\s*(?:```)?\s*OPEN LOOPS — for (\d{4}-\d{2}-\d{2})(?:[^\n]*· ref ([0-9a-f]{4})\b)?/;
/* What a run posts under its own digest, besides the digest: the details (whose
 * instructions contain "3 7") and any run notes. Both post as the reader, so only the
 * header tells them from a reply — and a notes line like "3 items aged out" leads with
 * a number, which is a rejection (2026-09-23). A midday alert is the same kind of message.
 * Exact headers only: a reply that merely
 * starts "OPEN LOOPS …" is the reader's, and is read like any other. */
var GENERATED_HEADER = /^\s*(?:```)?\s*OPEN LOOPS (?:DETAILS|NOTES|ALERT|NOT RUN|DELIVERY UNKNOWN) — /;
/* A digest's own lines, wherever they turn up. A digest posted without its header (2026-09-28)
 * is not recognised as one, and its numbered lines — " 1  11d late …" — read as a reply
 * rejecting those items. Recognised by what it says rather than by what it opens with. */
var DIGEST_BODY = /^TODAY — highest priority\s*$|^Reply {2}3 7 not real|^Every open item with the sentence it came from, who said it/m;

/* The calendar response, from the file the connector saved it to (input.eventsFile).
 *
 * A path written into an input by a model is an input like any other, so it is held to what it is for: a connector result, which is saved in a
 * folder named tool-results, or a file beside the config. Nothing else is read, however it is named. The text is returned as it is on disk;
 * parseEvents reads it exactly as it would the same response given inline, and anything that is not a calendar response is "could not be parsed".
 * Every refusal is a phrase that finishes the sentence "CALENDAR NOT READ — …, so unprepped meetings and unbooked calls were not checked". */
var MAX_EVENTS_FILE = 5 * 1024 * 1024;
function readEventsFile(file, inline, workDir) {
  if (inline != null) throw new Error('the input gave both events and eventsFile');
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('eventsFile is not an absolute path');
  var real, work;
  try { real = fs.realpathSync(file); } catch (e) { throw new Error('the calendar file does not exist'); }
  try { work = fs.realpathSync(workDir); } catch (e) { work = path.resolve(workDir); }
  var rel = path.relative(work, real);
  var inWork = !!rel && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
  if (real.split(path.sep).indexOf('tool-results') < 0 && !inWork) {
    throw new Error('the calendar file is not in a tool-results folder or beside the config, so it is not a saved connector result');
  }
  var st = fs.statSync(real);
  if (!st.isFile()) throw new Error('the calendar file is not a file');
  if (st.size > MAX_EVENTS_FILE) throw new Error('the calendar file is larger than ' + (MAX_EVENTS_FILE / 1048576) + ' MB');
  return fs.readFileSync(real, 'utf8').replace(/^﻿/, '');
}

/* Names match exactly, or by prefix with a trailing star: "deals-*". Deliberately not
 * a general pattern language — a scope rule nobody can read at a glance is a scope
 * rule nobody checks. */
function nameMatches(name, pattern) {
  var n = String(name || '').toLowerCase().replace(/^#/, '');
  var p = String(pattern || '').toLowerCase().replace(/^#/, '');
  return p.slice(-1) === '*' ? n.indexOf(p.slice(0, -1)) === 0 : n === p;
}

/* What may be read at all.
 *
 * The runner is handed conversations that were already fetched, so this cannot stop
 * anything reaching it — the caller has to apply the same rules when choosing what to
 * read. It is the second of two checks, for the same reason the Gmail path checks
 * labels twice: the cost of getting it wrong is somebody's private conversation
 * turning up in a list, and one check is not enough for that.
 *
 * `include` is default-deny. `exclude` is default-allow. Neither is a substitute for
 * fetching less in the first place.
 *
 * This read `scope.only` for months while config.js, the example file and SLACK.md all
 * named the setting `include` — so an allowlist somebody wrote to narrow what gets read
 * silently narrowed nothing, and every channel handed to the runner was read. The
 * failure direction is the bad one for a scope rule: it reads more than asked, quietly,
 * and looks like it worked. `only` stays accepted so anyone who found it in the source
 * is not broken by the correction. */
function inScope(name, scope) {
  scope = scope || {};
  // `include || only` never reached `only` through a config: the defaults merge in include: [], which is truthy.
  var exclude = scope.exclude || [], include = scope.include && scope.include.length ? scope.include : scope.only || [];
  if (exclude.some(function (p) { return nameMatches(name, p); })) return false;
  if (include.length) return include.some(function (p) { return nameMatches(name, p); });
  return true;
}

/* Corrections, read out of the self-DM.
 *
 * Walks oldest to newest. A digest sets the numbering that anything after it refers
 * to, so an old reply resolves against the list it was actually answering rather than
 * whatever is on screen now. Each reply is acted on once — it stays in the DM
 * forever, and re-applying it against a later, shorter list marks different items. */
function marksFromDm(messages, store, rows, restore) {
  var seen = store.seenReplies(), known = {}, marked = 0, wrong = 0, knew = 0, cur = null;
  var misses = [], checked = 0, ignored = [], unread = [], badRange = [], rangesWrong = [], rangesKnew = [], rejected = [], spot = [], foreign = [], dates = [], byRoot = {}, mass = [], applied = [], orphans = [];
  var since = store.refsSince ? store.refsSince() : null;
  /* Which digests' spot checks are already answered, and the letters those answers named: the ledger's record, copied, and added to as replies are read. A sample is counted
   * once, when it is first answered; a later reply under the same digest adds only the letters it names that were not named before. */
  var answeredSamples = JSON.parse(JSON.stringify((store.audit && store.audit().answered) || {})), badMissReplies = [];
  /* A restored item is fenced: a reply typed before the request cannot reject it again, however it comes to be read again (a same-day re-run, a
   * reply the ledger no longer remembers). `hashes` tells an edited reply from one already processed. */
  var fences = (restore && restore.fences) || {}, hashes = (restore && restore.hashes) || {}, rejectedAt = {}, fencedKeys = {}, fencedReplies = [], edited = [];
  seen.forEach(function (id) { known[id] = 1; });

  messages.forEach(function (m) {
    // Its own details, posted under the digest — not a reply, whatever "3 7" it contains.
    if (GENERATED_HEADER.test(m.body)) return;
    var head = m.body.match(DIGEST_HEADER);
    if (head) {                                    // this is a digest, not a reply to one
      dates.push(head[1]);
      cur = digestMemo(head[1], head[2] || null, store, since);
      byRoot[m.id] = cur;                          // a digest is the root of its own thread
      return;
    }
    if (DIGEST_BODY.test(m.body)) return;          // a digest that lost its header, not a reply

    /* A reply typed in a digest's thread answers THAT digest, whenever it was typed. Reading
     * the newest header before it instead sent a late "1" under yesterday's digest to
     * today's item 1 (found in review, 2026-09-28). Only a reply with no thread of its own
     * is placed by time. One whose parent digest was not read cannot be resolved at all. */
    var inThread = /^\d+\.\d+$/.test(String(m.threadId || ''));
    var memo = inThread ? byRoot[m.threadId] : cur;
    /* A thread reply whose digest was not read is not placed by time against some other digest: it is counted, applies nothing,
     * and is reported. */
    if (!memo) { if (inThread && !known[m.id]) orphans.push(m.id); return; }
    /* A reply already read is read again only if its text has changed since. An edit keeps the reply's timestamp, so it used to be skipped as
     * known: a paste the digest held back and asked to be sent with fewer numbers, edited down, was never read and the warning went away
     * (stress test 2026-12-01). A reply read before replies were fingerprinted has nothing to compare with and stays as it was. */
    var wasRead = !!known[m.id];
    if (wasRead && (hashes[m.id] === undefined || hashes[m.id] === restoreLib.hashOf(m.body))) return;
    var forDate = memo.date, keys = memo.keys, asked = memo.asked;

    /* Under a digest this ledger did not produce. Its numbers belong to somebody else's
     * list — on 2026-09-22 a "k 4" meant for another setup's #4 marked this one's #4 —
     * so nothing is applied, and the reader is told once. */
    if (memo.foreign) {
      known[m.id] = 1;
      seen.push(m.id);
      foreign.push({ text: m.body.trim().split('\n')[0], date: forDate, ref: memo.ref });
      return;
    }
    if (!keys.length && !asked.length) return;    // no memo for that digest

    if (!wasRead) { known[m.id] = 1; seen.push(m.id); }

    var marks = L.parseMarks(m.body, keys.length, asked.length);
    var typedAt = parseFloat(m.id) * 1000, hash = restoreLib.hashOf(m.body), before = hashes[m.id];
    if (wasRead) edited.push(m.body.trim().split('\n')[0]);
    // Every reply read is fingerprinted, a held one too: that is what lets an edit to it be seen.
    var remember = function () { hashes[m.id] = hash; };
    var held = function (x) { mass.push(x); remember(); };
    /* One reply rejecting most of the list is almost certainly something pasted into the DM,
     * not a correction: a real one is a handful of numbers, and a wrong rejection hides the
     * item from every later digest. Nothing is applied, and the reader is told once. */
    if (marks.wrong.length >= 4 && marks.wrong.length * 2 > keys.length) {
      held({ text: m.body.trim().split('\n')[0], count: marks.wrong.length, of: keys.length, date: forDate });
      return;
    }
    /* Neither kind alone reaches the line, but together they do: 3 rejections and 3 "already known" over a list of 6 is one paste. */
    var both = marks.wrong.length + marks.knew.length;
    if (both >= 4 && both * 2 > keys.length && !(marks.knew.length >= 4 && marks.knew.length * 2 > keys.length)) {
      held({ kind: 'marks', text: m.body.trim().split('\n')[0], count: both, of: keys.length, wrong: marks.wrong.length, knew: marks.knew.length, date: forDate });
      return;
    }
    // The same guard for "already known": a pasted k-range over most of the list is not a correction either.
    if (marks.knew.length >= 4 && marks.knew.length * 2 > keys.length) {
      held({ kind: 'known', text: m.body.trim().split('\n')[0], count: marks.knew.length, of: keys.length, date: forDate });
      return;
    }
    var fencedOut = function (i) { var k = keys[i - 1]; return !!(k && fences[k] && typedAt < fences[k]); };
    var touched = [].concat(marks.wrong, marks.knew).filter(fencedOut);
    if (touched.length) {
      touched.forEach(function (i) { fencedKeys[keys[i - 1]] = 1; });
      // Unchanged since it was read, it is simply the old reply and says nothing. Edited, or not known to be unchanged, it is reported.
      if (before !== hash) fencedReplies.push({ text: m.body.trim().split('\n')[0], edited: before !== undefined });
      marks = Object.assign({}, marks, { wrong: marks.wrong.filter(function (i) { return !fencedOut(i); }), knew: marks.knew.filter(function (i) { return !fencedOut(i); }) });
    }
    // A reply that was reported (edited, or not known to be unchanged) keeps its old hash, so a same-day re-run reports it again instead of losing the warning.
    if (!(touched.length && before !== hash)) remember();
    /* The guard counts per digest, not only per reply: one paste can arrive as several messages. What this digest's items already carry as rejected in
     * the ledger (an earlier run's, or an earlier reply in this one, which has been applied to the rows by now), plus what this reply would add,
     * must not pass the same line. */
    var isRejected = {};
    rows.forEach(function (r) { if (L.cell(r[L.COL.verdict]) === 'x') isRejected[L.cell(r[L.COL.key])] = 1; });
    var newKeys = {}, already = 0;
    marks.wrong.forEach(function (i) { var k = keys[i - 1]; if (k && !isRejected[k]) newKeys[k] = 1; });
    keys.forEach(function (k) { if (isRejected[k]) already++; });
    var together = already + Object.keys(newKeys).length;
    if (Object.keys(newKeys).length && together >= 4 && together * 2 > keys.length) {
      held({ kind: 'together', text: m.body.trim().split('\n')[0], count: together, of: keys.length, date: forDate });
      return;
    }
    marks.wrong.forEach(function (i) { var k = keys[i - 1]; if (k && !(typedAt <= rejectedAt[k])) rejectedAt[k] = typedAt; });
    [].concat(marks.wrong || [], marks.knew || []).forEach(function (i) {
      var key = keys[i - 1];
      if (key) applied.push(key);
      if (key && !rows.some(function (r) { return L.cell(r[L.COL.key]) === key; })) {
        rows.push(L.placeholderRow(key, forDate));
      }
    });
    marks.wrong.forEach(function (i) {
      if (keys[i - 1]) rejected.push({ key: keys[i - 1], on: forDate, listed: keys.length });
    });
    var w = L.applyMarks(rows, keys, { wrong: marks.wrong });
    var k = L.applyMarks(rows, keys, { knew: marks.knew });
    wrong += w; knew += k; marked += w + k;
    /* A reply that named an item but did not lead with the number is a note, not a
     * correction. Saying so is what makes it safe to be strict — the reader finds out
     * the same evening instead of retyping it all week. */
    ignored = ignored.concat(marks.ignored || []);
    /* Lines that looked like a correction but could not be read as one ("all", "1/3", a range that runs past the list): reported, never applied. */
    unread = unread.concat(marks.unread || []); badRange = badRange.concat(marks.badRange || []); badMissReplies = badMissReplies.concat(marks.badMiss || []);
    rangesWrong = rangesWrong.concat(marks.ranges.wrong); rangesKnew = rangesKnew.concat(marks.ranges.knew);

    /* A reply that names no misses still counts everything asked as checked-and-clean,
     * because without the clean ones the denominator only grows when something was
     * wrong and the rate is garbage. But it has to BE an answer — a `miss` line, which
     * bare means "none of these".
     *
     * Any reply used to count. So rejecting an item, or typing a note to yourself in
     * your own DM, recorded that the whole sample had been reviewed and nothing
     * missed — and with no misses the estimate is found/(found+0), a flat 100%. Two
     * weeks of replying to anything reported perfect recall on a spot check nobody had
     * ever answered, and made the honest "unmeasured" state unreachable after the first
     * reply. Recall is the one thing here no other number can see, so inventing it is
     * worse than leaving it blank.
     *
     * Once per digest, not once per reply. The sample belongs to the digest, and two
     * messages under one digest are two replies to the same question — counting it
     * twice inflates the denominator and flatters the rate. */
    if (asked.length && marks.answered) {
      var prior = answeredSamples[memo.id], entry = null;
      if (!prior) {
        prior = answeredSamples[memo.id] = { sampled: asked.length, letters: [] };
        checked += asked.length;
        entry = { ref: memo.id, on: forDate, sampled: asked.length, missed: 0 };
        spot.push(entry);
      } else {
        entry = spot.filter(function (x) { return x.ref === memo.id; })[0] || null;
      }
      marks.missed.forEach(function (letter) {
        var at = letter.charCodeAt(0) - 97;
        if (!asked[at] || prior.letters.indexOf(letter) > -1) return;    // not in the sample, or already named by an earlier answer
        prior.letters.push(letter);
        misses.push({ id: asked[at], on: forDate });
        if (entry) entry.missed++;
      });
    }
  });

  return { answered: answeredSamples, unreadMiss: badMissReplies, marked: marked, wrong: wrong, knew: knew, seen: seen, misses: misses, checked: checked,
           fencedReplies: fencedReplies, fencedKeys: fencedKeys, rejectedAt: rejectedAt, edited: edited,
           ignored: ignored, unread: unread, badRange: badRange, rangesWrong: rangesWrong, rangesKnew: rangesKnew, foreign: foreign, dates: dates, mass: mass, rejected: rejected, spot: spot, applied: applied, orphaned: orphans };
}

/* Which numbered list a digest header refers to.
 *
 * By its reference when it has one. Without one it is either from before references
 * existed — resolved by date, as it always was — or, dated after this ledger started
 * printing them, from something else writing into the DM. */
function digestMemo(date, ref, store, since) {
  if (ref) {
    var memo = store.recallRef ? store.recallRef(ref) : null;
    return memo ? { id: ref, ref: ref, date: date, keys: memo.keys || [], asked: memo.asked || [] }
                : { id: ref, ref: ref, date: date, foreign: true };
  }
  if (since && date >= since) return { id: date, ref: null, date: date, foreign: true };
  return { id: date, ref: null, date: date, keys: store.recallDigest(date),
           asked: store.audit().asked[date] || [] };
}

// Short: it only has to tell apart the few digests one DM read can contain.
function digestRef(date, keys, asked) {
  return crypto.createHash('sha1').update([date].concat(keys, ['--'], asked).join('\n'))
    .digest('hex').slice(0, 4);
}

/* How it has been doing, out of the ledger alone — no fetching, no input file.
 *
 * Three numbers because they answer different questions. Precision says whether the
 * list can be trusted. Novelty says whether it is worth reading: someone with a good
 * memory could get a flawless digest every morning and gain nothing from it, and
 * precision alone would call that a success. Recall says how much it walked past,
 * which nothing else here can see. */
function report(ledgerPath) {
  var store = fileStore(ledgerPath);
  var rows = store.readLedger();
  var p = L.precision(rows);
  var audit = store.audit();
  var out = ['OPEN LOOPS — how it has been doing', '', 'Tracked ' + p.total + ' items.'];

  if (p.total) {
    var trust = Math.round((1 - p.wrong / p.total) * 100);
    var value = Math.round(p.news / p.total * 100);
    out.push('');
    out.push('  ' + p.wrong + ' wrong          → ' + trust + '% held up' +
      (trust < 80 ? '   under the bar. Fix it or stop.' : ''));
    out.push('  ' + p.knew + ' already known');
    out.push('  ' + p.news + ' genuinely new  → ' + value + '% told you something');
    out.push('');
    out.push(trust >= 80 && value >= 20 ? "Worth someone's morning."
      : trust < 80 ? 'Not trusted enough yet — the wrong-rate is what to fix first.'
      : 'Accurate, but mostly telling you things you knew. Look further back, or rank'
        + ' differently, before adding anything.');
  }

  /* audit.quiet is how big the silent pool was when the last digest ran. Without it
     the extrapolation collapses and the report reads far higher than the digest does
     off the same ledger. Old ledgers have no such field; fall back rather than crash,
     and the next digest run writes one. */
  /* Both from the last digest, never the cumulative row count. p.total grows every
     day the tool is used, so pairing it with a single run's silent pool made recall
     climb on its own — 68% at five rows, 99% at two hundred, same detector throughout.
     Old ledgers carry neither field; fall back rather than crash, and the next digest
     writes both. */
  var r = L.recall(audit.found || p.total, audit.quiet || audit.checked,
                   audit.checked, audit.missed.length);
  out.push('');
  out.push(audit.checked
    ? 'Recall: about ' + r.rate + '% — ' + audit.missed.length + ' misses found in ' +
      audit.checked + ' spot-checked messages.'
    : 'Recall: unmeasured. Nothing has been spot-checked yet, so nothing here says'
      + ' anything about what it walked past.');

  out.push('', 'By signal — real/total, and how many of those were news:');
  Object.keys(p.byType).sort().forEach(function (t) {
    var b = p.byType[t];
    out.push('  ' + (LABEL[t] || t) + ': ' + (b.total - b.wrong) + '/' + b.total +
      '  (' + (b.total - b.wrong - b.knew) + ' new)');
  });

  var learned = store.learnedMutes();
  if (learned.length) {
    /* Say where these came from. They are literal runs of words lifted out of the
     * reader's own messages — that is how mute learning works — and this report is the
     * one thing they are likely to paste to somebody else, because it is the only
     * output that is otherwise pure numbers. Somebody sending "how has it been doing"
     * to a colleague should not discover afterwards that a client name went with it. */
    out.push('', 'Muting on its own — these are phrases from your own messages:');
    out.push('  ' + learned.map(function (m) { return '"' + m.phrase + '"'; }).join(', '));
  }

  out.push('', 'Unmarked rows count as both correct and new, so this reads optimistically.');
  return out.join('\n');
}

/* Whether the configuration can be used at all, before anything is fetched. The runner only sees a scope rule after the
 * conversations it covers were already fetched, so a malformed one has to be caught here. */
function checkConfig(configPath) {
  try { settings(fs, configPath, {}); }
  catch (e) {
    var why = String(e.message).replace(/^Config is (?:incomplete|unusable):\s*/, '').split(String.fromCharCode(10)).map(function (x) { return x.trim(); }).filter(Boolean).join('; ');
    throw configError('Config is unusable: ' + why.replace(/[.]$/, '') + '. Fix the configuration before fetching or running a digest.');
  }
  return 'Config OK.';
}

/* Whether a ledger file can be used, without changing anything: before a copy is put in place of one that could not be read. A file that is not there is not a ledger
 * (the store reads a missing one as a first run, which would let an empty path pass). It is loaded as a digest would, salt guard included, and nothing is written. */
function checkLedger(file) {
  var fail = function (msg) { var e = new Error(msg); e.exitCode = 4; return e; };
  if (!file) throw fail('--check-ledger needs the path of the ledger file to check.');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw fail('Ledger at ' + file + ' does not exist.');
  fileStore(file).beginRun('1970-01-01');      // in memory only: loads it, and raises what a run would raise
  return 'Ledger OK.';
}

/* Whether a posted message, read back from Slack, is what was meant to be posted. Two checks on the text that actually came back:
 *   - it is one code block: the text opens and closes with a fence and holds no other, because a fence anywhere inside it ends the block early and the rest renders as
 *     plain text (the digest's own text can no longer do that, digest.fenceSafe, but a post made some other way, or edited, can);
 *   - with --expect <the runner output you saved> --part brief|details, its text is exactly that part of the runner output. The part is cut from the saved output at the line
 *     that is only digest.SPLIT; the fences and the newline after the opening one are not part of the text. Compared character for character, so a header lost, a line
 *     dropped, a reply typed in, or the zero-width spaces that protect a quoted fence gone, are all caught. Whitespace outside the text is not compared.
 * The file given must hold the message as the connector returned it, never the runner output the poster built the message from: a check of your own copy proves nothing. */
function checkPost(file, opts) {
  opts = opts || {};
  if (!file) throw new Error('--check-post needs the path of a file holding the message text read back from Slack.');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('--check-post: ' + file + ' does not exist.');
  if (!!opts.expect !== !!opts.part) throw new Error('--check-post: --expect <runner output file> and --part brief|details go together.');
  if (opts.part && opts.part !== 'brief' && opts.part !== 'details') throw new Error('--check-post: --part is brief or details, got "' + opts.part + '".');
  var t = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  /* The file holds the message exactly as the connector returned it. The connector may wrap the whole message in a quote ("> " on every line): that is
   * taken off here, by the parser's own rule (src/slack.js unquote), so the run never has to edit what Slack sent to make it pass. */
  t = unquote(t.split('\n')).join('\n').trim();
  var count = t.split('```').length - 1;
  if (count !== 2) {
    throw new Error('Post BROKEN — the message must be one code block: opening and closing fence and no other (found ' + count + '). Repost it from the runner output, unchanged, and say so in the notes.');
  }
  if (t.slice(0, 3) !== '```' || t.slice(-3) !== '```') {
    /* Two fences, in the wrong place: something sits outside the block in Slack, or the file was not cut from fence to fence. Say which end. */
    var end = t.slice(0, 3) !== '```' ? 'starts with ' + JSON.stringify(t.slice(0, 12)) : 'ends with ' + JSON.stringify(t.slice(-12));
    throw new Error('Post BROKEN — the message must open and close with its fence, and the text read back ' + end + '. If that text is in the message in Slack, repost it from the runner output, unchanged, and say so in the notes; if it is not, the read-back file holds more than the message: write it again from the connector response, from the opening fence to the closing one.');
  }
  if (opts.expect) {
    if (!fs.existsSync(opts.expect) || !fs.statSync(opts.expect).isFile()) throw new Error('--check-post: --expect ' + opts.expect + ' does not exist.');
    var out = fs.readFileSync(opts.expect, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    var marker = new RegExp('^' + digest.SPLIT + '$', 'm'), parts = out.split(marker);
    if (parts.length !== 2) throw new Error('--check-post: the runner output in ' + opts.expect + ' has ' + parts.length + ' part(s), not a brief and its details.');
    var expected = parts[opts.part === 'brief' ? 0 : 1].trim();
    var body = t.slice(3, -3).replace(/^\n/, '').trim();
    if (body !== expected) {
      var k = 0; while (k < body.length && k < expected.length && body[k] === expected[k]) k++;
      var show = function (x) { return JSON.stringify(x.slice(Math.max(0, k - 20), k + 30)); };
      throw new Error('Post DIFFERS — the ' + opts.part + ' read back is not the runner output\'s ' + opts.part + ' (first difference at character ' + (k + 1) + ': read back ' + show(body) + ', expected ' + show(expected) + '). Repost it from the runner output, unchanged, and say so in the notes.');
    }
  }
  return 'Post OK.';
}

/* The identity resolver is set for one run and cleared after it, even when the run throws: a later run in the same process must not inherit it. */
var releaseLedger = null;
function main(argv) {
  try { return mainInner(argv); } finally {
    loops.setIdentityResolver(null);
    if (releaseLedger) { releaseLedger(); releaseLedger = null; }
  }
}

function mainInner(argv) {
  var flag = function (name, fallback) {
    var i = argv.indexOf('--' + name);
    return i > -1 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  var configPath = flag('config', 'openloops.config.json');
  /* An absent DEFAULT config is fine: the defaults are a working setup. A path somebody typed is not —
   * a config that is not there read as "no exclusions and no mutes", so a typo listed the channels the
   * real file excluded. Only the explicit flag stops the run. */
  var explicit = argv.indexOf('--config');
  if (explicit > -1 && !(argv[explicit + 1] && fs.existsSync(argv[explicit + 1]))) {
    throw configError('--config ' + (argv[explicit + 1] || '(no path)') + ' does not exist. Fix the path, or leave --config ' +
      'off to use ./openloops.config.json: running without the file you meant would read channels it excludes.');
  }

  if (argv[0] === '--check-config') return checkConfig(configPath);
  if (argv[0] === '--check-ledger') return checkLedger(argv[1]);
  if (argv[0] === '--check-post') return checkPost(argv[1], { expect: flag('expect'), part: flag('part') });
  if (argv[0] === '--report') {
    var rc = settings(fs, configPath, { you: 'report@localhost' });
    return report(flag('ledger') ? ledgerFor(fs, flag('ledger'), configPath, true) : rc.ledger);
  }
  var inputPath = argv[0];
  if (!inputPath) {
    console.error('usage: node slack-run.js input.json [--config openloops.config.json]');
    console.error('       node slack-run.js --report [--config openloops.config.json]');
    process.exit(2);
  }

  /* Settings and the run are separate things. Who you are and what may be read is
   * stable and belongs in a file; the conversations fetched this morning are not.
   * `self` is still accepted on the run for the sake of anything that passed it
   * before there was anywhere else to put it. */
  var input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  var cfg = settings(fs, configPath, {
    you: input.self || input.you,
    supporting: input.principals || input.supporting,
    lookbackDays: input.lookbackDays,
    mute: input.mute, unmute: input.unmute,
    spotCheck: input.spotCheck, actionList: input.actionList,
    // Privacy settings are the config's. The run can only turn text storage off, never on.
    storeText: input.storeText === false ? false : undefined, keepLedgerDays: input.keepLedgerDays,
    tzOffset: input.tzOffset,
    /* Relationship tiers. This was read from the run's input alone, which nothing in the
     * shipped setup ever writes — so a tier set in the config was accepted, silently
     * ignored, and the whole feature was unreachable through normal use. Config now,
     * with the run still able to add or override entries for a one-off. */
    contacts: input.contacts
  });

  /* The config decides what may be read. The run's own scope can only narrow it — a run
   * input is assembled from what was fetched, and a channel restriction that fetched text
   * could lift is not a restriction. */
  if (input.scope != null) {
    var bad = scopeProblems(input.scope, 'the run input "scope"');
    if (bad.length) throw new Error('Run input is unusable: ' + bad.join('; '));
  }
  var allowed = function (name) { return inScope(name, cfg.channels) && inScope(name, input.scope); };
  var widenedStore = input.storeText === true && cfg.storeText === false;
  var self = cfg.you;
  var reportDir = path.dirname(path.resolve(configPath));
  // diagnostics off: anything still queued is discarded, never sent. A preview leaves the outbox as it found it.
  if (argv.indexOf('--dry') === -1) outbox.prune(reportDir, cfg);
  /* The date the digest is for is the reader's, not UTC's: at 21:30 in New York on Monday it is already Tuesday in UTC, and the digest was headed Tuesday, with "tomorrow" and
   * "Friday" counted from the wrong day while the messages' own dates used the reader's offset. The scheduled run passes the date; this is for the runs that do not. */
  var today = flag('today', input.today || new Date(Date.now() + (Number(cfg.tzOffset) || 0) * 60000).toISOString().slice(0, 10));
  if (!status.validDate(today)) throw new Error('--today must be a real date like 2026-09-30, got "' + today + '".');
  // --ledger is a path as typed, relative to where it was typed; the config's own is beside the config (ledgerFor).
  var ledgerFile = flag('ledger') ? ledgerFor(fs, flag('ledger'), configPath, true) : cfg.ledger;
  /* A real digest run holds the ledger from before it reads it until it returns (src/lock.js): a second run on it stops here, before reading
   * or writing anything. A preview writes nothing and a check never writes the ledger, so neither takes it. Released in main(). */
  if (argv.indexOf('--dry') === -1 && argv.indexOf('--check') === -1) releaseLedger = lock.acquire(path.resolve(ledgerFile));
  var store = fileStore(ledgerFile, { noSalt: argv.indexOf('--check') > -1 });
  store.beginRun(today);    // a second run today starts from before the first
  if (cfg.storeText === false) store.dropText();

  /* Every conversation becomes messages in the shape loops.js already takes. The
   * channel name stands in for a subject line, which Slack does not have. */
  /* A Slack timestamp is unique within a channel, not across the workspace, so two channels can hold different
   * messages with the same one, and two can have a thread with the same root. Every message is therefore
   * identified by its timestamp AND its channel, always — never only when a collision happens to be in this
   * run's input, which would change a message's identity whenever another channel was or was not fetched:
   *   id        <ts>@<channel>          the message; ts keeps the original Slack timestamp
   *   threadId  <root ts>@<channel>     a thread; a channel's own stream is already named by its channel
   * A thread read still replaces its own root because it shares that root's channel. A commitment's
   * ledger key names the channel too. Rows written before that store no channel, so they are matched by
   * reconcileLegacy only when they fit one commitment. */
  var tag = function (m, channel) {
    m.ts = m.id;
    m.id = m.ts + '@' + channel;
    if (!m.stream) m.threadId = m.threadId + '@' + channel;
  };
  var slot = function (channel, ts) { return channel + String.fromCharCode(0) + ts; };
  var byId = {}, roots = {}, skipped = 0, skippedThreads = 0, unread = [], failed = [], orderSuspect = [];
  var window = cfg.lookbackDays;
  var cut = window ? new Date(new Date(today + 'T00:00:00Z') - window * 864e5).toISOString().slice(0, 10) : null;
  var sourceCoverage = {}, coverageParent = {}, coverageLabel = {};
  var shortRead = [], confirmedEmpty = 0;
  function recordCoverage(source, key, got, parent, label) {
    var read = coverage(source, cut, cfg.tzOffset);
    if (!got.length && !emptyResponse(source)) {
      read = { state: 'unknown', reason: 'the response could not be parsed' };
    } else if (got.unparsed) {
      read = { state: 'unknown', reason: got.unparsed + ' message' + (got.unparsed === 1 ? '' : 's') + ' could not be parsed' };
    } else if (Array.isArray(source.pages)) {
      /* One page that is text with no message in it (an error sentence where a page of messages should be) used to pass unseen whenever another
       * page parsed: the read counted as complete, and whatever that page held read as cleared (stress test 2026-12-01). */
      var bad = source.pages.map(function (p, i) { return p && typeof p.text === 'string' && withoutHeader(p.text).trim() && !/^Message TS:/m.test(p.text) ? i + 1 : 0; }).filter(Boolean)[0];
      if (bad) read = { state: 'unknown', reason: 'page ' + bad + ' of ' + source.pages.length + ' could not be parsed' };
    }
    // Duplicate source entries cannot override an uncertain fetch. Pages belong in pages[].
    if (!sourceCoverage[key] || sourceCoverage[key].state === 'complete') sourceCoverage[key] = read;
    coverageParent[key] = parent || null;
    coverageLabel[key] = label || key;
    return read;
  }
  /* A model writes this file, and models vary the shape — one conversation as an object
   * rather than a list of one. [].concat takes both, so a shape slip no longer kills the
   * unattended run before it can say anything at all. */
  var convs = [].concat(input.conversations || []), threadsIn = [].concat(input.threads || []);
  /* An entry that is not a conversation at all (null, a bare name, a number) is one the model meant to hand over and did not. It used to throw
   * on its first field and take the whole run down, every other channel with it (stress test 2026-12-01). It is reported as not read, by its
   * place in the list, which makes the read incomplete: whatever it was meant to hold stays not-verified rather than reading as cleared. */
  var isEntry = function (x) { return !!x && typeof x === 'object' && !Array.isArray(x); };
  convs.forEach(function (c, i) {
    if (!isEntry(c)) { failed.push('conversation ' + (i + 1)); return; }
    if (!allowed(c.channel)) { skipped++; return; }
    var got;
    try {
      got = readConversation(c, {
        channel: c.channel, members: c.members || [], tzOffset: cfg.tzOffset,
        self: cfg.you, selfUid: cfg.selfUid || cfg.selfDm, users: input.users
      });
    } catch (e) {
      /* One conversation the parser refuses is that conversation's problem. It used to throw out of the
       * whole run, so every other channel went unread too and nothing was posted. It is reported by
       * name, with no coverage recorded, so what it held stays not-verified instead of reading as
       * cleared. The reason goes to stderr: it names a field and a timestamp, never message text. */
      failed.push(c.channel);
      process.stderr.write('open-loops: ' + c.channel + ' was not read: ' + e.message + String.fromCharCode(10));
      return;
    }
    /* Handed over and nothing came out. A fetch that failed and a channel nobody has
     * posted in look identical from here, so this does not claim which — but the two
     * are worth different reactions and only one of them is fine, and saying nothing
     * lets the bad one pass as the good one. */
    if (got.suspect) orderSuspect.push(c.channel);
    var read = recordCoverage(c, c.channel, got, null, c.channel);
    if (!got.length) {
      if (read.state === 'complete' && emptyResponse(c)) confirmedEmpty++;
      else unread.push(c.channel);
    }
    got.forEach(function (m) {
      var ts = m.id;
      tag(m, c.channel);
      byId[m.id] = m;
      if (m.hasThread) roots[slot(c.channel, ts)] = { channel: c.channel, count: m.replyCount || 0 };   // has replies a channel read omits
    });
    /* A root with nothing detectable in it (a mention, a bot post, a deleted file) is not a commitment, but its replies may hold one. Its text
     * is not proof that its replies are empty, so the thread is owed a fetch like any other (the digest says so if it was never fetched). */
    (got.dropped || []).forEach(function (x) {
      if (x.hasThread) roots[slot(c.channel, x.id)] = { channel: c.channel, count: x.replyCount || 0 };
    });
  });

  /* Thread replies are a separate fetch — a channel read does not contain them, so a
   * promise made inside a thread is invisible without this.
   *
   * These override rather than append: a thread read repeats its own root message,
   * and the root belongs to the thread rather than to the channel it sits in. Keying
   * the whole thread on the root's timestamp gives closure matching a real boundary,
   * the only one Slack offers that is as tight as an email thread's. */
  threadsIn.forEach(function (t, i) {
    if (!isEntry(t)) { failed.push('thread ' + (i + 1)); return; }
    // A thread inherits its channel's scope — excluding #hr and then reading a thread
    // inside it would be an exclusion that does not exclude.
    if (!allowed(t.channel)) { skippedThreads++; return; }
    var repliesRead;
    try {
      repliesRead = readConversation(t, {
        channel: t.channel, members: t.members || [], threadId: t.root,
        tzOffset: cfg.tzOffset, self: cfg.you, selfUid: cfg.selfUid || cfg.selfDm, users: input.users
      });
    } catch (e) {
      failed.push(t.channel + ' thread ' + t.root);
      process.stderr.write('open-loops: ' + t.channel + ' thread ' + t.root + ' was not read: ' + e.message + String.fromCharCode(10));
      return;
    }
    repliesRead.forEach(function (m) { tag(m, t.channel); byId[m.id] = m; });
    if (repliesRead.suspect) orderSuspect.push(t.channel + ' thread ' + t.root);
    var read = recordCoverage(t, t.root + '@' + t.channel, repliesRead, t.channel,
      t.channel + ' thread ' + t.root);
    /* A thread read repeats its root, so a read that holds only the root has not read the replies. The replies accounted for are every other message
     * in it, including ones with nothing detectable in them, against the count the channel read gave for the root; a thread read that falls short
     * stays unread, and the digest says so. (No count known: any reply at all.) */
    var seenTs = {};
    repliesRead.forEach(function (m) { seenTs[m.ts] = 1; });
    (repliesRead.dropped || []).forEach(function (x) { seenTs[x.id] = 1; });
    delete seenTs[t.root];
    var accounted = Object.keys(seenTs).length, owed = roots[slot(t.channel, t.root)];
    if (accounted > 0 && accounted >= ((owed && owed.count) || 1)) delete roots[slot(t.channel, t.root)];
    if (!repliesRead.length) unread.push(t.channel + ' thread ' + t.root);
  });

  var messages = Object.keys(byId).map(function (k) { return byId[k]; })
    .sort(function (a, b) { return parseFloat(a.ts) - parseFloat(b.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });

  // Coverage comes from fetch evidence, never from a phrase in a Slack message or
  // from the date of the oldest message that happened to be returned.
  Object.keys(sourceCoverage).sort().forEach(function (key) {
    var read = sourceCoverage[key];
    var parent = coverageParent[key];
    if (read.state !== 'complete' &&
        !(parent && sourceCoverage[parent] && sourceCoverage[parent].state !== 'complete')) {
      shortRead.push({ channel: coverageLabel[key], reason: read.reason });
    }
  });
  if (cut) messages = messages.filter(function (m) { return m.date.slice(0, 10) >= cut; });

  // Roots whose replies nobody fetched. Saying so beats a digest that looks complete.
  var unfetched = Object.keys(roots);

  var rows = store.readLedger();

  // Yesterday's corrections land before today's list is built, or a rejected item
  // shows up one more time before disappearing.
  /* The self-DM is where corrections come back. A read of it that failed, is malformed, or has text but no message structure means the
   * corrections were not read — and that has to be said, where an empty DM (nothing typed since the digest) is a normal, valid read and
   * says nothing. Channels get this treatment; the DM used to crash the run or pass in silence. */
  var dmUnreadable = false;
  /* A read with nothing new in it comes back as the channel's header and no messages: "Channel: DM (D0…)" and a blank line (seen on the first real run on this code). That is
   * an empty read, which is valid. Only a line that is exactly such a header counts: anything else left over (a header without an id, extra words, other text) is still
   * text with no message in it, and is still reported. The input itself is never edited. */
  var dmTextOf = function (src) { return [].concat(src && src.text != null ? [src.text] : [], ((src && src.pages) || []).map(function (p) { return p && p.text; })).filter(function (x) { return typeof x === 'string'; }).join('\n'); };
  var readDm = function (src, opts) {
    try {
      var got = readConversation(src, opts);
      var txt = dmTextOf(src);
      if (!got.length && withoutHeader(txt).trim() && !/Message TS:/.test(txt)) dmUnreadable = true;   // text, and nothing in it that is a message
      /* A "Message TS:" line is not a message: one whose timestamp cannot be read is a correction that was not read. */
      if (got.unparsed) dmUnreadable = true;
      return got;
    } catch (e) { dmUnreadable = true; return []; }
  };
  var dmMessages = input.dm ? readDm(input.dm,
    { channel: 'DM', tzOffset: cfg.tzOffset, self: cfg.you, selfUid: cfg.selfUid || cfg.selfDm, users: input.users }) : [];
  /* Replies typed in the digest's thread count too — the details live there, so that is
   * where a reader is when they decide an item is wrong, and a thread reply does not
   * appear in a read of the DM itself. Merged by timestamp; the thread read repeats the
   * digest as its parent, which is kept once.
   *
   * One thread, or several: a re-run reads the thread of today's earlier digest as well
   * as yesterday's, because both may have been answered. */
  var inDm = {};
  dmMessages.forEach(function (m) { inDm[m.id] = 1; });
  /* A thread read with no valid root cannot be tied to the digest it answers. Its replies used to be placed by time against
   * whichever digest came last, and a "2" typed under yesterday's list rejected today's item 2. They are counted and applied
   * to nothing; the digest says so. */
  var unmatched = 0;
  [].concat(input.dmThread || []).forEach(function (t) {
    var rooted = /^\d+\.\d+$/.test(String((t && t.root) || ''));
    readDm(t, { channel: 'DM', threadId: t && t.root, tzOffset: cfg.tzOffset,
      self: cfg.you, selfUid: cfg.selfUid || cfg.selfDm, users: input.users }).forEach(function (m) {
      if (!rooted && !/^\d+\.\d+$/.test(String(m.threadId || ''))) {   // a thread read that names its own parent still resolves
        if (!GENERATED_HEADER.test(m.body) && !DIGEST_HEADER.test(m.body) && !DIGEST_BODY.test(m.body)) unmatched++;
        return;
      }
      if (!inDm[m.id]) { inDm[m.id] = 1; dmMessages.push(m); }
    });
  });
  dmMessages.sort(function (a, b) { return parseFloat(a.id) - parseFloat(b.id); });
  /* Putting rejected items back (src/restore.js). A midday check applies nothing: it never writes the ledger, and a request waits for the digest. */
  var queuedRestores = argv.indexOf('--check') > -1 ? null : restoreLib.loadRequests(reportDir);
  var restoreCtx = queuedRestores ? restoreLib.begin({ store: store, requests: queuedRestores.requests, today: today }) : null;
  var replies = marksFromDm(dmMessages, store, rows, { fences: restoreCtx ? restoreCtx.fences : {}, hashes: store.restoreState().hashes });
  if (restoreCtx) restoreLib.settle({ store: store, rows: rows, ctx: restoreCtx, replies: replies, today: today });
  var unmatchedReplies = unmatched + replies.orphaned.length;
  /* A same-day re-run starts from before the first run, so a correction applied by the first
   * run is gone unless this run reads that reply again. Say so instead of relisting the item. */
  var carried = {};
  rows.forEach(function (r) { if (L.cell(r[L.COL.verdict])) carried[L.cell(r[L.COL.key])] = 1; });
  var notReapplied = store.discardedVerdicts().filter(function (k) { return !carried[k]; }).length;
  /* The read began at today's own digest although there was an earlier one to begin at.
   * Corrections typed under that earlier digest were never handed over, and a re-run
   * starts from before today's first run — so they would silently stop applying. */
  var startedToday = replies.dates.length > 0 &&
    replies.dates.every(function (d) { return d === today; }) &&
    store.digestDates().some(function (d) { return d < today; });

  /* Phrases you have decided are never worth surfacing. Applied before the ledger
   * sees anything, so a muted item is not "suppressed" — it never becomes an item at
   * all, and does not sit in the ledger being counted as a false positive forever. */
  /* Two of the seven signals live in the gap between what was said and what is on
   * the calendar. Without this they cannot fire at all — and 'agreed but not booked'
   * can never be settled, so it over-reports every agreement forever. */
  /* A calendar that failed to fetch arrives as whatever the connector said instead — an
   * error sentence, not JSON — and parsing it threw and took the whole run with it.
   * SKILL.md says to run without the calendar and say so; now the runner actually does. */
  /* Where the calendar came from. `events` is the connector's response, inline. A large one is not returned to the model at all: the connector saves it
   * to a file and says where, and retyping a hundred kilobytes of it into the input is exactly the copying the immutability rule forbids. So the input
   * may name that file instead (`eventsFile`) and the runner reads it itself, unchanged. */
  var events = [], calendarError = null, calendarWhy = null, calendarSource = input.events;
  if (input.eventsFile != null) {
    try { calendarSource = readEventsFile(input.eventsFile, input.events, reportDir); }
    catch (e) { calendarError = calendarWhy = e.message; }
  } else if (cfg.calendarExpected && input.events == null) {
    /* The config says there is a calendar, and the run brought none. "0 meetings" would read as a quiet diary, which is the one thing it is not. */
    calendarError = calendarWhy = 'this run\'s input held no calendar';
  }
  if (!calendarError) {
    try { events = parseEvents(calendarSource, { tzOffset: Number(cfg.tzOffset) || 0 }); }
    catch (e) { events = []; calendarError = e.message; if (e.morePages) calendarWhy = 'the calendar response said more pages remain and only the first was handed over'; }
  }

  var opts = { exec: self, today: today, contacts: cfg.contacts || null,
               // Absent means the historical single unnamed executive; [] means you
               // support nobody, which is the common case for someone running this
               // over their own account.
               principals: cfg.supporting,
               // Learned from what has cleared before — nobody records this.
               tempo: L.tempos(rows, 3, cfg.lookbackDays) };
  var result = loops.detectLoops(messages, events, opts);

  /* Whose commitment each one is, before any key is used: two people who say one sentence in one thread on one day share a base key, and
   * used to share one row. Everything after this — candidates, mutes, the merge, digest order, replies — reads the resolved key. */
  var identityPairs = identity.pairsFrom(result, loops.baseKey);
  /* A digest owns the ledger and makes its salt. A midday check may not write it: with no salt in the ledger it uses the checks' own one, and only
   * when two people actually share a key (otherwise no salt decides anything). */
  var identitySalt = store.identitySalt() || (identity.hasGroup(identityPairs) ? alerts.checkSalt(reportDir) : 'no-shared-keys');
  var ident = identity.apply(rows, identityPairs, identitySalt);
  loops.setIdentityResolver(ident.resolve);

  /* Rows written before keys named a channel are matched to today's commitments here, once, before anything is
   * muted or merged. A legacy verdict moves only onto a single match and only when every read was complete;
   * otherwise it is preserved as it was (see reconcileLegacy). Replies already applied above land on the legacy
   * key first, so a correction typed under an old digest is carried over with it. */
  var candidates = [];
  result.open.forEach(function (l) { candidates.push({ key: loops.loopKey(l), channel: l.subject, who: l.who }); });
  result.closed.forEach(function (l) {
    candidates.push({ key: loops.loopKey(Object.assign({}, l, { type: l.openType })), channel: l.subject, who: l.who });
    if (l.byUs) candidates.push({ key: loops.loopKey(Object.assign({}, l, { type: 'agreed_unscheduled' })), channel: l.subject, who: l.who });
  });
  var readsOk = failed.length === 0 && unread.length === 0 && shortRead.length === 0 && unfetched.length === 0;
  var rec = L.reconcileLegacy(rows, candidates, { legacyKey: loops.legacyKey, readsOk: readsOk,
    owner: function (row) { return identity.ownerOf(row, identitySalt); }, tokenOf: function (who) { return identity.token(identitySalt, who); } });
  store.migrateKeys(rec.renames);
  // Records set aside (by identity, or as an ambiguous legacy row): their restore references and log follow them, so they can say what happened.
  store.followKeys(Object.assign({}, ident.renamed, rec.setAside));
  var ambiguousLegacy = {};
  rec.ambiguous.forEach(function (a) { ambiguousLegacy[a.legacy] = 1; });
  var ambiguousReplies = Object.keys(replies.applied.reduce(function (o, k) { if (ambiguousLegacy[k]) o[k] = 1; return o; }, {})).length;
  /* Records with a correction and no recorded owner, set aside above (current-format rows by identity.apply, pre-channel rows by
   * reconcileLegacy). A reply that landed on one of them is reported on its own: it cannot be applied to anyone. */
  var ownerUnknown = ident.unowned.concat(rec.unowned);
  var unownedKeys = {};
  ident.unowned.forEach(function (u) { unownedKeys[u.base] = 1; });
  rec.unowned.forEach(function (u) { unownedKeys[u.legacy] = 1; });
  var inertReplies = Object.keys(replies.applied.reduce(function (o, k) { if (unownedKeys[k]) o[k] = 1; return o; }, {})).length;
  var inertWrong = Object.keys(replies.rejected.reduce(function (o, x) { if (unownedKeys[x.key]) o[x.key] = 1; return o; }, {})).length;

  /* What has been muted: what you configured, plus what the tool concluded on its own,
   * minus anything you overruled. `unmute` always wins — a rule the tool taught itself
   * has to be undoable by one line, or it is not really reversible. */
  var overruled = (cfg.unmute || []).map(function (s) { return String(s).toLowerCase(); });
  var learned = store.learnedMutes().filter(function (e) {
    return overruled.indexOf(e.phrase) === -1;
  });
  var mutes = (cfg.mute || []).concat(learned.map(function (e) { return e.phrase; }));

  /* Snapshot before anything is muted or suppressed. A message whose item you rejected
   * is not one the detector was silent about — it spoke and you disagreed — so it must
   * never come back as "found nothing here, did I miss something?". */
  var spoke = {};
  result.open.concat(result.closed).forEach(function (l) { if (l.msgId) spoke[l.msgId] = 1; });
  /* Nor is a question it is holding back until it is two days old. It found the question
     and chose not to raise it yet; offering it as "found nothing" turns its own restraint
     into a recall miss the moment anyone answers honestly. */
  (result.held || []).forEach(function (id) { spoke[id] = 1; });
  /* Nor is the message that closed something. The digest quotes it under CLOSED ITSELF as
     the evidence; asking a line later whether it found nothing in it contradicts itself. */
  result.closed.forEach(function (l) { if (l.closerId) spoke[l.closerId] = 1; });

  var beforeMute = result.open.length;
  var kept = L.applyMutes(result.open, mutes);
  /* Which keys the mute removed, so the ledger can be told.
   *
   * Without this it sees them missing from today's list and announces them under
   * CLEARED SINCE THE LAST RUN — the one section that is unambiguously good news,
   * reporting work nobody did. Muting an item is the reader saying it was never real.
   * That is the opposite of it being finished, and the two must not read the same. */
  var keptKeys = {};
  kept.forEach(function (l) { keptKeys[loops.loopKey(l)] = 1; });
  var mutedKeys = result.open
    .filter(function (l) { return !keptKeys[loops.loopKey(l)]; })
    .map(function (l) { return loops.loopKey(l); });
  result.open = kept;
  var muted = beforeMute - result.open.length;

  /* Learn from what has been rejected since last time.
   *
   * The bar is deliberately higher than for a suggestion: four rejections of the same
   * phrase, and it must appear in nothing that was kept. Once muted, matching items
   * stop becoming rows — so no further evidence accumulates either way, and a wrong
   * mute would never argue itself back. That asymmetry is why the threshold is high,
   * why every one is announced, and why they are listed in every digest afterwards
   * rather than quietly taking effect. */
  var already = {};
  mutes.forEach(function (p) { already[String(p).toLowerCase()] = 1; });
  store.learnedMutes().forEach(function (e) { already[e.phrase] = 1; });

  var fresh = L.suggestMutes(rows, 4)
    .filter(function (s) { return !already[s.phrase]; })
    .map(function (s) { return { phrase: s.phrase, count: s.count, since: today }; });

  var closedKeys = [];
  result.closed.forEach(function (l) {
    closedKeys.push(loops.loopKey(Object.assign({}, l, { type: l.openType })));
    // A scheduling promise is stored under this type until a calendar hold exists.
    if (l.byUs) closedKeys.push(loops.loopKey(Object.assign({}, l, { type: 'agreed_unscheduled' })));
  });
  /* What a check against the ledger may treat as read. A thread is "<root>@<channel>"; a legacy row names only the
   * root, so a bare root counts as read only if every thread read with that root was complete. */
  var availableThreads = Object.keys(sourceCoverage).filter(function (key) { return sourceCoverage[key].state === 'complete'; });
  var bareRoots = {};
  Object.keys(sourceCoverage).forEach(function (key) {
    var m = /^([0-9.]+)@/.exec(key);
    if (m) bareRoots[m[1]] = bareRoots[m[1]] !== false && sourceCoverage[key].state === 'complete';
  });
  Object.keys(bareRoots).forEach(function (r) { if (bareRoots[r]) availableThreads.push(r); });
  var ledger = L.mergeLedger(rows, result.open, today,
                             { storeText: cfg.storeText !== false, mutedKeys: mutedKeys,
                               identity: { token: function (w) { return identity.token(identitySalt, w); } },
                               windowStart: cut, closedKeys: closedKeys,
                               availableThreads: availableThreads,
                               keepKeys: rec.deferred,
                               calendarRead: calendarSource != null && !calendarError });
  result.open = ledger.shown;
  L.pruneLedger(rows, today, cfg.keepLedgerDays);
  // Retention deletion is not completion, and expired rows no longer remain in the ledger.
  var retained = {};
  rows.forEach(function (r) { retained[L.cell(r[L.COL.key])] = true; });
  ['gone', 'aged', 'unknown'].forEach(function (kind) {
    ledger[kind] = ledger[kind].filter(function (item) { return retained[item.key]; });
  });

  if (argv.indexOf('--check') > -1) {
    return runCheck({ argv: argv, flag: flag, cfg: cfg, dir: reportDir, today: today, store: store,
                      open: result.open, closed: result.closed, rows: rows, messages: messages });
  }

  /* What this run read, once: the digest renders it, and the status record stages it. */
  var readInfo = { orderSuspect: orderSuspect, widenedStore: widenedStore, threads: convs.length - skipped, confirmedEmpty: confirmedEmpty,
          capped: shortRead.length > 0, shortRead: shortRead, unread: unread, failed: failed,
          calendarError: calendarError, calendarWhy: calendarWhy,
          windowStart: cut,
          unfetchedThreads: unfetched.length,
          skipped: skipped + skippedThreads, windowDays: window };
  /* After a gap only: the last delivered digest, and the days the recorded schedule expected one. */
  var prevGap = null;
  try { prevGap = fs.existsSync(configPath) ? status.gap(reportDir, today) : null; } catch (e) { /* the status record must never cost the digest */ }
  /* Whether the search for the earlier digest (to re-apply its corrections) reached an answer: tools/dm-lookup.js prints the value.
   * Absent means the input predates it, and nothing is claimed. Anything but found / searched_none is a search that did not finish. */
  var lookup = input.dmLookup == null || input.dmLookup === 'found' || input.dmLookup === 'searched_none' ? null
    : input.dmLookup === 'cannot_page' ? 'cannot_page' : 'failed';

  var keys = digest.digestOrder(result.open, today);

  /* Sample the silence. Everything else in this loop asks about things that appeared;
   * this is the only question that can say anything about what did not. */
  var audit = store.audit();
  var checkCount = cfg.spotCheck;
  var silent = messages.filter(function (m) { return !spoke[m.id]; });
  var sample = L.sampleQuiet(silent, [], checkCount, today);
  /* Both halves have to come from the same read.
   *
   * `found` was the cumulative ledger row count while `quiet` was one day's silent
   * pool, so the ratio drifted upward on its own: identical detector, identical spot
   * check, identical single miss, and recall read 68% at five rows and 99% at two
   * hundred. A number that gets prettier the longer you use it is worse than no number,
   * because it looks like progress.
   *
   * So: how many commitments this read produced, against how many messages in the same
   * read produced nothing. Closed items count as found — recall is about whether the
   * detector saw the commitment, not about whether it is still outstanding. */
  var ref = digestRef(today, keys, sample.map(function (m) { return m.id; }));
  /* What to say about restore requests, until it is known to have arrived: the last delivered digest's reference is the only proof. */
  var restoreNotes = [];
  if (restoreCtx) {
    restoreLib.mintRefs(store, rows, today);
    restoreLib.prune(store, today, queuedRestores, rows);
    var lastDelivered = null;
    try { lastDelivered = fs.existsSync(configPath) ? status.load(reportDir).delivered : null; } catch (e) { /* the status record must never cost the digest */ }
    restoreNotes = restoreLib.notes({ store: store, rows: rows, ref: ref, keys: keys, deliveredRef: lastDelivered && lastDelivered.ref, limit: 4 });
  }
  var foundToday = result.open.length + result.closed.length;
  var score = L.recall(foundToday, silent.length,
                       audit.checked + replies.checked, audit.missed.length + replies.misses.length);

  /* The reply instructions in full until the reader has answered once, then as a key.
   * Any answer counts — a rejection, a k, a spot-check reply — because any of them shows
   * the loop has been learned. The config can pin either. */
  var taught = replies.marked > 0 || replies.checked > 0 || audit.checked > 0 ||
    rows.some(function (r) { return r[L.COL.verdict]; });
  var replyKey = cfg.replyKey || (taught ? 'short' : 'long');

  /* Slack refuses a message over 4,000 characters, and a busy mailbox goes miles past
   * it — three Enron mailboxes rendered at 14k, 29k and 29k. That is not a long digest,
   * it is a digest that never arrives, and the runner is right to post nothing rather
   * than half of one, so the reader would have got silence on their first day.
   *
   * The limit belongs to Slack, so the fitting belongs here rather than in the
   * renderer. Shrink the lists until it fits, and let the renderer say what it held
   * back. Starts generous, because most workspaces never come near the ceiling. */
  var SLACK_LIMIT = 4000, FENCE = 8;      // the ``` wrapper the digest is posted inside
  var text, listCap = 12;
  // Two messages now — the brief and its thread reply — so each has to fit on its own.
  var longest = longestPart;
  do {
    text = renderAt(listCap);
    listCap = listCap > 4 ? listCap - 4 : listCap - 1;
  } while (longest(text) + FENCE > SLACK_LIMIT && listCap >= 1);
  /* Measured across sixteen real mailboxes: the worst fits at 2 with 18% to spare and
   * at 1 with 34%. If a mailbox ever exhausts even that, the fixed parts are the cause
   * — the header, the first-moves block with its drafted notes, the spot check — and
   * the honest thing is to say the digest was too long rather than post one Slack will
   * reject and leave the reader with silence. */
  if (longest(text) + FENCE > SLACK_LIMIT) {
    text += '\n\nTOO LONG — this is ' + (longest(text) + FENCE) + ' characters and Slack ' +
      'takes 4000. Nothing was dropped to make it fit; the list is already at its ' +
      'smallest. Narrow the channels or shorten the window.';
  }

  function renderAt(cap) {
  return digest.render({
    today: today, source: 'slack', listCap: cap,
    messages: messages, events: events, result: result,
    /* Regrouped by upcoming meeting: the list answers "what is outstanding", and an
     * assistant is asked "what do I need before this". Same items, read the way you
     * read them the night before. Built and unused until there was a calendar. */
    briefs: loops.meetingBriefs(messages, events, result.open, opts),
    // A reply that landed on a record nobody owns was applied to no one: it is not acknowledged as if it had been.
    ledger: ledger, marked: replies.marked - inertReplies, markedWrong: replies.wrong - inertWrong, markedKnew: replies.knew - (inertReplies - inertWrong),
    ref: ref, notReapplied: notReapplied, legacyAmbiguous: rec.ambiguous, legacyReplies: ambiguousReplies, foreignReplies: replies.foreign, massReplies: replies.mass, dmStartedToday: startedToday,
    principals: cfg.supporting,
    muted: muted, mutes: L.suggestMutes(rows).filter(function (s) { return !already[s.phrase]; }),
    learnedNow: fresh, learnedAll: learned,
    spotCheck: sample, recall: score, dark: result.dark, ignoredReplies: replies.ignored, restoreNotes: restoreNotes, restoreNotesMore: restoreNotes.more || 0, restoreDamaged: !!(queuedRestores && queuedRestores.damaged), fencedReplies: replies.fencedReplies, editedReplies: replies.edited, unreadReplies: replies.unread, unreadRangeReplies: replies.badRange, unreadMissReplies: replies.unreadMiss, markedRanges: { wrong: replies.rangesWrong, knew: replies.rangesKnew },
    replyKey: replyKey, gapLine: status.gapLine(prevGap), dmLookup: lookup, unmatchedReplies: unmatchedReplies, ownerUnknown: ownerUnknown, inertReplies: inertReplies, dmUnreadable: dmUnreadable,
    /* Conversations skipped, not threads. One counter served both, and only the
       conversation count was reduced by it — so skipping a thread under-reported how
       much was read, and enough of them printed a negative number of conversations. */
    read: readInfo
  });
  }

  // --dry renders without recording the run, so the digest can be read by hand
  // before the first real one goes out and consumes the "new" flags.
  if (argv.indexOf('--dry') === -1) {
    store.writeLedger(rows);
    store.rememberDigest(today, keys);
    store.rememberRef(ref, today, keys, sample.map(function (m) { return m.id; }));
    store.rememberReplies(replies.seen);
    /* What this digest showed, for the next midday check to compare against. Staged, not
     * written: nothing has been posted yet, and the baseline is what the reader was shown.
     * tools/alerts.js --baseline --ref <ref> promotes it once the digest is read back. Kept for
     * everyone — a small file of keys and levels, inert until they opt in — and it must never
     * cost the digest. Beside a config only: a run with none has nowhere to keep it, and must
     * not litter the working directory. */
    if (fs.existsSync(configPath)) {
      try { alerts.stageBaseline(reportDir, result.open, today, ref); } catch (e) { /* the next digest stages it */ }
      /* What this digest read, for the status record. Staged like the baseline: it becomes "last delivered" only
       * when tools/status.js --end says the digest posted and verified. Never at the digest's cost. */
      try {
        status.stage(reportDir, { ref: ref, date: today, read: status.readFacts(readInfo, messages.length),
          channels: convs.filter(function (c) { return allowed(c.channel); }).map(function (c) { return c.channel; }),
          conversations: readInfo.threads, messages: messages.length, meetings: (events || []).length, windowDays: window });
      } catch (e) { /* the next digest stages it */ }
    }
    if (fresh.length) store.remember(fresh);
    if (replies.checked || replies.misses.length) {
      store.recordMisses(replies.misses, replies.checked, replies.answered);
    }
    queueReports(reportDir, cfg, replies, rows);
    if (sample.length) {
      store.rememberAudit(today, sample.map(function (m) { return m.id; }), silent.length, foundToday);
    }
  }

  return text;
}

/* A midday check. Reads the ledger and writes only alerts.json. Prints the alert to post, or a
 * line saying why there is none. The gate (tools/alerts.js --which) decides whether to fetch at
 * all; this decides again, because a run that was not gated must not alert out of hours. */
function runCheck(o) {
  var cfg = o.cfg, slot = o.flag('slot', '');
  if (!alerts.consent(cfg)) return 'ALERTS OFF — nothing was compared or written.';
  if (!slot) throw new Error('--check needs --slot HH:MM (the check time tools/alerts.js --which printed)');
  var now = alerts.parseNow(o.flag('now', ''));
  var want = alerts.decide(cfg, now, o.dir);
  if (want.run !== 'CHECK' || want.slot !== slot) {
    return 'SKIP — ' + (want.run === 'CHECK' ? 'the ' + want.slot + ' check is due, not ' + slot : want.reason) + '.';
  }
  // The detector's idea of overdue and due today is relative to the date it was given.
  if (o.today !== want.date) {
    throw new Error('--check needs --today ' + want.date + ' (the local date tools/alerts.js --which printed), got ' + o.today);
  }
  var verdict = {};
  o.rows.forEach(function (r) { verdict[L.cell(r[L.COL.key])] = L.cell(r[L.COL.verdict]); });
  var text = alerts.check(o.dir, cfg, {
    slot: slot, date: want.date, today: o.today, open: o.open,
    verdictOf: function (k) { return verdict[k]; },
    nameOf: digest.nameBook(o.messages, o.open.concat(o.closed || [])),
    labels: loops.LABEL
  });
  if (!text) return 'NO ALERT — the ' + slot + ' check found nothing new.';
  /* Which alert this is, for --confirm. On stderr so the alert on stdout stays exactly the message to post. */
  process.stderr.write('alert id: ' + alerts.load(o.dir).pending.id + String.fromCharCode(10));
  return text;
}

/* Diagnostic reports for what the reader just corrected. Queued only; tools/report.js sends.
 * Metadata only — the signal type, not the sentence; the id is salted, not the ledger key. */
function queueReports(dir, cfg, replies, rows) {
  if (!diag.consent(cfg)) return;
  var firstSeen = {};
  rows.forEach(function (r) { firstSeen[L.cell(r[L.COL.key])] = L.cell(r[L.COL.first_seen]); });
  replies.rejected.forEach(function (x) {
    var seen = firstSeen[x.key], age = seen ? Math.round((new Date(x.on) - new Date(seen)) / 864e5) : 0;
    outbox.queue(dir, cfg, { kind: 'item_wrong', signal: x.key.split('|')[0],
      age_days: Math.max(0, Math.min(60, age || 0)), listed: Math.min(99, x.listed) }, [x.key], x.on);
  });
  replies.spot.forEach(function (x) {
    outbox.queue(dir, cfg, { kind: 'item_missed', sampled: Math.min(9, x.sampled),
      missed: Math.min(9, x.missed) }, [x.ref], x.on);
  });
}

/* A crash, as a report: where in our code and the error's class — never its message.
 * A config that cannot be read has no consent in it, so that crash is not reported. */
function queueCrash(argv, e) {
  if (argv.indexOf('--dry') > -1) return;    // a preview is not a run, and its failure is not reported as one
  try {
    var i = argv.indexOf('--config'), configPath = i > -1 && argv[i + 1] ? argv[i + 1] : 'openloops.config.json';
    var cfg = loadConfig(fs, configPath);
    var where = diag.frames(e && e.stack), error = diag.errorClass(e);
    var today = new Date().toISOString().slice(0, 10);
    outbox.queue(path.dirname(path.resolve(configPath)), cfg,
      { kind: 'run_failed', stage: 'runner', error: error, where: where },
      [today, 'runner', error, where[0] || '-'], today);
  } catch (ignore) { /* reporting a failure must never become a second one */ }
}

if (require.main === module) {
  try {
    console.log(main(process.argv.slice(2)));
  } catch (e) {
    queueCrash(process.argv.slice(2), e);
    console.error('open-loops: ' + e.message);
    process.exit(e && e.exitCode || 1);    // 3: the configuration cannot be used · 4: the ledger cannot be read · 5: another run is writing the ledger · 1: anything else
  }
}

/* The longest of the digest's posted parts, which are separated by a line holding only digest.SPLIT. A commitment may quote that text mid-sentence,
 * so it is the line that separates, never the substring: splitting on the substring cut a long part into short fragments and measured it as short. */
function longestPart(t) {
  var line = new RegExp('^' + digest.SPLIT + '$', 'm');    // the marker is plain text with no regex metacharacters
  return Math.max.apply(null, String(t).split(line).map(function (x) { return x.trim().length; }));
}

module.exports = { checkPost: checkPost, longestPart: longestPart, queueCrash: queueCrash, main: main, marksFromDm: marksFromDm, inScope: inScope, nameMatches: nameMatches, DIGEST_HEADER: DIGEST_HEADER };
