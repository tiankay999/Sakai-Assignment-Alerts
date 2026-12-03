/**
 * Daily group extras, driven by the same 60s tick as the class reminders:
 *
 *   - Morning motivation: one random quote about consistency, perseverance,
 *     hard work or not fearing failure, sent once a day at MOTIVATION_TIME.
 *     Quotes come from a public quotes API (cached, refreshed weekly) plus a
 *     built-in list, and none repeats until every one has been used.
 *   - "Adey pity Ramzy": sent RAMZY_TIMES_PER_DAY times a day at random times
 *     between RAMZY_START and RAMZY_END. The day's times are picked once and
 *     saved, so a restart does not re-roll them or send twice.
 *
 * Both go to every mapped group through the throttled enqueue() path, respect
 * /pause, and can be switched off with /motivation off and /ramzy off.
 *
 * Times use the container's local clock (UTC by default, which is Ghana time).
 */
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';
import { JsonStore, allMappedGroups, botState } from './store.js';
import { randomBetween } from './util.js';

// If the bot was down at the scheduled moment, still send when it comes back,
// but only within these windows - a "good morning" at 4pm is worse than none.
const MOTIVATION_CATCHUP_MINS = 120;
const RAMZY_CATCHUP_MINS = 30;
// Every send is a broadcast to each group; keep the count low enough that the
// number never looks like a spammer to WhatsApp.
const RAMZY_MAX_PER_DAY = 10;

export const MOTIVATIONS = [
  // Consistency
  'Small steps every day beat big bursts once in a while. Show up today, even if it is just for 30 minutes.',
  'You do not need to be extreme, you need to be consistent. One page, one problem, one hour, every day.',
  'Motivation gets you started. Habit keeps you going. Build the habit today.',
  'The student who studies a little every day will always overtake the one who crams the night before.',
  'Success is not one giant leap. It is the same small step, repeated until it becomes who you are.',
  'Do not break the chain. Whatever you did yesterday to move forward, do it again today.',
  'Discipline is choosing what you want most over what you want right now.',
  'Consistency turns average into excellent. Keep showing up.',
  'A drop of water breaks a rock not by force, but by falling again and again.',
  'Your future is built by what you do daily, not by what you plan to do someday.',

  // Perseverance
  'It is okay to be tired. It is not okay to quit. Rest if you must, then keep going.',
  'Every expert you admire was once a beginner who refused to give up.',
  'Hard semesters make strong graduates. You are being built right now.',
  'The difference between where you are and where you want to be is what you do when it gets difficult.',
  'Fall seven times, stand up eight.',
  'When it feels like the hardest point, you are usually closest to the breakthrough. Push through.',
  'Storms do not last forever. Neither does this deadline. Keep pushing.',
  'You have survived 100% of your hardest days so far. Today is no different.',
  'Slow progress is still progress. Do not stop just because it is taking time.',
  'Keep going. The view at the end of the climb is worth every step.',

  // Hard work
  'Talent opens the door. Hard work keeps you in the room.',
  'There is no elevator to success. You have to take the stairs, one step at a time.',
  'Work hard in silence. Let your results make the noise.',
  'Dreams do not work unless you do. Get up and put in the work today.',
  'The grind you put in when nobody is watching is what shows up when everybody is.',
  'Hard work beats talent when talent does not work hard.',
  'Nobody remembers the hours you slept. Everyone sees the results of the hours you worked.',
  'Effort is the one thing fully in your control. Give it everything today.',
  'Today\'s sweat is tomorrow\'s first class. Put in the work.',
  'The best time to start was yesterday. The next best time is this morning.',

  // Not fearing failure
  'Failure is not the opposite of success, it is part of it. Do not be afraid to try.',
  'A failed attempt teaches you more than a perfect plan you never started.',
  'Do not fear failing the test. Fear never learning what it was trying to teach you.',
  'Every mistake is a lesson paid for in advance. Learn it and move on.',
  'You miss 100% of the shots you never take. Take the shot today.',
  'Failure is an event, not a person. One bad grade does not define you.',
  'The only real failure is quitting. Everything else is practice.',
  'Be brave enough to be bad at something new. That is how you get good at it.',
  'Courage is not having no fear. It is doing the work while you are afraid.',
  'Ask the question, attempt the problem, submit the work. Fear of looking foolish has stopped more people than failure ever did.',
];

const MORNING_GREETINGS = [
  '🌅 *Good morning, fam!*',
  '☀️ *Rise and shine, everyone!*',
  '🌄 *Morning, legends!*',
  '💪 *Good morning, champions!*',
  '🔥 *New day, new chances. Good morning!*',
];

const SIGN_OFFS = [
  'Have a productive day! 💯',
  'Go get it today! 🚀',
  'Make today count! ✨',
  'Stay consistent, stay winning. 🏆',
  'You got this! 💪',
];

export const RAMZY_MESSAGE = 'adey pity Ramzy';

const pick = (list) => list[Math.floor(Math.random() * list.length)];

/** "06:30" -> 390. Falls back to `fallback` when the value is malformed. */
function parseClock(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return fallback;
  return h * 60 + min;
}

function localDateKey(d) {
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${day}`;
}

function clockText(mins) {
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

const settings = {
  motivationMins: parseClock(process.env.MOTIVATION_TIME, 6 * 60 + 30),
  ramzyPerDay: Math.min(
    RAMZY_MAX_PER_DAY,
    // Compose passes unset variables as "", which must mean "default", not 0.
    Math.max(0, Number.parseInt(process.env.RAMZY_TIMES_PER_DAY || '3', 10) || 0),
  ),
  ramzyStartMins: parseClock(process.env.RAMZY_START, 8 * 60),
  ramzyEndMins: parseClock(process.env.RAMZY_END, 21 * 60),
};

export const dailyStore = new JsonStore(path.join(config.dataDir, 'daily.json'), {
  motivationEnabled: true,
  ramzyEnabled: true,
  lastMotivationDate: null,
  usedQuotes: [],
  webQuotes: [],
  webQuotesFetchedAt: 0,
  ramzyPlan: { date: null, times: [], next: 0 },
});

// ---------------------------------------------------------------------------
// Quotes from the web
// ---------------------------------------------------------------------------

const QUOTES_URL = 'https://dummyjson.com/quotes?limit=0';
const QUOTES_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

// Only quotes that are clearly about the four themes. Broad words like
// "success" or "fear" on their own pull in off-topic quotes, so they are left out.
const THEME_PATTERN =
  /\b(consisten\w*|persever\w*|persist\w*|hard work|work hard|working hard|hard-working|discipline|habits?|fail(ure|ures|ed|ing|s)?|mistakes?|give up|giving up|never quit|don'?t quit|keep going|keep trying|try again|determination|grit|effort)\b/i;

/** The source title-cases quotes ("Don'T"); fix the apostrophe artefact. */
function tidy(text) {
  return String(text ?? '')
    .replace(/'([A-Z])\b/g, (_, c) => `'${c.toLowerCase()}`)
    .replace(/\s+/g, ' ')
    .trim();
}

async function refreshWebQuotes() {
  const data = dailyStore.data;
  if (data.webQuotesFetchedAt && Date.now() - data.webQuotesFetchedAt < QUOTES_REFRESH_MS) return;
  try {
    const res = await fetch(QUOTES_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const quotes = (body?.quotes ?? [])
      .map((q) => ({ text: tidy(q.quote), author: tidy(q.author) }))
      .filter((q) => q.text.length > 20 && q.text.length < 240 && THEME_PATTERN.test(q.text));
    if (!quotes.length) throw new Error('no on-theme quotes in response');
    data.webQuotes = quotes;
    data.webQuotesFetchedAt = Date.now();
    dailyStore.save();
    logger.info({ count: quotes.length }, 'refreshed motivational quotes from the web');
  } catch (err) {
    // Keep whatever was cached before; the built-in list covers a first-run failure.
    logger.warn({ err: err.message }, 'could not fetch quotes from the web, using cached/built-in ones');
  }
}

const quoteKey = (q) => q.text.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Pick a quote nobody has seen yet. Every quote in the pool (web + built-in)
 * is used once before any repeats; only then does the cycle start over.
 */
async function nextMotivation() {
  await refreshWebQuotes();
  const data = dailyStore.data;
  const byKey = new Map();
  for (const q of [...(data.webQuotes ?? []), ...MOTIVATIONS.map((text) => ({ text, author: '' }))]) {
    if (!byKey.has(quoteKey(q))) byKey.set(quoteKey(q), q);
  }
  const pool = [...byKey.values()];
  let used = new Set(data.usedQuotes ?? []);
  let fresh = pool.filter((q) => !used.has(quoteKey(q)));
  if (!fresh.length) {
    logger.info({ pool: pool.length }, 'every quote has been used once, starting a new cycle');
    used = new Set();
    fresh = pool;
  }
  const quote = pick(fresh);
  used.add(quoteKey(quote));
  data.usedQuotes = [...used];
  dailyStore.save();

  const lines = [pick(MORNING_GREETINGS), '', `_"${quote.text}"_`];
  if (quote.author) lines.push(`— *${quote.author}*`);
  lines.push('', pick(SIGN_OFFS));
  return lines.join('\n');
}

function planRamzy(date) {
  const { ramzyStartMins: start, ramzyEndMins: end, ramzyPerDay } = settings;
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const times = [];
  for (let i = 0; i < ramzyPerDay; i += 1) times.push(randomBetween(lo, hi));
  times.sort((a, b) => a - b);
  dailyStore.data.ramzyPlan = { date, times, next: 0 };
  dailyStore.save();
  logger.info({ date, times: times.map(clockText) }, 'planned today\'s ramzy messages');
}

export function createDaily({ whatsapp }) {
  async function sendToGroups(text, kind) {
    const targets = allMappedGroups();
    if (!targets.length) {
      logger.warn({ kind }, 'no mapped groups - use /addgroup so daily messages have somewhere to go');
      return 0;
    }
    const results = await Promise.all(targets.map((jid) => whatsapp.enqueue(jid, text, { kind })));
    return results.filter(Boolean).length;
  }

  async function sendMotivation() {
    const text = await nextMotivation();
    return sendToGroups(text, 'motivation');
  }

  async function sendRamzy() {
    return sendToGroups(RAMZY_MESSAGE, 'ramzy');
  }

  async function tick(now = new Date()) {
    if (botState.data.paused) return;
    const today = localDateKey(now);
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const data = dailyStore.data;

    // --- Morning motivation ---
    if (
      data.motivationEnabled &&
      data.lastMotivationDate !== today &&
      nowMins >= settings.motivationMins &&
      nowMins - settings.motivationMins <= MOTIVATION_CATCHUP_MINS
    ) {
      // Mark first so a slow send queue can never cause a double post.
      data.lastMotivationDate = today;
      dailyStore.save();
      const sent = await sendMotivation();
      logger.info({ sent }, 'morning motivation sent');
    }

    // --- Ramzy ---
    if (!data.ramzyEnabled || settings.ramzyPerDay === 0) return;
    if (data.ramzyPlan?.date !== today) planRamzy(today);

    const plan = dailyStore.data.ramzyPlan;
    while (plan.next < plan.times.length && plan.times[plan.next] <= nowMins) {
      const due = plan.times[plan.next];
      plan.next += 1;
      dailyStore.save();
      if (nowMins - due > RAMZY_CATCHUP_MINS) continue; // missed while offline
      const sent = await sendRamzy();
      logger.info({ sent, at: clockText(due) }, 'ramzy message sent');
    }
  }

  function setEnabled(feature, enabled) {
    dailyStore.data[`${feature}Enabled`] = Boolean(enabled);
    dailyStore.save();
  }

  function statusText() {
    const d = dailyStore.data;
    const plan = d.ramzyPlan ?? { times: [], next: 0 };
    const remaining = plan.times.slice(plan.next).map(clockText);
    return [
      `Morning motivation: ${d.motivationEnabled ? 'on' : 'off'} (daily at ${clockText(settings.motivationMins)})`,
      `Ramzy: ${d.ramzyEnabled ? 'on' : 'off'} (${settings.ramzyPerDay}x/day between ${clockText(settings.ramzyStartMins)}-${clockText(settings.ramzyEndMins)})`,
      d.ramzyEnabled && plan.date ? `Still to come today: ${remaining.join(', ') || 'none'}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  return { tick, sendMotivation, sendRamzy, setEnabled, statusText };
}
