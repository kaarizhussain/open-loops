/* Slack → the shape loops.js expects.
 *
 * The mail connector hands back structured JSON. This one hands back a block of
 * display text written to be read by a model, so this is a parser rather than a
 * field mapping — and that is a real fragility: the format is a presentation
 * choice, not an interface, and it can change without warning. Everything here
 * keys off the one line that is unambiguous.
 *
 *   === Message from Alex Rivera <you@example.com> (U0EXAMPLE001) at 2026-09-01 11:06:12 EDT ===
 *   Message TS: 1788275172.381139
 *   the actual text
 *
 * The human date carries a timezone abbreviation and is not worth parsing. The
 * epoch in `Message TS` is exact, so that is what the timestamp comes from.
 */

/* Two formats, because reading a channel and reading a thread do not agree.
 *
 * A channel read puts the whole identity on one banner:
 *   === Message from Alex Rivera <you@example.com> (U0EXAMPLE001) at … ===
 *
 * A thread read separates the banner from the identity:
 *   === THREAD PARENT MESSAGE ===        or   --- Reply 1 of 3 ---
 *   From: Alex Rivera <you@example.com> (U0EXAMPLE001)
 *   Time: 2026-09-01 16:03:11 EDT
 *
 * Both were copied from live responses. Neither is documented anywhere, which is the
 * standing risk of parsing a presentation format — but a thread read is the only way
 * to see a reply at all, so there is no version of this that reads one shape. */
var HEADER = /^=== Message from (.+?)(?:\s+<([^>]+)>)?\s+\(([UWB][A-Z0-9]+)\)\s+at\s+(.*?)\s*===$/;
/* The banner, tested cheaply first. Run on every line, the pattern above backtracked without limit on a line that began like a banner and did not
 * end like one: "=== Message from a (U0A) at " and 3,000 spaces took 20 seconds, and the time grew far faster than the line (stress test 2026-12-01),
 * so one typed line could stall the evening run. A banner starts with the words, ends with "===" once its trailing spaces are off (trimmed natively,
 * not by a pattern), and is a name, an address, an id and a date: never thousands of characters. Only a line that passes all three meets the pattern,
 * and on such a line the date's "(.*?)\s*===$" always succeeds at once. */
var HEADER_MAX = 2000;
function matchHeader(line) {
  if (String(line).lastIndexOf('=== Message from ', 0) !== 0) return null;
  var t = String(line).trimEnd();
  if (t.length > HEADER_MAX || t.slice(-3) !== '===') return null;
  return t.match(HEADER);
}
var THREAD_START = /^\s*(?:===\s*THREAD PARENT MESSAGE\s*===|-{2,}\s*Reply \d+ of \d+\s*-{2,})\s*$/i;
var THREAD_BANNER = /^\s*===\s*THREAD REPLIES\b/i;
var THREAD_PARENT = /^\s*===\s*THREAD PARENT MESSAGE\s*===\s*$/i;
/* The replies heading is the connector's, once per thread read, after the parent: "=== THREAD REPLIES (2 total) ===", in every saved read. Anything
 * else starting the same way is text somebody typed. Treating every such line as the heading ended the message there, and the rest of it was dropped
 * without being counted (stress test 2026-12-01). `heading` returns a test that says yes to the first heading after a parent and to nothing else. */
var REPLIES_HEADING = /^\s*===\s*THREAD REPLIES \(\d+ total\)\s*===\s*$/i;
function heading() {
  var parent = false;
  return function (line) {
    if (THREAD_PARENT.test(line)) { parent = true; return false; }
    if (parent && REPLIES_HEADING.test(line)) { parent = false; return true; }
    return false;
  };
}
var FROM_LINE = /^From:\s*(.+?)(?:\s+<([^>]+)>)?\s+\(([UWB][A-Z0-9]+)\)\s*$/;
var TIME_LINE = /^Time:\s*\S/i;
var TS_LINE = /^Message TS:\s*([\d.]+)\s*$/;
/* What the connector adds that nobody typed.
 *
 * Every message sent through an app carries a "*Sent using* @App" footer, and that
 * footer is not harmless decoration: it puts the same two or three words in every
 * single message, so every message shares subject matter with every other one and
 * closure matching starts finding agreement everywhere.
 *
 * A thread root carries "Thread: 2 replies (latest: …)" — a count, not an id, and
 * the replies themselves are not in a channel read at all. So it marks that a thread
 * exists and nothing more; fetching it is a separate call. */
/* Only the connector's own shape: the bold marker and ONE app after it (a mention, or a name). A line somebody typed that happens to begin "Sent using" is text, and
 * dropping it dropped the whole message when it was the only thing of substance (adversarial review 2026-10-05, A4). */
var SENT_VIA = /^\s*\*Sent (?:using|via)\*\s+(?:<@[A-Z0-9]+(?:\|[^>]*)?>|\S+)\s*$/i;
var THREAD_NOTE = /^\s*Thread:\s*\d+\s+repl(?:y|ies)\s*\(latest:[^)]*\)\s*$/i;    // "Thread: 2 replies (latest: …)", whole line: "Thread: 3 replies are due Friday" is a sentence
var ATTACH_LINE = /^(?:Files?|Attachments?)\s*:/i;

/* Slack writes links, mentions and channel refs as angle-bracket spans. Left in
 * place they become noise the detector has to read around — "<@U0EXAMPLE001>"
 * contributes nothing and a raw URL contributes false topic words. */
function cleanText(s) {
  return String(s || '')
    .replace(/<@[UW][A-Z0-9]+\|([^>]+)>/g, '@$1')      // <@U123|Name> → @Name
    .replace(/<@[UW][A-Z0-9]+>/g, '')                  // <@U123> with no name → drop
    .replace(/<#C[A-Z0-9]+\|([^>]+)>/g, '#$1')         // <#C123|general> → #general
    .replace(/<(?:https?|mailto):[^|>]+\|([^>]+)>/g, '$1')  // labelled link → its label
    .replace(/<((?:https?|mailto):[^>]+)>/g, '$1')     // bare link → the url
    // &amp; last: decoded first, "&amp;lt;" (a user typing the literal text "&lt;") became "<".
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* Slack's ts is epoch seconds with a fractional part. loops.js wants a local-ish
 * 'YYYY-MM-DDTHH:MM' — deadline language resolves relative to the send date, so
 * being an hour out only matters within an hour of midnight. */
function stamp(ts, offsetMinutes) {
  var d = new Date(Math.floor(parseFloat(ts) * 1000) + (offsetMinutes || 0) * 60000);
  return d.toISOString().slice(0, 16);
}

/* A join notice is not a commitment, and neither is a channel-purpose change.
 * These arrive as ordinary messages and would otherwise be parsed for promises.
 *
 * Anchored at the end, because a notice IS the whole message. Searched anywhere in the
 * body — which is what this did — it also matched a sentence that merely mentions one,
 * and the match discards the message whole: "Sana has joined the channel, so I'll send
 * her the onboarding pack Thursday" is a commitment that was disappearing entirely. */
/* The notice must be the WHOLE message: who it is about (a mention, or up to three words) and then the notice. An end-anchored phrase still matched a real sentence that
 * merely ends with one ("I will send the contract tomorrow after Sana has joined the channel"), and a match discards the message whole (adversarial review 2026-10-05, A2). */
/* And the notice must be the notice, to its end. "pinned a message", "set the channel topic" and "added an integration" used to accept ANYTHING after them, so
 * "I pinned a message with the schedule and I will send the agenda tomorrow" was a notice and the commitment in it vanished, uncounted (stress test
 * 2026-12-01). Each now allows only what Slack itself writes after it: "to this channel", or a colon and the topic, purpose or integration's name. */
var SYSTEM = /^(?:(?:<@[A-Z0-9]+(?:\|[^>]*)?>|[^\s<>]+(?: [^\s<>]+){0,2})\s+)?(?:(?:has joined|has left) the channel\s*[.!]?|set the channel (?:purpose|topic)(?::[^\n]*|\s*[.!]?)|pinned a message(?: to this channel)?\s*[.!]?|added an integration(?: to this channel)?(?::[^\n]*|\s*[.!]?))$/i;

/* A message body the connector has wrapped in a quote.
 *
 * Between the reads of 2026-11-14 and 2026-11-24 the connector began returning the body of an app-posted message with every line
 * prefixed "> ": the opening fence, the "*Sent using*" footer and the "Thread: N replies" note included. Read through that, nothing
 * here recognised the footer or the thread note, so a thread root's replies were never owed a fetch, and a digest's header was not a
 * digest's header, so the earlier digest could not be found and corrections typed under it were not read.
 *
 * So a body EVERY non-empty line of which is quoted is unquoted, one level, before anything reads it. A body with any line that is not
 * quoted is left as written: that is someone quoting a line and answering it. A message that is nothing but a quote somebody typed is
 * unquoted too; its words are the same words, and nothing here ever treated them as anyone else's. A body whose unquoted text would
 * contain a line that starts a message is left quoted, so text inside a quote can never become a message of its own. */
var QUOTED = /^>(?: |$)/;
function unquote(lines) {
  var said = lines.filter(function (l) { return l.trim() !== ''; });
  if (!said.length || !said.every(function (l) { return QUOTED.test(l); })) return lines;
  var out = lines.map(function (l) { return l.replace(/^> ?/, ''); });
  return out.some(function (l) { return matchHeader(l) || THREAD_START.test(l) || THREAD_BANNER.test(l); }) ? lines : out;
}
/* The body of each message is what follows its "Message TS" line, up to the next message. Banners and identity lines are never touched. */
function unquoteBodies(lines) {
  var out = [], body = null, isHeading = heading();
  var flush = function () { if (body) { Array.prototype.push.apply(out, unquote(body)); body = null; } };
  lines.forEach(function (line) {
    // isHeading must see every line: the parent line it waits for also matches THREAD_START, so it cannot sit behind it in an ||.
    var replies = isHeading(line);
    if (matchHeader(line) || THREAD_START.test(line) || replies) { flush(); out.push(line); return; }
    if (body) { body.push(line); return; }
    out.push(line);
    if (TS_LINE.test(line)) body = [];
  });
  flush();
  return out;
}

/* Parse one channel or DM read.
 *
 * opts: { channel, members, self, selfUid, tzOffset }
 *   channel  — display name, becomes `subject`. Slack has no subject line, and the
 *              conversation name is the closest thing to what a thread is "about".
 *   members  — addresses of the other participants, becomes `to`.
 *   self     — the reader's address, so direction resolves the same way mail does.
 *   selfUid  — the reader's Slack id, which is what the banner always carries.
 */
function parseChannel(text, opts) {
  opts = opts || {};
  var lines = unquoteBodies(String(text || '').split(/\r?\n/));
  var out = [], cur = null, unparsed = 0, dropped = [];

  /* The email on a banner is optional — Slack only returns one when the token holds
   * users:read.email and the account has an address set, so guests, app messages and
   * any workspace that withheld the scope arrive without it. For everyone else that
   * only costs a readable name. For the reader it inverts the entire digest: their own
   * uid never equals the address they configured, so every promise they made reads as
   * a promise somebody made to them, and the list tells them to chase themselves.
   *
   * Guarded on the id actually looking like one, because `selfDm` is documented as a
   * channel to post to and only happens to be a user id. A DM id would match nobody. */
  var selfUid = /^[UW][A-Z0-9]+$/.test(opts.selfUid || '') ? opts.selfUid : null;
  var selfAddr = String(opts.self || '').toLowerCase();

  var close = function () {
    if (!cur) return;
    /* A file dropped in with no comment is a message with nothing left once the
     * attachment line is consumed, and an empty body is discarded below — so the
     * commonest way a promise is actually kept produced no record of being kept, and
     * the item nagged forever. Falling back to the attachment line gives the closure
     * check something to match a filename against.
     *
     * The marker this relies on was never observed on a live workspace (see the note
     * at the top of test_slack.js), so if the real format differs this changes
     * nothing rather than guessing at a new one. */
    var body = cleanText(cur.body.join('\n')) || cleanText(cur.files || '');
    /* No usable timestamp, no message. The filter at the bottom was meant to drop these,
     * but stamp() ran first and threw on the missing value — so a connector format change
     * that lost the "Message TS" line crashed the run instead of reaching READ NOTHING,
     * which exists for exactly that case. */
    /* Finite is not enough: a value past the range of a date (about 8.6e15 ms) is finite and still throws in stamp(). */
    var tsOk = !!cur.ts && isFinite(parseFloat(cur.ts)) &&
      !isNaN(new Date(Math.floor(parseFloat(cur.ts) * 1000) + (opts.tzOffset || 0) * 60000).getTime());
    // Drop empties and Slack's own housekeeping notices.
    /* A message with something to say and no usable timestamp is a message lost, not an empty one. Counted, so the
     * read that dropped it cannot claim to be complete: one good greeting beside it used to make the read look whole. */
    if (!tsOk && body && !SYSTEM.test(body)) unparsed++;
    /* A message with a timestamp and nothing detectable in it is not content, but it can still be the root of a thread: dropping it whole made a
     * mention-only or bot root's replies invisible, and the digest said "Nothing outstanding" without ever listing the thread as unread. What was
     * dropped is kept, with its reply count, for the caller to account for. */
    if (tsOk && !(body && !SYSTEM.test(body))) dropped.push({ id: cur.ts, hasThread: !!cur.hasThread, replyCount: cur.replyCount || 0 });
    if (tsOk && body && !SYSTEM.test(body)) {
      out.push({
        id: cur.ts,
        /* A channel read gives no thread ids, only a note on the root saying how many
         * replies it has, so a plain channel is one wide boundary and the read window
         * is what keeps closure matching honest inside it. A thread read is different:
         * the caller passes the root's timestamp, and that is a real boundary — the
         * narrowest Slack offers, and the one thing here that matches email's. */
        threadId: opts.threadId || opts.channel || 'slack',
        /* A channel read has no reply structure between messages, only a note that a
         * thread exists; a thread read is nothing but. The detector has to know which it
         * is looking at: "the next message from the other side" is an answer in a thread
         * and merely the next thing somebody said in a channel. */
        stream: !opts.threadId,
        // Marks a root whose replies a channel read does not include — fetching them
        // is a separate call the caller has to make.
        hasThread: !!cur.hasThread,
        replyCount: cur.replyCount || 0,
        subject: opts.channel || 'Slack',
        // The display name, only so that "Lena — can you…" can be tied to Lena's address.
        fromName: cur.name || null,
        from: cur.email || (selfUid && cur.uid === selfUid && selfAddr) ||
              (cur.uid + '@slack.local'),
        // concat, not slice: one member passed as a bare string is still a list of one.
        to: [].concat(opts.members || []),
        date: stamp(cur.ts, opts.tzOffset),
        body: body,
        attach: !!cur.attach
      });
    }
    cur = null;
  };

  var start = function (name, email, uid) {
    close();
    cur = { name: name || '', email: (email || '').toLowerCase(), uid: uid || '',
            ts: null, hasThread: false, attach: false, files: '', body: [] };
  };

  var isHeading = heading();
  lines.forEach(function (line) {
    var h = matchHeader(line);
    if (h) { isHeading(line); start(h[1], h[2], h[3]); return; }      // channel read: identity inline
    if (THREAD_START.test(line)) { isHeading(line); start(); return; } // thread read: identity follows
    if (isHeading(line)) { close(); return; }        // a section heading, not a message
    if (!cur) return;                                 // preamble before the first message

    // Only fills an identity the banner did not carry, so a body line that happens
    // to begin "From:" cannot rewrite who sent the message.
    var f = !cur.uid && line.match(FROM_LINE);
    if (f) { cur.name = f[1]; cur.email = (f[2] || '').toLowerCase(); cur.uid = f[3]; return; }
    /* The connector's own Time line sits in the header block of a thread read, before "Message TS". A line that starts "Time:" in what
     * somebody typed comes after it, and is text: "Time: 3pm Thursday works, I'll send the deck then" is a commitment. */
    if (!cur.ts && TIME_LINE.test(line)) return;      // the localised date, unparsed

    var t = line.match(TS_LINE);
    if (t && !cur.ts) { cur.ts = t[1]; return; }
    if (THREAD_NOTE.test(line)) { cur.hasThread = true; cur.replyCount = parseInt(line.match(/\d+/)[0], 10); return; }
    if (SENT_VIA.test(line)) return;                  // the app's own footer, not content
    /* A "Files:" line is the upload marker only when nothing has been said yet in the message. After other text it is more text: a sentence that begins "Files:" and follows a
     * greeting was being consumed as an attachment and lost from the body (adversarial review 2026-10-05, A4). */
    if (ATTACH_LINE.test(line) && !cur.body.some(function (b) { return b.trim(); })) { cur.attach = true; cur.files = line; return; }

    cur.body.push(line);
  });
  close();

  /* A message with no timestamp cannot be placed in the conversation at all.
   *
   * Ordered on the raw epoch, not the minute-truncated date. The connector returns
   * newest first, and chat puts many messages inside one minute — sorting on the
   * truncated date leaves them scrambled, and a promise that lands after its own
   * delivery can never be closed by it. */
  var order = out.map(function (m) { return parseFloat(m.id); });
  var result = out.filter(function (m) { return m.id; })
            .sort(function (a, b) { return parseFloat(a.id) - parseFloat(b.id); });
  /* A real read is strictly newest-first (a channel) or oldest-first (a thread). Message
   * text can contain lines that look like a message header, and those parse as messages
   * of their own; text alone cannot tell them from real ones, but a forged one seldom
   * lands in exactly the right place. So a read that repeats a timestamp or runs both
   * ways is flagged rather than trusted. Detection, not prevention. */
  var down = 0, up = 0, same = 0;
  for (var i = 1; i < order.length; i++) {
    if (order[i] < order[i - 1]) down++; else if (order[i] > order[i - 1]) up++; else same++;
  }
  // Not enumerable: the result stays a plain list of messages to anything comparing it.
  Object.defineProperty(result, "suspect", { value: same > 0 || (down > 0 && up > 0) });
  Object.defineProperty(result, "unparsed", { value: unparsed });
  Object.defineProperty(result, "dropped", { value: dropped });
  return result;
}

if (typeof module !== 'undefined') {
  module.exports = { parseChannel: parseChannel, cleanText: cleanText, stamp: stamp, SYSTEM: SYSTEM, unquote: unquote };
}
