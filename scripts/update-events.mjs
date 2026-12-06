// Fetches public Woodinville-area event calendar feed(s), keyword-categorizes
// each event into art / music / comedy / food-drink / community, and writes
// data/events.json.
//
// No AI involved by design: this is a plain ICS calendar parse + keyword
// match. Run manually with: node scripts/update-events.mjs
// Run automatically by .github/workflows/update-events.yml (daily cron).

import { fuzzyDedupe } from './dedupe.mjs';
import { applyHidden } from './hidden.mjs';
import { applyCategoryOverrides } from './overrides.mjs';
import { expandRecurring } from './recurring.mjs';
import ical from 'node-ical';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const WINDOW_DAYS = 90;

// The Visit Woodinville feed's "list" view only returns roughly the next
// week of events. A previous version of this script tried to page through
// the full WINDOW_DAYS by guessing a dated-URL pattern
// (/events/list/YYYY-MM-DD/?ical=1&...) — that pattern turned out to be
// wrong: it doesn't error, it just silently returns an empty calendar, so
// the site briefly went live with zero events. Reverted to the single
// feed URL that's actually verified to return real events. If someone
// wants to extend coverage further out, the reliable way is to open the
// site's "Next Events" pagination link in a real browser, check what URL
// it actually requests, and use that — not guess at the pattern.
function buildVisitWoodinvilleFeeds() {
  return [
    {
      name: 'Visit Woodinville',
      url: 'https://visitwoodinville.org/events/list/?ical=1&shortcode=f0b1cb7d',
    },
  ];
}

// Add more feeds here over time — anything that publishes a standard iCal
// (.ics) feed of Woodinville-area events can be dropped in alongside the
// Visit Woodinville feed above. Each entry's URL should be one actually
// shown on the source site as its own "Export .ics" / "Subscribe" link —
// never a guessed/constructed URL (see the pagination note above for why).
const EXTRA_FEEDS = [
  {
    name: 'Woodinville Chamber (Community Events)',
    // Verified against the site's own "Export .ics file" link on
    // https://woodinvillechamber.org/cal-events/category/community-events/
    url: 'https://woodinvillechamber.org/cal-events/category/community-events/list/?ical=1',
  },
  {
    name: '425 Cellars',
    // Verified against the site's own "iCalendar" subscribe link on
    // https://425cellars.com/events (single Woodinville location, no
    // filtering needed).
    url: 'https://425cellars.com/?post_type=tribe_events&ical=1&eventDisplay=list',
  },
  {
    name: 'Alexandria Nicole Cellars (Woodin Creek)',
    // Verified against the site's own "Export .ics file" link on
    // https://www.alexandrianicolecellars.com/events/list/ — but this feed
    // covers THREE locations (Woodin Creek in Woodinville, Prosser Tasting
    // Room, and Destiny Ridge, both in eastern WA), so it needs the
    // Woodinville-only filter below.
    url: 'https://www.alexandrianicolecellars.com/events/list/?ical=1',
    requireLocationContains: 'woodinville',
  },
  {
    name: 'WIT Cellars (Woodinville)',
    // The site's own "Export .ics file" link for the Woodinville venue page
    // (https://witcellars.com/venue/wit-cellars-woodinville/). Venue-only feed, so no location filter needed.
    url: 'https://witcellars.com/venue/wit-cellars-woodinville/?ical=1',
    altUrls: ['https://witcellars.com/?ical=1&eventDisplay=list'],
    requireLocationContains: 'woodinville',
  },
  {
    name: 'Evergreen Family Wines',
    // Verified against the site's own "Export .ics file" link on
    // https://evergreenfamilywines.com/events . The feed covers Woodinville,
    // Leavenworth and Prosser, so keep Woodinville only. "All Locations"
    // events (e.g. Sip Back Sundays happy hour) have no venue line but do
    // include the Woodinville tasting room, so they're allowed through.
    url: 'https://evergreenfamilywines.com/events/list/?ical=1',
    // The site's "iCalendar" subscribe link (webcal://) points at a different path; try it if the first is refused.
    altUrls: [
      'https://evergreenfamilywines.com/?post_type=tribe_events&ical=1&eventDisplay=list',
      'https://evergreenfamilywines.com/events/list/?outlook-ical=1',
    ],
    requireLocationContains: 'woodinville',
    allowTitleContains: 'all locations',
  },
];

// Genre keywords. Checked against the title first (stronger signal), then
// the description if the title doesn't match anything.
const GENRE_KEYWORDS = {
  art: [
    'art walk', 'art in the wineries', 'art exhibit', 'gallery', 'painting',
    'paint night', 'paint & sip', 'paint and sip', 'artist', 'exhibition',
    'pottery', 'sculpture', 'mural', 'watercolor', 'ceramic', 'craft fair',
    'art show', 'living history', 'living voices', 'theatre', 'theater',
    'hat making', 'wreath making',
  ],
  music: [
    'live music', 'concert', 'music bingo', 'music showcase', 'band',
    'acoustic', 'singer-songwriter', 'songwriter', 'jazz', 'orchestra',
    'choir', 'sing-along', 'synne sessions', 'world music', 'live at',
    'performing live', 'dj set', 'karaoke', 'music',
    '(duo)', '(trio)', '(solo)', ' duo', ' trio', 'quartet', 'live!',
  ],
  comedy: [
    'comedy', 'comedian', 'stand-up', 'stand up', 'standup', 'improv',
    'open mic comedy', 'sketch comedy', 'jokes for evermore',
  ],
};

// Some venues are strongly associated with one genre regardless of what
// the event title says — Chateau Ste. Michelle's amphitheater, for
// instance, lists shows under just the artist's name ("Bob Dylan", "Boyz
// II Men"), with nothing in the title or description to keyword-match.
// Checked against location only, after the title/description genre
// keywords above have had a chance to match.
const VENUE_GENRE_KEYWORDS = {
  music: ['chateau ste. michelle', 'chateau ste michelle', 'ste. michelle amphitheatre'],
};

// Food & Drink: matched by venue type, not genre — breweries, restaurants,
// cafes, and distilleries specifically (not wineries/tasting rooms, which
// already dominate the Music category via "live music at ___" events).
// Checked against the combined location + title + description, and only
// after the genre keywords above have had a chance to match — so a "Live
// Music at ___ Brewing" event still lands under Music, not here.
const FOOD_DRINK_KEYWORDS = [
  'brewery', 'brewing', 'taproom', 'tap room', 'pub',
  'distillery', 'distilling', 'spirits', 'whiskey', 'whisky',
  'cafe', 'café', 'coffee', 'roastery',
  'restaurant', 'bistro', 'eatery', 'kitchen', 'diner', 'grill', 'pizzeria',
  'gastropub', 'bakery', 'happy hour',
];

// Anything that doesn't match a genre or a food & drink venue still lands
// on the site — under Community & More — instead of being silently
// dropped. This is what makes "every event, every venue" true: farmers
// markets, museum hours, festivals, wellness classes, trivia at venues
// that aren't breweries/restaurants/cafes/distilleries, etc.
const FALLBACK_CATEGORY = 'community';

function categorize(title, description, location) {
  const t = title.toLowerCase();
  const d = (description || '').toLowerCase();
  const l = (location || '').toLowerCase();

  for (const [cat, words] of Object.entries(GENRE_KEYWORDS)) {
    if (words.some((w) => t.includes(w))) return cat;
  }
  // Description pass: check music BEFORE art. Musicians are routinely called
  // an "artist" in their bios ("an artist known for his dynamic performances"),
  // which would otherwise match the art keyword 'artist' first.
  const descOrder = ['music', ...Object.keys(GENRE_KEYWORDS).filter((c) => c !== 'music')];
  for (const cat of descOrder) {
    if (GENRE_KEYWORDS[cat].some((w) => d.includes(w))) return cat;
  }
  for (const [cat, words] of Object.entries(VENUE_GENRE_KEYWORDS)) {
    if (words.some((w) => l.includes(w))) return cat;
  }

  const combined = `${l} ${t} ${d}`;
  if (FOOD_DRINK_KEYWORDS.some((w) => combined.includes(w))) {
    return 'food-drink';
  }

  return FALLBACK_CATEGORY;
}

// Winery-site events that don't hit a genre keyword: wine/food-flavored ones
// belong under Food & Drink, art-flavored ones under Art; the rest stay in
// Community & More.
function wineryCategory(title, description) {
  const t = `${title} ${description}`.toLowerCase();
  if (/\b(paint|painting|pottery|craft|art|gallery|artist|exhibit|sketch|drawing|floral|flower|wreath|pumpkin class|candle making)\b/.test(t)) return 'art';
  if (/\b(wine|tasting|pairing|dinner|release|harvest|food truck|pop-?up|bbq|barbecue|brunch|cheese|chocolate|charcuterie|cocktail|lunch|oyster|pizza|tacos?)\b/.test(t)) return 'food-drink';
  return FALLBACK_CATEGORY;
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', eacute: 'é', egrave: 'è' };
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => NAMED_ENTITIES[n.toLowerCase()] ?? m);
}
// Loose key so '"No Fee" Bingo' and curly-quoted copies of the same event match.
function looseKey(s) {
  return decodeEntities(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// iCal events with a "floating" time (no Z, no TZID) mean wall-clock time at
// the venue. node-ical reads those as UTC, which shifts them 7-8 hours early,
// so reinterpret the UTC components as Pacific time.
function feedStart(raw) {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime()) || !raw || raw.tz || raw.dateOnly) return d;
  for (const off of [7, 8]) {
    const guess = new Date(d.getTime() + off * 3600000);
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(guess);
    const h = Number(parts.find((p) => p.type === 'hour').value);
    const m = Number(parts.find((p) => p.type === 'minute').value);
    if (h === d.getUTCHours() && m === d.getUTCMinutes()) return guess;
  }
  return d;
}

function cleanDescription(desc) {
  if (!desc) return '';
  let text = String(desc);
  text = text.replace(/\[\/?vc_[^\]]*\]/g, ' '); // strip WPBakery shortcodes
  text = text.replace(/<[^>]+>/g, ' ');            // strip any HTML tags
  text = decodeEntities(text);
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

// data/manual-events.json holds events that don't have an automated feed
// source — e.g. a venue with its own real calendar (verified, dated,
// sourced from that venue's own page) but no public iCal export to fetch
// automatically. This file is hand-maintained and NOT touched by this
// script or the daily workflow commit, so entries persist across runs
// instead of being wiped when events.json gets regenerated. They still go
// through the same date-window filter as everything else, so a manual
// entry naturally stops showing once its date passes — but the file
// itself needs a human to prune it occasionally.
async function loadManualEvents() {
  let raw;
  try {
    raw = await readFile(path.join('data', 'manual-events.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('data/manual-events.json must be a JSON array');
  }
  return parsed;
}

async function fetchFeed(feed) {
  // Some calendars refuse one URL form but serve another (same iCal, different path).
  const urls = [feed.url, ...(feed.altUrls || [])];
  let lastErr;
  for (const u of urls) {
    try {
      return await fetchFeedOnce({ ...feed, url: u });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function fetchFeedOnce(feed) {
  // Fetch with our own headers rather than relying on node-ical's default
  // request behavior — some sites (Wordfence/Cloudflare-protected WP
  // installs, which a lot of small-business calendars run behind) block
  // requests that don't look like they came from a browser.
  const res = await fetch(feed.url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'text/calendar, text/plain, */*',
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  const text = await res.text();
  const data = ical.sync.parseICS(text);
  return Object.values(data).filter((ev) => ev && ev.type === 'VEVENT');
}

async function main() {
  const now = new Date();
  const maxDate = new Date(now.getTime() + WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const feeds = [
    ...buildVisitWoodinvilleFeeds(),
    ...EXTRA_FEEDS,
  ];

  const seenIds = new Set();
  const seenTitleTime = new Set();
  const events = [];
  let feedsSucceeded = 0;
  let feedsFailed = 0;
  // Temporary diagnostics: written unconditionally (even if the run
  // otherwise fails) so a failure's actual cause is visible without
  // needing raw Actions log access. Remove once the two-feed setup has
  // proven reliable for a while.
  const feedDiagnostics = [];

  for (const feed of feeds) {
    try {
      const rawEvents = await fetchFeed(feed);
      feedsSucceeded += 1;
      let addedFromThisFeed = 0;
      for (const ev of rawEvents) {
        if (!ev.start) continue;
        const start = feedStart(ev.start);
        if (Number.isNaN(start.getTime())) continue;
        if (start < now || start > maxDate) continue;

        const uid = ev.uid || `${ev.summary}-${start.toISOString()}`;
        const title = decodeEntities((ev.summary || 'Untitled event').toString()).trim();
        const description = cleanDescription(ev.description);
        const location = (ev.location || '').toString().trim();

        // Some venues' feeds cover multiple cities (e.g. Alexandria
        // Nicole Cellars also has Prosser, WA locations). If this feed
        // specifies a required location substring, skip anything that
        // doesn't match it — keeps a multi-location feed to Woodinville
        // only instead of pulling in other towns. Checked before any
        // dedup bookkeeping so a filtered-out event can't block a later,
        // legitimate one with the same title/time.
        if (
          feed.requireLocationContains &&
          !location.toLowerCase().includes(feed.requireLocationContains) &&
          !(feed.allowTitleContains && title.toLowerCase().includes(feed.allowTitleContains))
        ) {
          continue;
        }

        if (seenIds.has(uid)) continue;
        seenIds.add(uid);

        // Two independent sites can each list the same real-world event
        // under their own UID (e.g. a Watts Brewing show submitted to both
        // Visit Woodinville and the Chamber calendar) — UID alone won't
        // catch that. Treat identical title + start time as the same
        // event and keep only the first one seen.
        const titleTimeKey = `${looseKey(title)}|${start.toISOString().slice(0, 16)}`;
        if (seenTitleTime.has(titleTimeKey)) continue;
        seenTitleTime.add(titleTimeKey);

        const category = categorize(title, description, location);

        events.push({
          id: uid,
          title,
          category,
          start: start.toISOString(),
          location,
          url: (ev.url || '').toString().trim(),
          description: description.slice(0, 280),
          source: feed.name,
        });
        addedFromThisFeed += 1;
      }
      console.log(`${feed.name}: ${rawEvents.length} raw, ${addedFromThisFeed} new`);
      feedDiagnostics.push({
        feed: feed.name, url: feed.url, ok: true,
        rawCount: rawEvents.length, addedCount: addedFromThisFeed,
      });
    } catch (err) {
      feedsFailed += 1;
      console.error(`Failed to fetch/parse ${feed.name}: ${err.message}`);
      feedDiagnostics.push({
        feed: feed.name, url: feed.url, ok: false,
        error: err.message, stack: (err.stack || '').split('\n').slice(0, 4).join(' | '),
      });
    }
  }

  await mkdir('data', { recursive: true });
  await writeFile(
    path.join('data', 'debug-last-run.json'),
    JSON.stringify({ ranAt: new Date().toISOString(), feedDiagnostics }, null, 2) + '\n',
  );

  // Merge events scraped from each winery's own website
  // (scripts/winery-events.mjs writes data/winery-events.json).
  let wineryReport = [];
  let wineryAdded = 0;
  try {
    const wj = JSON.parse(await readFile(path.join('data', 'winery-events.json'), 'utf8'));
    wineryReport = (wj.report || []).map((r) => ({
      winery: r.winery, status: r.status, strategy: r.strategy, platform: r.platform,
      count: r.count, eventPage: r.eventPage, error: r.error,
    }));
    for (const ev of wj.events || []) {
      const start = new Date(ev.start);
      if (Number.isNaN(start.getTime()) || start < now || start > maxDate) continue;
      // Watts pours at Synne's Stein & Vine party, but that event is at Synne's
      // tasting room, not at Watts' own taproom.
      if (/stein\s*&\s*vine/i.test(ev.title || '') && /watts/i.test(ev.source || '')) continue;
      // Watts has no Oktoberfest of its own this year (it pours at Synne's).
      if (/oktoberfest/i.test(ev.title || '') && /watts/i.test(ev.source || '')) continue;
      const title = decodeEntities((ev.title || 'Untitled event').toString()).trim();
      const uid = `winery-${ev.source}-${title}-${start.toISOString()}`;
      if (seenIds.has(uid)) continue;
      seenIds.add(uid);
      const titleTimeKey = `${looseKey(title)}|${start.toISOString().slice(0, 16)}`;
      if (seenTitleTime.has(titleTimeKey)) continue;
      seenTitleTime.add(titleTimeKey);
      const description = cleanDescription(ev.description);
      let category = categorize(title, description, ev.location);
      if (category === FALLBACK_CATEGORY) category = wineryCategory(title, description);
      events.push({
        id: uid, title, category, start: start.toISOString(),
        location: (ev.location || '').toString().trim(),
        url: (ev.url || '').toString().trim(),
        description: description.slice(0, 280),
        source: ev.source,
      });
      wineryAdded += 1;
    }
    console.log(`Winery sites: ${wineryAdded} events added`);
  } catch (err) {
    console.error(`No winery events merged: ${err.message}`);
  }
  if (wineryReport.length) {
    await writeFile(
      path.join('data', 'debug-last-run.json'),
      JSON.stringify({ ranAt: new Date().toISOString(), feedDiagnostics, wineryReport }, null, 2) + '\n',
    );
  }

  // Merge in hand-maintained manual events (see loadManualEvents above).
  // Same UID/title+time dedup and date-window rules apply, so a manual
  // entry that also shows up in an automated feed collapses to one, and
  // one whose date has passed simply stops appearing.
  let manualEvents = [];
  try {
    manualEvents = await loadManualEvents();
  } catch (err) {
    console.error(`Failed to load data/manual-events.json: ${err.message}`);
  }
  let manualAdded = 0;
  for (const ev of manualEvents) {
    if (!ev.start) continue;
    const start = new Date(ev.start);
    if (Number.isNaN(start.getTime())) continue;
    // A run that is still going (ev.through in the future) stays listed; alwaysShow keeps far-off ticketed shows visible early.
    const stillRunning = ev.through && new Date(`${ev.through}T23:59:59-08:00`) >= now;
    if ((start < now && !stillRunning) || (start > maxDate && !ev.alwaysShow)) continue;

    const title = decodeEntities((ev.title || 'Untitled event').toString()).trim();
    const uid = ev.id || `manual-${title}-${start.toISOString()}`;
    if (seenIds.has(uid)) continue;
    seenIds.add(uid);

    const titleTimeKey = `${looseKey(title)}|${start.toISOString().slice(0, 16)}`;
    if (seenTitleTime.has(titleTimeKey)) continue;
    seenTitleTime.add(titleTimeKey);

    events.push({
      id: uid,
      title,
      category: ev.category || FALLBACK_CATEGORY,
      start: start.toISOString(),
      location: (ev.location || '').toString().trim(),
      url: (ev.url || '').toString().trim(),
      description: (ev.description || '').toString().slice(0, 280),
      source: 'Manually added',
      ...(ev.end && !Number.isNaN(new Date(ev.end).getTime()) ? { end: new Date(ev.end).toISOString() } : {}),
      ...(ev.timeTBA ? { timeTBA: true } : {}),
      ...(ev.through ? { through: ev.through } : {}),
    });
    manualAdded += 1;
  }
  if (manualEvents.length) {
    console.log(`Manual events: ${manualEvents.length} in file, ${manualAdded} added`);
  }

  if (feedsSucceeded === 0 && manualAdded === 0) {
    console.error('All feeds failed and no manual events available — leaving existing data/events.json untouched.');
    process.exit(1);
  }

  // Safety net: a feed request can "succeed" (no network/parse error) but
  // still return zero usable events — e.g. a wrong URL that resolves to
  // an empty-but-valid calendar instead of a 404. That's exactly what
  // broke the site earlier today. Refuse to overwrite good existing data
  // with a suspiciously empty result; fail loudly instead so it shows up
  // in the Actions tab rather than silently blanking the live site.
  if (events.length === 0) {
    console.error(
      'Feed(s) responded but produced zero events — treating this as a ' +
      'failure and leaving existing data/events.json untouched.',
    );
    process.exit(1);
  }

  for (const e of events) {
    e.title = decodeEntities(e.title);
    e.location = decodeEntities(e.location);
  }
  // Weekly recurring shows (data/recurring-events.json) -> dated events.
  try {
    const rec = JSON.parse(await readFile('data/recurring-events.json', 'utf8'));
    const expanded = expandRecurring(rec.series || [], new Date(), WINDOW_DAYS);
    for (const ev of expanded) events.push({ id: `rec-${ev.start}-${ev.title}`.replace(/[^a-z0-9]+/gi, '-').toLowerCase(), ...ev });
    console.log(`Recurring series: ${expanded.length} dated events generated`);
  } catch (err) {
    console.warn('Recurring events skipped:', err.message);
  }
  // Re-file mis-categorized events (data/category-overrides.json).
  try {
    const ov = JSON.parse(await readFile('data/category-overrides.json', 'utf8'));
    const n = applyCategoryOverrides(events, ov.rules || []);
    if (n) console.log(`Category overrides applied to ${n} event(s).`);
  } catch (err) {
    console.warn('Category overrides skipped:', err.message);
  }

  // Drop events listed in data/hidden-events.json (wrong location, not offered in Woodinville, ...).
  try {
    const hid = JSON.parse(await readFile('data/hidden-events.json', 'utf8'));
    const h = applyHidden(events, hid.rules || []);
    if (h.hidden.length) console.log(`Hidden by rule: ${h.hidden.length} event(s).`);
    events.length = 0;
    events.push(...h.events);
  } catch (err) {
    console.warn('Hidden-event rules skipped:', err.message);
  }
  {
    const r = fuzzyDedupe(events);
    if (r.dropped.length) console.log(`Fuzzy de-dupe removed ${r.dropped.length} duplicate listing(s).`);
    events.length = 0;
    events.push(...r.events);
  }
  events.sort((a, b) => new Date(a.start) - new Date(b.start));

  const output = {
    updatedAt: new Date().toISOString(),
    windowDays: WINDOW_DAYS,
    count: events.length,
    events,
  };

  await mkdir('data', { recursive: true });
  await writeFile(
    path.join('data', 'events.json'),
    JSON.stringify(output, null, 2) + '\n',
  );

  const counts = events.reduce((acc, e) => {
    acc[e.category] = (acc[e.category] || 0) + 1;
    return acc;
  }, {});
  console.log(
    `Wrote ${events.length} events (${feedsSucceeded} feed requests ok, ${feedsFailed} failed) to data/events.json`,
    counts,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
