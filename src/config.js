/* Settings, kept apart from the run.
 *
 * These two things had been travelling together in one JSON file, and they are not the
 * same kind of thing at all. Who you are, who you support and which channels may be
 * read are stable — written once, edited rarely, worth keeping in version control or a
 * dotfile. The conversations fetched this morning are none of those things.
 *
 * Mixing them meant there was nowhere for a person to *put* their setup: every setting
 * had to be re-supplied by whoever assembled the input, which works when the assembler
 * is a human writing JSON by hand and does not work at all for anybody else.
 *
 * Everything here has a default that does something sensible, so a config file with a
 * single line in it is a valid config file. The only setting with no useful default is
 * `you` — without an address there is no way to tell an inbound message from an
 * outbound one, and every signal in the detector depends on that distinction.
 */

var DEFAULTS = {
  you: null,                  // required: the address messages are outbound from
  supporting: [],             // who you support. [] means nobody — you read your own work

  // Slack
  selfDm: null,               // the channel the digest is posted to and read back from
  channels: { include: [], exclude: [] },   // include is an allowlist; exclude wins
  lookbackDays: 21,           // how far back to read. A trade, not a knob — see SLACK.md

  // Calendar. Two of the seven signals need one; without it they cannot fire, and
  // "agreed but not booked" can never be settled either.
  calendarId: 'primary',
  useCalendar: true,

  // What it has learned and what you have told it
  mute: [],                   // phrases never worth raising
  unmute: [],                 // overrides anything it muted on its own

  // The digest
  actionList: 5,              // moves spotlit under FIRST on a long list; a short one gets 1
  spotCheck: 5,               // messages sampled to ask what it missed. 0 turns it off
  replyKey: null,             // "short" or "long". Unset: long until the first reply

  // The ledger
  ledger: 'ledger.json',
  keepLedgerDays: 90,
  storeText: true,            // false keeps keys and verdicts but not the words

  tzOffset: 0                 // minutes from UTC, for turning Slack timestamps and calendar times into days, and for the digest's date when none is given
};

/* Later sources win. Config beats the built-in defaults; whatever the run supplies
 * beats config — which is what makes a one-off "just for today, look back 60 days"
 * possible without editing the file. */
function merge() {
  var out = {};
  Array.prototype.slice.call(arguments).forEach(function (src) {
    Object.keys(src || {}).forEach(function (k) {
      var v = src[k];
      if (v === undefined) return;
      // One level of nesting, which is all `channels` needs. A config format that
      // recurses is one nobody can predict the merge behaviour of.
      out[k] = (v && typeof v === 'object' && !Array.isArray(v))
        ? merge(out[k] || {}, v)
        : v;
    });
  });
  return out;
}

/* A missing config file is fine — the defaults are a working configuration for anyone
 * who passes their address on the run. A malformed one is not: silently falling back
 * to defaults would quietly read channels somebody had excluded. */
/* Every way the configuration can be unusable carries exit code 3, so the caller can tell it from a ledger (4) or a crash (1). */
function configError(msg) { var e = new Error(msg); e.exitCode = 3; return e; }

function loadConfig(fs, path) {
  if (!path) return {};
  var parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));   // Windows editors and PowerShell 5.1 add a byte-order mark
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw configError('Config at ' + path + ' could not be read (' + e.message +
      '). Fix it rather than deleting it — falling back to defaults would read ' +
      'channels you have excluded.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw configError('the config file must hold a JSON object, got ' + JSON.stringify(parsed));
  return parsed;
}

/* A scope rule that cannot be read as written must stop the run. Every way of getting one
 * wrong used to read MORE than was asked, silently: a list where an object belongs, a
 * misspelled key, a string where a list belongs. Scope is default-allow, so the mistake
 * that looks like it worked is the one that reads the channel you excluded. */
var SCOPE_KEYS = { include: 1, exclude: 1, only: 1 };
/* What a channel pattern may be: a name, or a name with one * at the end. Anything else used to be accepted and matched nothing,
 * so an exclude like "*-private" excluded nothing and the channel was read. */
function patternProblem(p) {
  if (p !== p.trim()) return 'has leading or trailing spaces';
  if (p.replace(/^#/, '') === '') return 'is empty';
  var star = p.indexOf('*');
  if (star > -1 && (star !== p.length - 1 || p.replace(/^#/, '') === '*')) {
    return 'is not supported — a * is only allowed at the end ("team-*")';
  }
  return null;
}
function scopeProblems(scope, label) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    return [label + ' must be an object like {"exclude": ["#name"]}, got ' + JSON.stringify(scope)];
  }
  var out = [];
  Object.keys(scope).forEach(function (k) {
    if (!SCOPE_KEYS[k]) out.push(label + ' has an unknown key "' + k + '" — only include, exclude and only do anything');
    else if (!Array.isArray(scope[k]) || !scope[k].every(function (x) { return typeof x === 'string'; })) {
      out.push(label + '.' + k + ' must be a list of channel names, got ' + JSON.stringify(scope[k]));
    } else {
      var nm = label.slice(-1) === '"' ? label.slice(0, -1) + '.' + k + '"' : label + '.' + k;
      scope[k].forEach(function (p) { var why = patternProblem(p); if (why) out.push(nm + ' entry "' + p + '" ' + why); });
    }
  });
  return out;
}

var topLevelScope = function (k) { return '"' + k + '" at the top level of the config does nothing — it belongs inside "channels": {"' + k + '": [...]}'; };

/* Everything wrong with the channel settings in a config file, in the words settings() uses: the "channels" object itself, however it is malformed, and scope
 * keys written at the top level where they do nothing. The status view reports these instead of crashing on them. */
function channelProblems(file) {
  var out = [];
  if (file && typeof file === 'object' && !Array.isArray(file)) {
    if (file.channels !== undefined) out = scopeProblems(file.channels, '"channels"');
    Object.keys(SCOPE_KEYS).forEach(function (k) { if (k in file) out.push(topLevelScope(k)); });
  }
  return out;
}

/* Files Open Loops writes beside the config. A ledger given any of these names would be rewritten by the tool that owns the name, and the
 * ledger's rows and verdicts would be gone: a run overwrote a ledger named status.staged.json with delivery metadata, and the status and
 * alerts tools did the same to one named status.json or alerts-baseline.json (adversarial review 2026-10-05). */
var RESERVED = ['status.json', 'status.staged.json', 'alerts.json', 'alerts-baseline.json', 'alerts-baseline.next.json', 'restores.json',
  'reports-outbox.json', 'reports-sent.log', 'example-draft.json'];

/* A path in the form that two spellings of the same file share: absolute, symlinks and short names resolved where the file or its folder exists,
 * and lower-case on Windows, where "Status.JSON" and "STATUS~1.JSON" are the same file. */
function canonical(fs, p) {
  var abs = require('path').resolve(p), path = require('path'), real = abs;
  try { real = fs.realpathSync.native(abs); }
  catch (e) { try { real = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs)); } catch (e2) { real = abs; } }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/* Where the ledger is. A relative path in the config means beside the config, the same as every other state file: it used to resolve against the
 * working directory, so the same config run from another folder silently started a new, empty ledger beside the wrong place. A path given on the
 * command line (`fromFlag`) is relative to where it was typed. Refuses a ledger that is the same file as the config or a state file. */
function ledgerFor(fs, value, configPath, fromFlag) {
  var path = require('path');
  var dir = configPath ? path.dirname(path.resolve(configPath)) : process.cwd();
  var abs = fromFlag ? path.resolve(value) : path.resolve(dir, value);
  var names = RESERVED.concat(configPath ? [path.basename(configPath)] : []);
  var mine = canonical(fs, abs);
  names.forEach(function (n) {
    if (mine === canonical(fs, path.join(dir, n))) {
      throw configError('Config is unusable: "ledger" (' + value + ') is the same file as the ' + n + ' file Open Loops also writes. Choose another ledger file name.');
    }
  });
  /* A relative ledger that used to be found in the working directory is not found beside the config: say so, rather than start an empty ledger and
   * drop every verdict in the old one. */
  if (!fromFlag && !path.isAbsolute(value) && !fs.existsSync(abs)) {
    var old = path.resolve(value);
    if (old !== abs && fs.existsSync(old)) {
      throw configError('Config is unusable: "ledger" (' + value + ') now means the file beside the config (' + dir + '), and there is none there, but there is one in the working directory (' +
        process.cwd() + '). Move it next to the config, or set "ledger" to its full path.');
    }
  }
  return abs;
}

/* The tools that write state files (status.js, alerts.js) run before the runner's own config check does — `status.js --begin` is the first step of a run —
 * so a ledger named like one of their files would already be overwritten when the check refused it. They call this first. A config that cannot be read
 * is that check's to report, not theirs. */
function guardState(fs, configPath) {
  var raw;
  try { raw = loadConfig(fs, configPath); } catch (e) { return; }
  ledgerFor(fs, typeof raw.ledger === 'string' && raw.ledger.trim() ? raw.ledger : DEFAULTS.ledger, configPath, false);
}

/* Everything the run needs, in one object, with the reasons a setup is unusable
 * reported together rather than one per attempt. */
function settings(fs, configPath, run) {
  var file = loadConfig(fs, configPath);
  var s = merge(DEFAULTS, file, run || {});
  var missing = scopeProblems(s.channels, '"channels"');
  Object.keys(SCOPE_KEYS).forEach(function (k) {
    if (k in file) missing.push(topLevelScope(k));
  });
  /* The shapes the rest of the run takes for granted. Every one of these used to pass --check-config and then crash the run partway. */
  ['mute', 'unmute'].forEach(function (k) {
    if (s[k] != null && !(Array.isArray(s[k]) && s[k].every(function (x) { return typeof x === 'string'; }))) missing.push('"' + k + '" must be a list of phrases, got ' + JSON.stringify(s[k]));
  });
  var days = s.lookbackDays;
  /* A day count: a number, 0 or more. Past about ten years the date arithmetic overflows and the run dies with "Invalid time value", so there is a ceiling. */
  var dayCount = function (v) { return (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && isFinite(Number(v)) && Number(v) >= 0; };
  if (days != null && !(dayCount(days) && Number(days) <= 3650)) {
    missing.push('"lookbackDays" must be a number of days from 0 to 3650 (0 reads without a window), got ' + JSON.stringify(days));
  }
  /* Retention: anything that is not a number of days used to compare false against every row, so the next run dropped the whole ledger. */
  if (s.keepLedgerDays != null && !dayCount(s.keepLedgerDays)) {
    missing.push('"keepLedgerDays" must be a number of days, 0 or more (0 keeps every row), got ' + JSON.stringify(s.keepLedgerDays));
  }
  if (!(typeof s.ledger === 'string' && s.ledger.trim() && s.ledger.indexOf(String.fromCharCode(0)) < 0 && s.ledger.length <= 4096)) missing.push('"ledger" must be a file path, got ' + JSON.stringify(s.ledger));
  if (!s.you) missing.push('"you" — the address messages are outbound from; without it ' +
    'there is no way to tell inbound from outbound');
  /* tzOffset is minutes from UTC. A zone name — "America/New_York", the natural thing
   * to type — became NaN inside the timestamp maths and crashed every run with "Invalid
   * time value", which says nothing about the config. Reported here with the rest. */
  if (s.tzOffset != null && !isFinite(Number(s.tzOffset))) {
    missing.push('"tzOffset" — minutes from UTC as a number, not a zone name: -240 for ' +
      'New York in summer, -300 in winter, 60 for London in summer. Got ' +
      JSON.stringify(s.tzOffset));
  }
  if (s.useCalendar != null && typeof s.useCalendar !== 'boolean') {
    missing.push('"useCalendar" must be true or false, got ' + JSON.stringify(s.useCalendar));
  }
  /* A privacy switch. Only `false` turns text storage off, so "false", "no", "off" and 0 all passed the check and kept storing the words the reader
   * had asked not to keep (stress test 2026-12-01). Anything but true or false is refused before a run can store anything. */
  if (s.storeText != null && typeof s.storeText !== 'boolean') {
    missing.push('"storeText" must be true or false, got ' + JSON.stringify(s.storeText));
  }
  if (missing.length) throw configError('Config is incomplete:\n  ' + missing.join('\n  '));
  /* A calendar is EXPECTED only when the config says so in as many words. The default is true, but a default is not a claim: setups and fixtures that
   * never mention it have never had a missing calendar reported, and still do not. Written as `"useCalendar": true`, it means a run without one says so. */
  s.calendarExpected = file.useCalendar === true && s.useCalendar !== false;
  s.ledger = ledgerFor(fs, s.ledger, configPath, false);
  s.you = String(s.you).toLowerCase();
  return s;
}

module.exports = { guardState: guardState, ledgerFor: ledgerFor, RESERVED: RESERVED, configError: configError, DEFAULTS: DEFAULTS, merge: merge, loadConfig: loadConfig, settings: settings, scopeProblems: scopeProblems, channelProblems: channelProblems };
