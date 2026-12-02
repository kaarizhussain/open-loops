/* The digest, as text — shared by every runtime.
 *
 * This used to live inside the Apps Script runner, which was fine while Gmail was the
 * only source. It is not fine with two, because the rendering is the product: the
 * ordering, the numbering that replies quote back, the line that says what changed.
 * Two copies of that drift, and the second one drifts silently.
 *
 * Nothing here touches a mailbox, a spreadsheet or a clock. Everything it needs is on
 * the object it is handed:
 *
 *   { today, messages[], events[], result: {open[], closed[]}, briefs[],
 *     ledger: {fresh, suppressed, gone[]}, read: {threads, capped, cap},
 *     marked, source, ledgerUrl, replyKey }
 *
 * `OWNER` and `LABEL` come from loops.js as free variables, the same way ledger.js
 * uses loopKey — in Apps Script every file shares one global scope, and in node the
 * tests assign them before requiring this.
 *
 * Two parts, since 2026-09-17: a brief and its details. The detector should remember
 * every loop; a person should not have to read every loop to know what to do next. The
 * brief answers "what do I do" — three items and a handful of one-liners — and the
 * details, posted as a thread reply under it, answer "why does it think so": every item
 * with its sentence and evidence, what closed, what was read, the spot check. What is
 * important for the detector to know and what is important for a human to read are not
 * the same list, and the first real 17-item digest made that plain.
 */

/* Who acts next, in the order an assistant would want to read it: what only the
 * executive can do first because it is short and needs protecting, then the chases,
 * then the long list you can absorb yourself. */
var OWNER_ORDER = ['exec', 'them', 'you'];

/* The line the runner's output is split on: the brief above it is posted as the message,
 * the details below it as a reply in that message's thread. */
var SPLIT = '-- thread --';

/* How many the brief shows: TODAY with its evidence, then one line each. */
var TODAY_N = 3, ALSO_N = 5;

/* Name the pile after the person, when there is a person to name.
 *
 * "Needs the executive" is right when you support someone unnamed, wrong when you
 * support Dana, and nonsense when you support nobody — in which case nothing lands
 * in that pile at all and the heading never prints. */
function ownerTitle(key, principals) {
  if (key !== 'exec' || !principals || !principals.length) return OWNER[key].title;
  return principals.length === 1
    ? 'Needs ' + principals[0].label
    : OWNER.exec.title;          // several: the name goes on each item instead
}

/* Enough of a message to judge it, not so much that five of them bury the list. */
function shortenBody(s, n) {
  var t = String(s || '').replace(/\s+/g, ' ').trim();
  n = n || 96;
  return t.length > n ? t.slice(0, n - 1).replace(/[,;:\s]+\S*$/, '') + '…' : t;
}

/* An action list that wraps is not a list you can scan, which is its only job. */
function pad(s, n) { while (s.length < n) s += ' '; return s; }
// The headline is the one line everybody reads, and "1 days past" reads as a bug in it.
function days(n) { return n + (n === 1 ? ' day' : ' days'); }

/* Dates as a reader says them. "Thu" is read at a glance; "2026-09-17" is decoded. A
 * weekday is only unambiguous within a week either side of today, so beyond that it is
 * the date. */
var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function utc(iso) { return new Date(String(iso).slice(0, 10) + 'T00:00:00Z'); }
function plusDays(iso, n) { return new Date(+utc(iso) + n * 864e5).toISOString().slice(0, 10); }
function dayLabel(iso, today) {
  if (!iso) return '';
  var d = utc(iso);
  if (isNaN(d)) return String(iso);
  return Math.abs(Math.round((d - utc(today)) / 864e5)) <= 6
    ? DOW[d.getUTCDay()] : d.getUTCDate() + ' ' + MONTH[d.getUTCMonth()];
}

/* One sentence naming the worst of it — now only for an empty list. A list with anything
 * on it opens with TODAY, which names the items and the moves. */
function headline(open, source) {
  if (!open.length) return 'Nothing outstanding. Genuinely — the list is empty.';

  var late = open.filter(function (l) { return l.status === 'overdue'; })
                 .sort(function (a, b) { return b.overdueDays - a.overdueDays; });
  /* An email subject describes the thing. A Slack "subject" is the channel name, and a
   * whole workspace shares a handful of those — so this line, which is the one line
   * everybody reads, said "the oldest by 2 days is #all-open-loops" and named nothing
   * that was actually late. On Slack the commitment itself is the only identifier. */
  var name = function (l) {
    return (source === 'slack' ? shortenBody(l.what, 52) : l.subject) +
      (l.rel ? ' (' + l.rel.label + ')' : '');
  };
  /* A trimmed commitment already ends in an ellipsis, and the sentence around it added
   * a full stop on top — "share it…." Only close what is still open. */
  var stop = function (s) { return /[.!?…]$/.test(s) ? s : s + '.'; };

  if (late.length) {
    var worst = late[0];
    return late.length === 1
      ? stop('One thing is overdue: ' + name(worst) + ', ' + days(worst.overdueDays) + ' past')
      : stop(late.length + ' are overdue. The oldest by ' + days(worst.overdueDays) +
        ' is ' + name(worst));
  }

  var soon = open.filter(function (l) { return l.status === 'due_today'; });
  if (soon.length) {
    return stop('Nothing overdue. ' + soon.length + (soon.length === 1 ? ' thing lands' : ' things land') +
      ' today, starting with ' + name(soon[0]));
  }

  // No deadline pressure at all, so the useful signal is what has gone quiet longest.
  var stale = open.slice().sort(function (a, b) { return (b.ageDays || 0) - (a.ageDays || 0); })[0];
  return stop('Nothing overdue and nothing due today. The quietest is ' + name(stale) +
    ', untouched for ' + days(stale.ageDays));
}

/* What to do first. Not the risk score on its own — that put a two-week-old promise to
 * nobody in particular above a question whose asker had said "I need an answer today" —
 * and not "someone is waiting" on its own either, which would bury your own old promises
 * just because nobody is visibly chasing them. In order:
 *
 *   1. its own stated deadline has just arrived — passed within the last three days.
 *      "I need an answer today", said Monday, on Wednesday. And when it is somebody
 *      else's question to you, it stays here however late it gets: on the first real
 *      runs Sam's kickoff question was first on Wednesday and sixth by Friday, falling
 *      as it got more overdue. A promise of your own decays; somebody waiting on you
 *      does not.
 *   2. it lands today or in the next three days, earliest first
 *   3. somebody is waiting on your answer
 *   4. anything else overdue: older promises, and deadlines borrowed from another
 *      message, which are the detector's inference rather than anybody's stated date.
 *      Not buried — these lead the one-liners under TODAY.
 *   5. the rest
 *
 * Within a group, somebody waiting on you comes first, then the risk score. No cap per
 * person: three urgent things from Sam are three urgent things.
 *
 * ponytail: "just arrived" is three days, the same horizon as "soon". Tune both against a
 * real reader, not against the seed. */
function borrowed(l) { return !!(l.dueFrom && !l.dueFrom.same); }
function tier(l, today) {
  if (l.due && !borrowed(l) && l.status === 'overdue' &&
      (l.overdueDays <= 3 || l.type === 'unanswered_ask')) return 1;
  if (l.due && (l.status === 'due_today' || (today && l.due > today && l.due <= plusDays(today, 3)))) return 2;
  if (l.type === 'unanswered_ask') return 3;
  if (l.status === 'overdue') return 4;
  return 5;
}
function rank(open, today) {
  return open.map(function (l, i) {
    var t = tier(l, today);
    return { l: l, i: i, t: t, d: t === 2 ? String(l.due) : '', w: l.type === 'unanswered_ask' ? 0 : 1 };
  }).sort(function (a, b) {
    return a.t - b.t || (a.d < b.d ? -1 : a.d > b.d ? 1 : 0) || a.w - b.w || a.i - b.i;
  }).map(function (x) { return x.l; });
}

/* Number the items in the order the brief reads, and record which loop each number
 * refers to. Stamping `n` on the loop itself means the numbering and the recorded order
 * cannot drift apart — render just prints what this assigned. */
function digestOrder(open, today) {
  return rank(open, today).map(function (l, i) { l.n = i + 1; return loopKey(l); });
}

/* What the move is, rather than what the commitment said. "Chase Lena" is an
 * instruction; the sentence beside it is the evidence.
 *
 * The verb comes from the signal type, which is the only place it can honestly come
 * from. Where nobody is attributed there is no name to lead with — "Chase them" reads
 * correctly, but "them — I'm going to draft the onboarding doc" was a placeholder
 * printed where a name goes, so a promise of your own to nobody in particular says so. */
function move(l, nm) {
  var who = nm(l.who) || (l.rel ? l.rel.label : null);
  if (who && who.indexOf('@') > -1) who = callName(who, l, nm);
  var q = '"' + shortenBody(l.what, 60) + '"';
  if (l.type === 'unprepped_meeting') return 'Send an agenda — ' + l.subject;
  if (l.type === 'no_followup') return 'Send a recap to ' + (who || 'them');
  if (l.type === 'agreed_unscheduled') return 'Get it booked — ' + q;
  if (l.type === 'unanswered_ask') return 'Answer ' + (who || 'them') + ' — ' + q;
  if (l.owner === 'them') return 'Chase ' + (who || 'them') + ' — ' + q;
  if (l.owner === 'exec') {
    return 'Needs ' + (l.principal ? l.principal.label : 'the executive') + ' — ' + q;
  }
  return (who ? 'You owe ' + who + ' — ' : 'You promised — ') + q;
}

/* "paul.oyelaran@meridianhealth.com" → "Paul". Wrong sometimes, and a note that opens
 * with the wrong name is worse than one that opens with none — so role addresses and
 * anything too short to be a name get no greeting rather than a guess. */
var ROLE = /^(info|team|hello|hi|no-?reply|notifications?|support|sales|hr|admin|billing|help|contact|office|accounts|legal|press|careers|jobs)$/i;

function firstName(addr) {
  var local = String(addr || '').split('@')[0];
  if (!local || ROLE.test(local)) return null;
  var first = local.split(/[._+-]/)[0];
  if (first.length < 2 || /\d/.test(first)) return null;
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

/* People by the name they go by. The display name a chat message carries beats one
 * guessed off an address, and the address stays the fallback. Two people who share a
 * first name both keep their addresses — a digest that tells you to chase "Sam" when
 * there are two is wrong in the way that costs the most. */
function nameBook(messages, items) {
  var named = {}, addrs = {}, holders = {};
  (messages || []).forEach(function (m) {
    var a = m && m.from ? String(m.from).toLowerCase() : '';
    if (a && m.fromName && !named[a]) named[a] = String(m.fromName).trim().split(/\s+/)[0];
  });
  items.forEach(function (l) {
    [l.who, l.closedByWho, l.dueFrom && l.dueFrom.from].forEach(function (a) {
      if (a && String(a).indexOf('@') > -1) addrs[String(a).toLowerCase()] = 1;
    });
  });
  Object.keys(addrs).forEach(function (a) {
    if (!named[a]) named[a] = firstName(a);
    var n = named[a] && named[a].toLowerCase();
    if (n) (holders[n] = holders[n] || {})[a] = 1;
  });
  var book = function (who) {
    if (!who) return null;
    var a = String(who).toLowerCase();
    if (a.indexOf('@') < 0) return String(who);       // already a name: "Sarah", "you"
    var n = named[a];
    return n && Object.keys(holders[n.toLowerCase()] || {}).length === 1 ? n : String(who);
  };
  /* Two people who share a first name. The book hands back the full address for each, and the short forms below reduced that to the
   * part before the @ — "Chase sam" for both Sams — so the one thing the address was kept for was thrown away. */
  book.collides = function (who) {
    var a = String(who || '').toLowerCase(), n = named[a];
    return !!n && Object.keys(holders[n.toLowerCase()] || {}).length > 1;
  };
  return book;
}

/* Someone with no usable first name, in a word. The company for a role address — "People
 * team" for hr@ — and otherwise the part before the @: "Chase j.mercer" says who, where
 * "Chase Partner" reads as a person called Partner. The full address is in the details
 * either way. */
function callName(addr, l, nm) {
  if (nm && nm.collides && nm.collides(addr)) return String(addr);   // two of the same first name: the address is the name
  var local = String(addr).split('@')[0];
  return ROLE.test(local) && l.rel && String(addr).toLowerCase() === String(l.who || '').toLowerCase()
    ? l.rel.label : local;
}

/* Who said it, and what. Every item is a sentence somebody wrote, quoted as written —
 * that is what lets a reader check the list against the conversation in seconds. A
 * meeting signal is the exception: nothing was said, so there is nothing to quote. */
var QUIET = { unprepped_meeting: 1, no_followup: 1 };
function saidByThem(l) { var t = l.openType || l.type; return t === 'owed_to_us' || t === 'unanswered_ask'; }
function lead(l, nm) {
  var type = l.openType || l.type;
  if (QUIET[type]) return l.what;
  var q = '"' + l.what + '"';
  if (type === 'awaiting_reply') return 'You asked: ' + q;
  if (type === 'unanswered_ask') return (nm(l.who) || 'They') + ' asked: ' + q;
  if (type === 'owed_to_us') return (nm(l.who) || 'They') + ': ' + q;
  return 'You: ' + q;
}

/* One line for the brief's second tier: who, and enough of the sentence to recognise it.
 * The person goes in the line because there is no evidence line under it to carry them. */
function compact(l, nm) {
  var type = l.openType || l.type, who = nm(l.who);
  if (who && who.indexOf('@') > -1) who = callName(who, l, nm);
  var q = '"' + shortenBody(l.what, 54) + '"';
  if (QUIET[type]) return shortenBody(l.what + ' — ' + l.subject, 64);
  if (type === 'awaiting_reply') return 'You asked' + (who ? ' ' + who : '') + ': ' + q;
  if (type === 'unanswered_ask') return (who || 'They') + ' asked: ' + q;
  if (type === 'owed_to_us') return (who || 'They') + ': ' + q;
  if (l.owner === 'them') return 'Chase ' + (who || 'them') + ': ' + q;
  if (l.owner === 'exec') return 'Needs ' + (l.principal ? l.principal.label : 'the executive') + ': ' + q;
  return (who ? 'You owe ' + who + ': ' : 'You: ') + q;
}

/* Why it believes the date. A deadline the sentence states needs no note; one it
 * borrowed does — "date from Lena's 'by Tuesday'" — or the reader cannot tell a real
 * deadline from the detector's guess.
 *
 * ponytail: the phrase is picked out by its own small pattern, not by parseDue, so a
 * wording parseDue resolves and this does not falls back to the sentence, shortened. */
var DUE_WORDS = /\b(?:(?:by|before|on|until|due)\s+)?(?:(?:the\s+)?end of (?:the\s+)?(?:day|week)|eod|eow|today|tomorrow|this week|next week|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?|the\s+\d{1,2}(?:st|nd|rd|th))\b/i;
function duePhrase(s) { var m = String(s).match(DUE_WORDS); return m ? m[0] : shortenBody(s, 40); }
function evidence(l, nm) {
  var out = [];
  if (l.dueFrom) {
    var from = nm(l.dueFrom.from);
    if (from && from.indexOf('@') > -1) from = callName(l.dueFrom.from, l, nm);
    out.push(l.dueFrom.same
      ? '"' + shortenBody(l.dueFrom.text, 40).replace(/[.!]$/, '') + '"'
      : 'date from ' + (from || 'them') + '\'s "' + duePhrase(l.dueFrom.text) + '"');
  }
  if ((l.openType || l.type) === 'agreed_unscheduled') out.push('agreed, not yet booked');
  return out;
}

/* The line under each item: how long it has sat, whose it is, who it is with, where it
 * was said and when, and the evidence. NEW only when it tells you something — on a first
 * run everything is new, and a tag on every line is a tag on none. */
function meta(l, nm, ctx) {
  var parts = [];
  var tracked = ctx.mixed && l.isNew ? 'NEW' : !l.isNew && l.trackedDays > 0 ? l.trackedDays + 'd on the list' : null;
  if (tracked) parts.push(tracked);
  // With several principals the heading cannot name one, so each item does.
  if (ctx.many && l.principal) parts.push('for ' + l.principal.label);
  // The person, unless they are already named as the one who said it.
  if (!saidByThem(l) && nm(l.who)) parts.push(nm(l.who));
  if (l.rel) parts.push(l.rel.label);
  parts.push(l.subject + (ctx.slack && l.threadId && l.threadId !== l.subject ? ', in a thread' : ''));
  if (l.said) parts.push(dayLabel(l.said, ctx.today));
  return parts.concat(evidence(l, nm)).join(' · ');
}

/* The note to send, where sending a note is the move.
 *
 * This is the step between reading the list and the list changing. Without it an item
 * only leaves when a message happens to appear — so anything handled by phone, or done
 * quietly, nags forever. The alternative fix is a "done" button, and that is worse: it
 * bypasses closure detection instead of feeding it. Paste this, send it, and the next
 * run sees your message and closes the loop by itself.
 *
 * Not every item gets one. A promise of your own that is not yet late needs doing, not
 * announcing, and an agenda needs writing rather than mentioning — offering a draft
 * there would be suggesting a message instead of the work.
 */
function draft(l) {
  var late = l.status === 'overdue' || l.status === 'due_today';
  /* The type says who wrote the message; the owner says who owes. "Dana will review the
   * deck", typed by you, is owed_by_us and Dana's to deliver — so the note is a chase, not
   * "I still owe you this" addressed to the person who owes it. */
  var type = l.type === 'owed_by_us' && l.owner === 'them' ? 'owed_to_us' : l.type;
  var body = {
    /* Kept short enough to fit one line of the digest without wrapping, which is also
     * about the length anyone actually sends. A draft you have to edit down is one you
     * rewrite instead of pasting. */
    owed_by_us: late ? 'I still owe you this — sending it today, sorry for the lag.' : null,
    owed_to_us: late
      ? 'checking in on this — anything holding it up your end?'
      : 'just confirming this is still on track?',
    unanswered_ask: 'sorry for the slow reply — coming back to you today.',
    awaiting_reply: 'bumping this one — any thoughts when you get a moment?',
    agreed_unscheduled: 'shall I put some time in the diary for this?',
    no_followup: 'thanks for the time — recapping what we agreed below.',
    unprepped_meeting: null
  }[type];
  if (!body) return null;
  var name = firstName(l.who);
  // With no greeting the body has to start a sentence rather than continue one.
  return name ? 'Hi ' + name + ' — ' + body : body.charAt(0).toUpperCase() + body.slice(1);
}

/* The status column. An undated question says when it was asked — "asked Mon" is how
 * anyone would put it, where "no date" describes the detector's view of it. */
function when(l, today) {
  if (!l.due) {
    if (l.ageDays > 6) return 'quiet ' + l.ageDays + 'd';
    var asked = l.type === 'awaiting_reply' || l.type === 'unanswered_ask';
    return asked && l.said ? 'asked ' + dayLabel(l.said, today) : 'no date';
  }
  return l.status === 'overdue' ? l.overdueDays + 'd late'
    : l.status === 'due_today' ? 'today' : dayLabel(l.due, today);
}

/* Number, status, text — the status in a column of its own, so lateness is read down
 * one edge of the list. The number leads because it is what a reply quotes back. */
var IND = '               ';
function row(n, status, text) {
  return (n ? (n < 10 ? ' ' + n : '' + n) : '  ') + '  ' + pad(status, 9) + '  ' + text;
}

/* Everything both parts need, worked out once. */
function prep(b) {
  var r = b.result, open = r.open, read = b.read || {};
  var ranked = rank(open, b.today);
  var s = {
    b: b, r: r, open: open, read: read, today: b.today, ranked: ranked,
    nm: nameBook(b.messages, open.concat(r.closed || [])),
    ctx: { today: b.today, slack: b.source === 'slack', many: (b.principals || []).length > 1,
           mixed: !!(b.ledger && b.ledger.fresh > 0 && b.ledger.fresh < open.length) },
    /* Conversations were handed over and not one message came back out of them.
     *
     * "Nothing outstanding. Genuinely" is an assertion of confidence, and this is the
     * one case where it is certainly false: the reader is being told the list is empty
     * by something that could not read the input. The likeliest cause is the
     * connector's display format moving — src/slack.js parses a presentation format
     * nobody documents or promises to keep — and that failure is total and silent, so
     * every channel comes back empty at once and the digest looks like a quiet week. */
    blind: !b.messages.length && read.threads > 0 && read.confirmedEmpty !== read.threads,
    /* Or nothing was handed over at all, or scope skipped all of it. A run that read no
     * conversation cannot say the list is empty either; `threads` is a number only on the
     * Slack path, so a mailbox digest never lands here. */
    unread0: !b.messages.length && read.threads === 0
  };
  s.top = ranked.slice(0, TODAY_N);
  s.also = ranked.slice(TODAY_N, TODAY_N + ALSO_N);
  s.spot = !!(b.spotCheck && b.spotCheck.length);
  s.brief = b.replyKey === 'short';
  return s;
}

/* Everything that changes how far the list can be trusted. In full in the details; the
 * brief carries a count, because a caveat nobody sees is not a caveat, and a paragraph of
 * them above the list is the report the brief exists to replace. */
function warnings(s) {
  var b = s.b, read = s.read, out = [];
  /* The earlier digest could not be found, so the corrections typed under it were not read. Said outright: a run that
   * cannot tell a first run from a search that gave out would otherwise look like one. */
  /* A reply that cannot be tied to the digest it answers applies no correction: guessing rejects the wrong item. */
  if (b.unmatchedReplies) {
    out.push('NOT APPLIED — a reply could not be matched to a digest (its thread has no reference, or the digest it answers was not read). Reply again under the digest you meant.');
  }
  /* A correction on an older record that nobody's name is on: kept apart, applied to no one. */
  (b.ownerUnknown || []).slice(0, 3).forEach(function (u) {
    out.push(u.people >= 2
      ? 'NOT MATCHED — an older tracking record matches commitments from ' + u.people + ' different people, and its owner is unknown. Any earlier correction was applied to none of them. Reply to the current digest to correct the one you meant.'
      : 'NOT CONFIRMED — an older tracking record has no recorded owner, so it was kept separately. Any earlier correction was not applied to the current commitment. Reply to the current digest if that correction still applies.');
  });
  if (b.inertReplies) {
    out.push('NOT APPLIED — this reply refers to an older tracking record whose owner cannot be confirmed. Reply under the current digest to correct the item you mean.');
  }
  if (b.dmUnreadable) {
    out.push('CORRECTIONS NOT CHECKED — your DM read could not be parsed, so corrections typed since the last digest were not read.');
  }
  if (b.dmLookup) {
    out.push('CORRECTIONS NOT CHECKED — the earlier digest could not be located within the available DM history' +
      (b.dmLookup === 'cannot_page' ? ' (this connector cannot page it)' : '') + '. Earlier corrections may not have been reapplied.');
  }
  /* The calendar response could not be read at all. Two of the seven signals live in the
   * gap between messages and meetings, so both are off for this run — and "0 meetings"
   * would otherwise read as a quiet diary. */
  if (read.calendarError) {
    out.push('CALENDAR NOT READ — ' + (read.calendarWhy || 'the calendar response could not be parsed') + ', so unprepped' +
      ' meetings and unbooked calls were not checked this run.');
  }
  /* Replies under a digest this ledger did not produce — another setup posting into the
   * same DM, whose numbers mean another list. Not applied, and said once. */
  (s.b.foreignReplies || []).slice(0, 3).forEach(function (x) {
    out.push('NOT APPLIED — "' + String(x.text).slice(0, 40) + '" answers a digest this ledger' +
      ' did not produce (' + x.date + ', ' + (x.ref ? 'ref ' + x.ref : 'no ref') + ').' +
      ' Another setup may be posting into this DM.');
  });
  /* Rows from before a commitment's key named its channel can match more than one commitment. Each such record is
   * said once (it is then kept inert), and so is a reply that landed on one. */
  (s.b.legacyAmbiguous || []).forEach(function (a) {
    out.push('NOT MATCHED — an older tracking record matches ' + a.n + ' commitments (' + a.channels.join(', ') + '). ' +
      'They are tracked separately. Any earlier correction was applied to neither; reply to the current digest to correct the one you meant.');
  });
  for (var i = 0; i < (s.b.legacyReplies || 0); i++) {
    out.push('NOT APPLIED — your correction refers to an older item that now matches multiple commitments. ' +
      'Reply to the current digest to identify the one you meant.');
  }
  (read.orderSuspect || []).slice(0, 3).forEach(function (label) {
    out.push('ORDER — ' + label + ': message timestamps repeat or run out of order, which a' +
      ' genuine read does not do. A message body may contain text that looks like a message' +
      ' header, and would be read as a message from someone else. Check that read by hand.');
  });
  if (read.widenedStore) {
    out.push('PRIVACY — the run input asked to store message text, but the config says not to.' +
      ' The config wins; nothing was stored.');
  }
  (s.b.massReplies || []).slice(0, 3).forEach(function (x) {
    var what = x.kind === 'known' ? ' would mark ' + x.count + ' of ' + x.of + ' items as already known at once'
      : x.kind === 'together' ? ' would bring rejections under this digest to ' + x.count + ' of ' + x.of + ' items'
      : x.kind === 'marks' ? ' would mark ' + x.count + ' of ' + x.of + ' items at once (' + x.wrong + ' not real, ' + x.knew + ' already known)'
      : ' would reject ' + x.count + ' of ' + x.of + ' items at once';
    out.push('NOT APPLIED — "' + String(x.text).slice(0, 40) + '"' + what + ', which looks like something pasted into the DM rather than a correction.' +
      ' Reply with fewer numbers if you meant it.');
  });
  var heldMore = (s.b.massReplies || []).length - 3;
  if (heldMore > 0) out.push('+ ' + heldMore + (heldMore === 1 ? ' more reply was not applied because it looked like a paste.' : ' more replies were not applied because they looked like pastes.'));
  if (s.b.notReapplied) {
    out.push('NOT RE-APPLIED — ' + s.b.notReapplied + (s.b.notReapplied === 1 ? ' correction' : ' corrections') +
      ' from the earlier run today ' + (s.b.notReapplied === 1 ? 'was' : 'were') + ' not read again, so ' +
      (s.b.notReapplied === 1 ? 'that item is' : 'those items are') + ' listed again. Run again with the digest thread read.');
  }
  if (s.b.dmStartedToday) {
    out.push('DM READ — started at today\'s own digest, so corrections under the previous' +
      ' one were not read. Read from the last digest before today and run again.');
  }
  /* Handed over and empty. Only worth a line when some other channel did parse —
     when none did, the READ NOTHING line has already said it in stronger terms
     and naming all of them again is the same news twice. */
  if (!s.blind && (read.unread || []).length) {
    out.push('NOTHING READ IN ' + read.unread.slice(0, 6).join(', ') +
      ((read.unread.length > 6) ? ' and ' + (read.unread.length - 6) + ' more' : '') +
      ' — either nobody has posted there, or the read came back empty. Those look the' +
      ' same from here, and only one of them is fine.');
  }
  /* A conversation the parser refused. Its items are still tracked and were not checked against it. */
  (read.failed || []).forEach(function (label) {
    out.push('NOT READ — ' + label + ' could not be parsed. Its tracked items remain open but were not verified this run.');
  });
  /* Reads whose copied pagination evidence is missing, unrecognized, or partial.
   * This is source-specific: missing history in one channel cannot make another
   * channel's ledger rows uncertain. */
  (read.shortRead || []).slice(0, 4).forEach(function (x) {
    out.push('INCOMPLETE — ' + x.channel + (x.reason
      ? ': ' + x.reason + '; completion cannot be verified from missing items.'
      : ' was only read back to ' + x.from + ', not ' + (read.windowStart || 'the start of the window') +
        '. Coverage is uncertain; completion cannot be verified from missing items.'));
  });
  if (!(read.shortRead || []).length && read.capped) {
    out.push('INCOMPLETE — stopped at the ' + (read.cap || 'read') + ' limit. The oldest of it was ' +
      'not read, which is where overdue items live.');
  }
  /* Replies live behind a separate fetch, so a promise made inside a thread is simply
   * absent rather than wrong. A list that quietly omits things is worse than one that
   * says what it missed. */
  if (read.unfetchedThreads) {
    out.push('INCOMPLETE — ' + read.unfetchedThreads +
      (read.unfetchedThreads === 1 ? ' thread had replies that were not read.'
                                   : ' threads had replies that were not read.') +
      ' Anything promised inside them is missing from this list.');
  }
  /* A signal with no evidence to reason about must say so. Chat gives a channel
   * roster where mail gives a recipient list, so "did a recap go out" is a question
   * this source cannot answer — and a silent nothing there reads identically to a
   * week where every meeting was followed up on. */
  if (b.dark && b.dark.no_followup) {
    out.push('NOT CHECKED — ' + b.dark.no_followup +
      (b.dark.no_followup === 1 ? ' past meeting was not checked' : ' past meetings were not checked') +
      ' for a follow-up. Recaps go out by mail and this run only read chat, so there is' +
      ' nothing here to tell a sent recap from an unsent one.');
  }
  return out;
}

/* The counts: how much is late, how much lands soon, how much there is — and what
 * changed since the last run, because the rest is the same list it was and a reader who
 * knows that will not read it again. */
function counts(s) {
  var open = s.open, today = s.today, b = s.b, out = [];
  var t = utc(today), toFri = isNaN(t) ? 0 : (5 - t.getUTCDay() + 7) % 7;
  var fri = toFri ? plusDays(today, toFri) : null;
  var over = open.filter(function (l) { return l.status === 'overdue'; }).length;
  var dueNow = open.filter(function (l) { return l.status === 'due_today'; }).length;
  var soon = fri ? open.filter(function (l) {
    return l.due && l.status !== 'overdue' && l.status !== 'due_today' && l.due > today && l.due <= fri;
  }).length : 0;
  if (over) out.push(over + ' overdue');
  if (dueNow) out.push(dueNow + ' due today');
  if (soon) out.push(soon + ' due by Fri');
  out.push(open.length + ' open');
  if (b.ledger) {
    if (s.ctx.mixed) out.push(b.ledger.fresh + ' new');
    if (b.ledger.gone.length) out.push(b.ledger.gone.length + ' cleared');
    if (b.ledger.unknown && b.ledger.unknown.length) out.push(b.ledger.unknown.length + ' not verified');
    if (b.ledger.aged && b.ledger.aged.length) out.push(b.ledger.aged.length + ' aged out');
    if (b.ledger.suppressed) out.push(b.ledger.suppressed + ' hidden as wrong');
  }
  return out.join(' · ');
}

/* The brief — the message itself. What do I need to do. */
/* The item numbers this digest actually prints: the brief's TODAY and ALSO OPEN, and the head of each pile in the details. Said about a restored
 * item only when it is in here. */
function shownNumbers(s) {
  var shown = {}, perPile = s.b.listCap === undefined ? 0 : s.b.listCap;
  s.top.concat(s.also).forEach(function (l) { shown[l.n] = 1; });
  OWNER_ORDER.forEach(function (key) {
    var items = s.ranked.filter(function (l) { return l.owner === key; });
    (perPile ? items.slice(0, perPile) : items).forEach(function (l) { shown[l.n] = 1; });
  });
  return shown;
}

function renderBrief(s) {
  var L = [], p = function (x) { L.push(x == null ? '' : x); };
  var b = s.b, nm = s.nm, today = s.today;
  var t0 = utc(today);
  p('OPEN LOOPS — for ' + today + (isNaN(t0) ? '' : ' · ' + DOW[t0.getUTCDay()]) +
    (b.ref ? ' · ref ' + b.ref : ''));
  /* An empty list from a read that did not finish is not a clear list. Said in the brief itself, where the reader looks,
   * not only in a warning count below it. */
  var rd = s.read, readShort = !s.open.length && !s.blind && !s.unread0 &&
    !!((rd.shortRead || []).length || rd.capped || (rd.failed || []).length || rd.unfetchedThreads || (rd.unread || []).length || rd.calendarError);
  p(counts(s) + (readShort ? ' · read incomplete' : ''));
  if (b.gapLine) p(b.gapLine);
  if (s.blind) {
    p('READ NOTHING — ' + s.read.threads + ' conversation' + (s.read.threads === 1 ? ' was' : 's were') +
      ' handed over and no message could be parsed out of any of them. This does not' +
      ' establish that the day was quiet. Until it is fixed this digest can say nothing about what is' +
      ' outstanding, so treat the empty list below as unknown rather than clear.');
  } else if (s.unread0) {
    p('READ NOTHING — ' + (s.read.skipped ? s.read.skipped + ' conversation' + (s.read.skipped === 1 ? ' was' : 's were') +
      ' skipped by your channel settings and none was read.' : 'no conversation was handed over to read.') +
      ' This does not establish that the day was quiet. Treat the empty list below as unknown rather than clear.');
  } else if (!s.open.length) {
    var unverified = ((b.ledger && b.ledger.unknown) || []).length;
    p(readShort ? 'Nothing found in what was read — but the read was INCOMPLETE. Do not treat this as clear.'
      : unverified ? 'Nothing found in what was read — but ' + unverified + (unverified === 1 ? ' item' : ' items') + ' could not be verified. Do not treat this as clear.'
      : headline(s.open, b.source));
  }
  /* Say the reply landed. Correcting something and seeing no acknowledgement is how
   * a reader learns the correction does not matter, and then they stop sending them. */
  if (b.marked) {
    /* Split by what the mark does. "k" keeps the item listed, and calling it dropped told
     * the reader an item had gone that was still there. */
    var took = [];
    var wrong = b.markedWrong != null ? b.markedWrong : b.marked, knew = b.markedKnew || 0;
    /* A reply that used a range says which, so the reader sees what the range was taken to mean. */
    var span = function (rs) { return rs && rs.length ? ' (' + rs.map(function (r) { return r[0] + '–' + r[1]; }).join(', ') + ')' : ''; };
    if (wrong) took.push(wrong + ' marked not real' + span(b.markedRanges && b.markedRanges.wrong) + ', dropped for good');
    if (knew) took.push(knew + ' marked already known' + span(b.markedRanges && b.markedRanges.knew));
    p('Took your last reply — ' + took.join(' · ') + '.');
  }
  /* A reply whose text changed since a run read it is read again. Said, because an edit cannot take back what the earlier version marked, and a
   * reader who edited "2" into "3" would otherwise expect item 2 back. */
  (b.editedReplies || []).slice(0, 3).forEach(function (t) {
    p('Read your edited reply "' + String(t).slice(0, 40) + '" again. An edit adds to what the earlier version marked; it does not undo it.');
  });
  /* A reply that named an item number but did not lead with it. Not acted on — "call
   * Dana at 3" is a note, and the self-DM is where notes live — but never silently, or
   * somebody retypes the same correction all week wondering why the item will not go
   * away. In the brief, because the reader is the one who typed it. */
  (b.ignoredReplies || []).slice(0, 3).forEach(function (line) {
    p('NOT READ AS A CORRECTION — "' + String(line).slice(0, 56) +
      '". Reply with just the number, like "3", to reject one.');
  });
  /* Rejected items put back, or not (src/restore.js). Said until a digest that carried it is known to have arrived. */
  if (b.restoreDamaged) p('RESTORE REQUESTS NOT PROCESSED — restores.json could not be read, so no queued restore was applied. The file was preserved. Ask your assistant to inspect it.');
  var shownN = (b.restoreNotes || []).length ? shownNumbers(s) : {};
  (b.restoreNotes || []).slice(0, 4).forEach(function (x) {
    var seen = x.firstSeen ? ' (first seen ' + MONTH[+x.firstSeen.slice(5, 7) - 1] + ' ' + (+x.firstSeen.slice(8, 10)) + ')' : '';
    if (x.kind === 'refused') {
      p('NOT RESTORED — ' + x.ref + ' ' + ({
        not_tracked: 'is no longer tracked, so its original age cannot be recovered. If it is still outstanding it may be detected again as new, with a new age.',
        not_rejected: 'is not currently rejected, so there is nothing to restore.',
        ambiguous_prefix: 'is the start of more than one reference. Use more characters.',
        set_aside: 'was set aside because the item could not be tied to one person, so it cannot be restored. If it is still outstanding it may be detected again as new, with a new age.',
        unknown_ref: 'is not a reference this ledger knows. Ask for the list of rejected items and use a reference from it.'
      }[x.reason] || 'could not be restored.'));
      return;
    }
    var lead = x.repeat ? 'Restored earlier — the digest that said so may not have reached you. ' : '';
    if (x.aside) {
      var shownMatches = x.matches.filter(function (n) { return shownN[n]; }), more = x.matches.length - shownMatches.length;
      var numbers = function (ns) { return ns.length === 1 ? 'item ' + ns[0] : 'items ' + ns.slice(0, -1).join(', ') + ' and ' + ns[ns.length - 1]; };
      var tail = !x.matches.length ? 'Nothing for this commitment is listed today. That does not mean it is resolved.'
        : !shownMatches.length ? 'The same commitment has ' + x.matches.length + ' matching ' + (x.matches.length === 1 ? 'item' : 'items') + ', not shown in this digest.'
        : 'The same commitment is listed below as matching ' + numbers(shownMatches) + (more ? ', and ' + more + ' more not shown in this digest' : '') + '.';
      p(x.repeat ? lead + 'The record' + seen + ' could not be tied to one person and was set aside. ' + tail
                 : 'Restore applied to its record' + seen + ', but the record could not be tied to one person, so it was set aside. ' + tail);
    }
    else if (x.superseded) p(lead + 'You restored an item and then rejected it again, so it stays hidden.');
    else if (x.n && !shownN[x.n]) p(x.repeat ? lead + 'It keeps its original age' + seen + ', but it is not shown in this digest. It remains tracked.' : 'Restore applied — it keeps its original age' + seen + ', but it is not shown in this digest. It remains tracked.');
    else if (x.n) p(x.repeat ? lead + 'It is back as item ' + x.n + ' and keeps its original age' + seen + '.' : 'Restored 1 item you had rejected — it is back as item ' + x.n + ' and keeps its original age' + seen + '.');
    else p(lead + 'Restore applied to its record' + seen + ', but the commitment is not in what was read today, so it is not listed. That does not mean it is resolved — it will be listed if it shows up in a read.');
  });
  if (b.restoreNotesMore > 0) p('+ ' + b.restoreNotesMore + (b.restoreNotesMore === 1 ? ' more restore note is' : ' more restore notes are') + ' not shown here. Ask your assistant to list your restore requests.');
  /* An older reply that refers to an item restored since: not applied again. An edited one, or one not known to be unchanged, is reported. */
  (b.fencedReplies || []).slice(0, 3).forEach(function (x) {
    p(x.edited ? 'NOT APPLIED — an edited reply refers to an item you restored: "' + String(x.text).slice(0, 40) + '". Send it again as a new reply if you want it rejected.'
               : 'NOT APPLIED — a reply from before you restored an item refers to it, and it may have been edited: "' + String(x.text).slice(0, 40) + '". Send it again as a new reply if you want it rejected.');
  });
  /* Lines that look like a correction and could not be read as one: "all", "1/3", a range that is reversed or runs past the list. Nothing on
   * such a line was applied, and the reader is told, so they do not wait for a change that was never made. */
  if ((b.unreadReplies || []).length > 3) p('+ ' + ((b.unreadReplies || []).length - 3) + ((b.unreadReplies || []).length - 3 === 1 ? ' more reply was' : ' more replies were') + ' not read as corrections.');
  (b.unreadReplies || []).slice(0, 3).forEach(function (line) {
    // An answer to the spot check that names no entry of the sample: nothing on it was applied, and the way to answer is shown.
    var asMiss = (b.unreadMissReplies || []).indexOf(line) > -1;
    p('NOT READ AS A CORRECTION — "' + String(line).slice(0, 56) + '".' + (asMiss || (b.unreadRangeReplies || []).indexOf(line) > -1 ? ' Nothing on that line was applied.' : '') +
      (asMiss ? ' To report a message the spot check missed, reply "miss" with its letter, like "miss b".'
              : ' Reply with the numbers that are not real, like "3 7", or a range like "1-3".'));
  });
  var w = warnings(s).length;
  if (w) p(w + (w === 1 ? ' read warning' : ' read warnings') + ' — in the thread.');

  if (s.top.length) {
    p('');
    p('TODAY — highest priority');
    s.top.forEach(function (l) {
      p(row(l.n, when(l, today), move(l, nm)));
      p(IND + meta(l, nm, s.ctx));
    });
  }

  var due = (b.briefs || []).filter(function (x) { return x.prepDue; });
  if (due.length) {
    p('');
    p('NEEDS TO GO OUT TODAY');
    due.forEach(function (x) {
      p('  ' + (x.prepLate ? '[LATE] ' : '') + x.title + ' — ' +
        (x.inDays === 0 ? 'today' : x.inDays === 1 ? 'tomorrow' : 'in ' + x.inDays + ' days') +
        ', no agenda' + (x.attendees.length ? ' (' + x.attendees[0] + ')' : ''));
    });
  }

  if (s.also.length) {
    p('');
    p('ALSO OPEN — most pressing first');
    s.also.forEach(function (l) { p(row(l.n, when(l, today), compact(l, nm))); });
  }
  /* The way down. Counted, never a silent trim — "and 9 more" tells a reader the brief
   * is bounded, where a list that simply ends looks complete. */
  var rest = s.open.length - s.top.length - s.also.length, parts = [];
  if (rest > 0) parts.push(rest + ' more');
  if (s.r.closed.length) parts.push(s.r.closed.length + ' closed');
  if (s.spot) parts.push("today's spot check");
  if (s.open.length || parts.length) {
    p('    ' + (parts.length
      ? '+ ' + (parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0]) + ' in the thread ↓'
      : 'Why each of these is here: in the thread ↓'));
  }

  p('');
  p('Reply  3 7 not real · k 1 4 already knew' + (s.spot ? ' · miss b answers the spot check' : ''));
  return L.join('\n');
}

/* The details — the thread reply. Why does it think so. Its first line must never read
 * as a digest header: the reply parser keys on that, and ignores this one by its own. */
function renderDetails(s) {
  var L = [], p = function (x) { L.push(x == null ? '' : x); };
  var b = s.b, r = s.r, nm = s.nm, today = s.today, read = s.read;
  var drafted = false;

  p('OPEN LOOPS DETAILS — for ' + today);
  p('Every open item with the sentence it came from, who said it, where, and why it is dated.');

  var w = warnings(s);
  if (w.length) { p(''); w.forEach(p); }
  /* A standing meeting that never carries an agenda is how that meeting is run, not a
   * fresh oversight every week. Suppressed rather than listed — but said out loud,
   * because a suppression nobody can see is indistinguishable from a rule that does
   * not work. */
  if (b.dark && b.dark.quietSeries) {
    p('');
    p('Not listed: ' + b.dark.quietSeries +
      (b.dark.quietSeries === 1 ? ' recurring meeting has' : ' recurring meetings have') +
      ' no agenda, and no occurrence of theirs ever has. Put one on any occurrence and' +
      ' the series starts being checked.');
  }
  p('');

  /* How many of each pile to actually print.
   *
   * Slack refuses a message over 4,000 characters, and a real mailbox goes far past
   * that: three Enron mailboxes rendered at 14,000, 29,000 and 29,000 characters — the
   * digest would not have been shortened, it would have failed to send, on somebody's
   * first day, with the runner correctly refusing to post half of one.
   *
   * The items are already ordered and the order is already trusted — it is what TODAY
   * selects on. So this takes the top of each pile and says out loud what it held back.
   * Off unless asked: the ceiling belongs to Slack, so the fitting is the Slack runner's
   * job, and a renderer that silently truncated by default would hide items from every
   * other caller too. Passing 0 or nothing prints everything. */
  var perPile = b.listCap === undefined ? 0 : b.listCap;
  OWNER_ORDER.forEach(function (key) {
    var items = s.ranked.filter(function (l) { return l.owner === key; });
    if (!items.length) return;
    // "Yours to handle" says what it is; the other two need their one line of why.
    p(ownerTitle(key, b.principals).toUpperCase() + ' (' + items.length + ')' +
      (key === 'you' ? '' : ' — ' + OWNER[key].note));
    var held = perPile ? items.length - perPile : 0;
    (perPile ? items.slice(0, perPile) : items).forEach(function (l) {
      p(row(l.n, when(l, today), lead(l, nm)));
      p(IND + meta(l, nm, s.ctx));
      if (l.weekendShift) p(IND + 'note: stated ' + l.due + ' is a weekend — last working day is ' + l.workDue);
      /* Late by the letter, normal for them. Chasing here is the thing that makes an
       * assistant look careless to the people it matters most with. */
      if (l.earlyForThem) {
        p(IND + 'note: they usually take ' + l.usualDays + 'd — ' + l.ageDays +
          'd in, so this is not late for them yet');
      }
      /* A note to send, for what is in TODAY — the items about to be acted on. Here
       * rather than in the brief: the brief says what to do, this says what you could
       * say. Paste it, send it, and the next run sees the message and closes the loop. */
      var note = s.top.indexOf(l) > -1 ? draft(l) : null;
      if (note) { p(IND + '→ ' + note); drafted = true; }
    });
    /* Never a silent trim. */
    if (held > 0) {
      p('      … and ' + held + ' more in this pile, ranked below these. ' +
        'They remain tracked but are not shown in this digest.');
    }
    p('');
  });

  /* Dropped off the list since the last run. The only good news in here, which is
   * reason enough to keep it. */
  var unknown = (b.ledger && b.ledger.unknown) || [];
  if (unknown.length) {
    p('NOT VERIFIED (' + unknown.length + ') — source coverage is incomplete or unknown; these remain in the ledger.');
    unknown.slice(0, perPile || 10).forEach(function (g) {
      p('  ' + (g.what || '(text not kept)') + (g.who ? '  — ' + g.who : ''));
    });
    if (unknown.length > (perPile || 10)) p('  … and ' + (unknown.length - (perPile || 10)) + ' more.');
    p('');
  }
  if (b.ledger && b.ledger.gone.length) {
    p('CLEARED SINCE THE LAST RUN (' + b.ledger.gone.length + ')');
    b.ledger.gone.forEach(function (g) {
      // Blank under storeText:false — say something rather than print an empty line.
      p('  ' + (g.what || '(text not kept)') + (g.who ? '  — ' + g.who : ''));
    });
    p('');
  }

  /* Not seen to close — only seen to leave the window. These were said before today's
   * read began, so their absence is no evidence of anything, and they must not share a
   * heading with the good news above. Listed once, so the reader can check them by hand;
   * the ledger will not raise them again. Bounded by the same knob as the piles, because
   * the first run after a long gap can age out a great many at once. */
  var aged = (b.ledger && b.ledger.aged) || [];
  if (aged.length) {
    p('AGED OUT, NOT CLEARED (' + aged.length + ') — said more than ' +
      (read.windowDays ? read.windowDays + ' days' : 'a read window') +
      ' ago, so this run could not see whether they closed. Check these by hand:');
    var agedShown = b.listCap ? aged.slice(0, b.listCap) : aged;
    agedShown.forEach(function (g) {
      p('  ' + (g.what || '(text not kept)') + (g.who ? '  — ' + g.who : ''));
    });
    if (agedShown.length < aged.length) p('  … and ' + (aged.length - agedShown.length) + ' more.');
    p('');
  }

  /* What closed, and what closed it. The closing message is the evidence — a list that
   * says only "closed" asks to be taken on trust, which is what the rest of it avoids. */
  if (r.closed.length) {
    p('CLOSED ITSELF (' + r.closed.length + ')');
    r.closed.slice(0, perPile || 10).forEach(function (l) {
      p('    ' + lead(l, nm));
      if (l.closedBy) {
        p('      closed ' + dayLabel(l.closedOn, today) + (l.closedByWho
          ? ' by ' + nm(l.closedByWho) + ': "' + l.closedBy + '"'
          : ': ' + l.closedBy));
      }
    });
    if (r.closed.length > (perPile || 10)) p('    … and ' + (r.closed.length - (perPile || 10)) + ' more.');
    p('');
  }

  // The boundary everything above is judged inside.
  p('Read ' + b.messages.length + ' messages' +
    (read.threads ? ' across ' + read.threads + (b.source === 'slack' ? ' conversations' : ' threads') : '') +
    ' and ' + b.events.length + ' meetings' +
    (read.windowDays ? ', going back ' + read.windowDays + ' days.' : '.') +
    // Deliberately out of scope, which is different from missed — say which.
    (read.skipped ? ' ' + read.skipped + ' left out of scope on purpose.' : ''));
  if (drafted) p('Drafts only — nothing here has been sent. Verify before acting on any of it.');

  /* How to answer it, in full until the reader has answered once — that paragraph is
   * what teaches the loop, and the loop is the only way this learns anything. After that
   * the key on the brief is enough. */
  if (!s.brief) {
    p('');
    p("Anything here that isn't real? Reply with just its number — \"3 7\" — and those");
    p('stop coming back. That reply is the only record of what this gets wrong.');
    p('Already knew about one? Put it on a line starting with k — "k 1 4". It stays on');
    p('the list; it just stops counting as something this told you.');
    p('Reply here in the thread or under the digest; both are read.');
  }

  /* The only question in here that can say anything about what was missed. Everything
   * else asks about things that appeared, and a miss produces nothing to reject. */
  if (s.spot) {
    p('');
    p('SPOT CHECK — it found nothing in these. Did it miss something?');
    b.spotCheck.forEach(function (m, i) {
      p('  ' + String.fromCharCode(97 + i) + '  ' + pad(shortenBody(m.body, 60), 62) + (m.subject || ''));
    });
    if (!s.brief) {
      p('Reply "miss b d" for any that did contain a commitment, or "miss" on its own');
      p('if none did. Saying none is what makes the rest of it evidence.');
    }
  }

  if (b.recall) {
    p('');
    p('Recall so far: about ' + b.recall.rate + '% — ' + b.recall.missed +
      ' misses found in ' + b.recall.checked + ' messages spot-checked.');
  }

  /* Anything the tool decided for itself is announced the run it happens and listed
   * in every run after. A rule that changes behaviour and is not on the page is the
   * one that makes a tool unpredictable — the change itself is fine. */
  if (b.learnedNow && b.learnedNow.length) {
    p('');
    p('LEARNED — these will not be raised again:');
    b.learnedNow.forEach(function (m) {
      p('  "' + m.phrase + '" — rejected ' + m.count + ' times, kept none');
    });
    p('Wrong about any of them? Add it to `unmute` and it comes straight back.');
  }

  /* Below the auto bar, so proposed rather than applied. */
  if (b.mutes && b.mutes.length) {
    p('');
    p('These turn up in things you rejected and in nothing you kept:');
    b.mutes.forEach(function (m) {
      p('  "' + m.phrase + '" — rejected ' + m.count + ' times');
    });
    p('Add any of them to `mute` and they stop being raised at all.');
  }

  if (b.muted) {
    p('');
    p(b.muted + (b.muted === 1 ? ' item was' : ' items were') + ' muted by phrase before this list was built.');
  }

  // Standing state that shapes every list, so it stays visible rather than implied.
  if (b.learnedAll && b.learnedAll.length) {
    p('Currently muting on its own: ' +
      b.learnedAll.map(function (m) { return '"' + m.phrase + '"'; }).join(', ') + '.');
  }
  if (b.ledgerUrl) p('Ledger: ' + b.ledgerUrl);
  return L.join('\n');
}

/* Each part is posted inside one code fence, so a run of three backticks anywhere in it ends the block early and the rest of the message renders as plain text: a commitment
 * that quotes one ("I will send ``` contract tomorrow"), a name, a title. A zero-width space between the backticks of such a run leaves it looking the same and stops it
 * closing anything. Only what is rendered changes: the sentences in the ledger, and the connector's text, are not touched. */
function fenceSafe(s) {
  return String(s).replace(/`{3,}/g, function (run) { return run.split('').join(String.fromCharCode(0x200b)); });
}

/* Both parts, split by SPLIT: the brief is the message, the details go in its thread. */
function render(b) {
  var s = prep(b);
  return fenceSafe(renderBrief(s) + '\n\n' + SPLIT + '\n\n' + renderDetails(s));
}

if (typeof module !== 'undefined') {
  module.exports = { fenceSafe: fenceSafe, render: render, headline: headline, digestOrder: digestOrder, rank: rank,
                     ownerTitle: ownerTitle, draft: draft, firstName: firstName, nameBook: nameBook,
                     OWNER_ORDER: OWNER_ORDER, SPLIT: SPLIT };
}
