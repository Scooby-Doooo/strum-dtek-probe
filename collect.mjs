// Reads DTEK's outage pages for the regions of a few saved addresses, writes one encrypted file for Strum
// and once a day publishes each region's settlement and street names for the app's address suggestions.
// The repository is public, so nothing here may print an address or its status: logs carry counts only.
import { chromium } from 'patchright';
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readKey, seal, open } from './crypto.mjs';
import { readSettings, refusalPause, isDue, isRefusal } from './settings.mjs';

// Keys are Strum's region ids, so the app reads each region like its current source.
const SITES = {
  kyiv: 'https://www.dtek-kem.com.ua/ua/shutdowns',
  'kyiv-region': 'https://www.dtek-krem.com.ua/ua/shutdowns',
  dnipro: 'https://www.dtek-dnem.com.ua/ua/shutdowns',
  odesa: 'https://www.dtek-oem.com.ua/ua/shutdowns',
};
const KYIV = 'м. Київ';
// When only address lookups are refused, only they stop, for an hour.
const LOOKUP_PAUSE_MS = 60 * 60 * 1000;
// A house DTEK does not list is asked about once a day: an address that was corrected comes with a new id and is looked up at once.
const MISSING_EVERY_MS = 24 * 60 * 60 * 1000;
// Street lists barely change; once a day keeps the app's suggestions current at four extra page loads.
const STREETS_EVERY_MS = 20 * 60 * 60 * 1000;
// How long a page that already shows the emergency notice may still bring its schedules.
const LATE_SCHEDULE_MS = 5000;
// The site should see an ordinary desktop browser: full Chromium in its new headless mode, a common screen size, and a
// profile kept between runs so the cookies the protection script sets are still there next time.
const PROFILE_DIR = process.env.COLLECT_PROFILE_DIR || join(homedir(), '.cache', 'strum-dtek-profile');
const HEADFUL = process.env.COLLECT_HEADFUL === '1';
const VIEWPORTS = [[1920, 1080], [1600, 900], [1536, 864], [1440, 900], [1366, 768], [1280, 720]];

// dir holds the published branch: strum.json from the previous run and streets/, both rewritten here.
const [dir] = process.argv.slice(2);
let key, settings;
try { key = readKey(process.env.STRUM_KEY); settings = readSettings(process.env); } catch (e) { console.error(e.message); process.exit(1); }
const now = new Date();

// Strum on the phone and on the computer share addresses.enc; the ADDRESSES secret is only a fallback for a hand-made list.
// A bad entry is skipped and reported, so one typo from the phone never stops the whole collector.
async function readAddresses() {
  let list = [];
  try {
    if (existsSync('addresses.enc')) list = open(key, JSON.parse(await readFile('addresses.enc', 'utf8')));
    else if (process.env.ADDRESSES) list = JSON.parse(process.env.ADDRESSES);
  } catch {
    console.log('address list unreadable');
    return { valid: [], invalid: [{ reason: 'unreadable' }] };
  }
  if (!Array.isArray(list)) return { valid: [], invalid: [{ reason: 'not-a-list' }] };
  const valid = [], invalid = [], ids = new Set();
  list.forEach((a, index) => {
    const id = typeof a?.id === 'string' && /^[a-z0-9-]{1,32}$/.test(a.id) ? a.id : null;
    const city = a?.region === 'kyiv' ? (a.city || KYIV) : a?.city;
    const reason = !id ? 'id' : ids.has(id) ? 'repeated-id' : !SITES[a.region] ? 'region' : !city || !a.street || !a.house ? 'incomplete' : null;
    if (reason) { invalid.push({ index, id, reason }); return; }
    ids.add(id);
    // No ::add-mask:: here: masking a short house number blanks every "36" in the log and so reveals it.
    valid.push({ id, region: a.region, city, street: String(a.street), house: String(a.house) });
  });
  return { valid, invalid };
}

async function readPrevious() {
  try {
    return open(key, JSON.parse(await readFile(`${dir}/strum.json`, 'utf8')));
  } catch {
    // First run, or the key was replaced: start over rather than fail.
    return { regions: {}, addresses: {}, pause: {}, lookupPause: {}, tried: {}, emergency: {}, visited: {}, refusals: {} };
  }
}

// Cookies the protection script set during an earlier run, kept encrypted with the same key as strum.json so a
// challenge already passed is not passed again on the next run.
async function readCookies() {
  try { return open(key, JSON.parse(await readFile(`${dir}/profile.enc`, 'utf8'))); } catch { return undefined; }
}

async function readStreetsIndex() {
  try { return JSON.parse(await readFile(`${dir}/streets/index.json`, 'utf8')); } catch { return { regions: {} }; }
}

// The page keeps Kyiv's streets as a plain list and other regions as settlement → streets; both become settlement → names.
function normalizeStreets(region, raw) {
  const names = (v) => (Array.isArray(v) ? v : v && typeof v === 'object'
    ? (Object.values(v).every((x) => typeof x === 'string') ? Object.values(v) : Object.keys(v)) : [])
    .map((x) => (typeof x === 'string' ? x : x?.name ?? x?.title ?? null)).filter(Boolean);
  const cities = Array.isArray(raw) ? { [KYIV]: names(raw) }
    : Object.fromEntries(Object.entries(raw ?? {}).map(([city, v]) => [city, names(v)]));
  for (const city of Object.keys(cities)) cities[city] = [...new Set(cities[city])].sort((x, y) => x.localeCompare(y, 'uk'));
  return { region, updatedAt: new Date().toISOString(), cities };
}

// DTEK writes Kyiv wall-clock times as "12:13 20.12.2026" or "20.12.2026 20:28".
function kyivTime(text) {
  const m = /(\d{1,2}):(\d{2})\s+(\d{2})\.(\d{2})\.(\d{4})/.exec(text ?? '') ?? /(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})/.exec(text ?? '');
  if (!m) return null;
  const [h, mi, d, mo, y] = m[0].indexOf(':') < 3 ? m.slice(1).map(Number) : [m[4], m[5], m[1], m[2], m[3]].map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (at) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Kyiv', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - at;
  };
  let t = wall - offset(wall);
  t = wall - offset(t);
  return new Date(t).toISOString();
}

const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

class RegionError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

// One request per street returns every house on it, so addresses on one street cost one request.
// The street asked longest ago goes first, so a refusal in the middle does not always hit the same one.
function streetsToAsk(list) {
  const missing = (a) => {
    const last = previous.addresses?.[a.id];
    return last?.found === false && Date.parse(last.checkedAt) > now.getTime() - MISSING_EVERY_MS;
  };
  const tried = (a) => Date.parse(previous.tried?.[a.id] ?? '') || 0;
  const due = list.filter((a) => !missing(a)).sort((x, y) => tried(x) - tried(y));
  return [...new Map(due.map((a) => [streetOf(a), a])).values()];
}

const streetOf = (a) => `${a.city}|${a.street}`;

// During emergency outages DTEK takes the schedules off the page and says so in a pop-up. The questions and answers lower on
// the page always mention emergency outages, so only the pop-up counts.
function emergencyNotice() {
  return [...document.querySelectorAll('.m-attention__text')].some((x) =>
    /екстрені\s+відключення/i.test(x.textContent) || /графіки[^.]*не\s+діють/i.test(x.textContent));
}

const hasSchedule = () => { try { return !!DisconSchedule?.fact?.data; } catch { return false; } };

// One browser context serves the whole run: the cookies the protection script sets are shared by every region.
// It is a persistent profile, full Chromium in its new headless mode rather than the headless shell, and cookies saved
// by an earlier run are applied before the first page opens. The new headless mode still puts "HeadlessChrome" into
// the user agent, so it is replaced by the same browser's version on the host's real platform.
async function chromeVersion() {
  const probe = await chromium.launch({ channel: 'chromium', headless: true });
  try { return probe.version(); } finally { await probe.close(); }
}

async function openBrowser(state) {
  const [width, height] = VIEWPORTS[Math.floor(Math.random() * VIEWPORTS.length)];
  const platform = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  const version = await chromeVersion();
  const userAgent = `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version.split('.')[0]}.0.0.0 Safari/537.36`;
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chromium',
    headless: !HEADFUL,
    userAgent,
    locale: 'uk-UA',
    timezoneId: 'Europe/Kyiv',
    viewport: { width, height },
    screen: { width, height },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    colorScheme: 'light',
  });
  if (state) await context.setStorageState(state).catch(() => {});
  return context;
}

// streets: one address for each street to ask about. A refused lookup costs only the houses, never the schedule already read.
async function readRegion(context, region, streets, wantStreets) {
  const page = await context.newPage();
  let code = 0;
  // The protection page reloads itself once its script has set the cookie, so the last document response is the one that counts.
  page.on('response', (r) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) code = r.status(); });
  // Sizes and counts only: the page itself and cookie values never reach the log.
  const describe = async (html) => `HTTP ${code || 'none'}, ${html.length} characters, cookies ${(await context.cookies().catch(() => [])).length}`;
  try {
    try {
      await page.goto(SITES[region], { waitUntil: 'domcontentloaded', timeout: 60000 });
      // Waits through the protection page's reload, and finishes only when the schedule or the notice is on the page.
      await page.waitForFunction(`(${hasSchedule})() || (${emergencyNotice})()`, null, { timeout: 45000 });
      if (!await page.evaluate(hasSchedule)) await page.waitForFunction(hasSchedule, null, { timeout: LATE_SCHEDULE_MS });
      // A short, uneven pause after opening the page, as a person would take before reading it.
      await pause(700 + Math.random() * 1300);
    } catch {
      if (await page.evaluate(emergencyNotice).catch(() => false)) throw new RegionError('emergency');
      const html = await page.content().catch(() => '');
      const reason = isRefusal(code, html) ? 'challenge' : 'page';
      const popup = await page.evaluate(() => !!document.querySelector('.m-attention__text')).catch(() => false);
      console.log(`no schedule on the page: ${await describe(html)}, pop-up ${popup ? 'yes' : 'no'}, protection script ${/_Incapsula_Resource/.test(html) ? 'yes' : 'no'}`);
      throw new RegionError(reason);
    }
    console.log(`page opened: ${await describe(await page.content())}`);
    const fact = await page.evaluate(() => ({ data: DisconSchedule.fact.data, update: DisconSchedule.fact.update, today: DisconSchedule.fact.today }));
    const streetList = wantStreets ? normalizeStreets(region, await page.evaluate(() => DisconSchedule.streets)) : null;
    const houses = {}, asked = [];
    let failed = false, refused = false;
    for (const [i, a] of streets.entries()) {
      if (i > 0) await pause(2000 + Math.random() * 2000);
      const reply = await page.evaluate(async ({ city, street, update }) => {
        const form = new URLSearchParams();
        form.append('method', 'getHomeNum');
        form.append('data[0][name]', 'city'); form.append('data[0][value]', city);
        form.append('data[1][name]', 'street'); form.append('data[1][value]', street);
        form.append('data[2][name]', 'updateFact'); form.append('data[2][value]', update ?? '');
        const token = document.querySelector('meta[name="csrf-token"]')?.content ?? '';
        const r = await fetch('/ua/ajax', { method: 'POST', body: form, headers: { 'X-CSRF-Token': token, 'X-Requested-With': 'XMLHttpRequest' } });
        try { return { status: r.status, json: await r.json() }; } catch { return { status: r.status }; }
      }, { city: a.city, street: a.street, update: fact.update }).catch(() => ({ status: 0 }));
      asked.push(streetOf(a));
      if (reply.status === 200 && reply.json?.result === true) { houses[streetOf(a)] = reply.json.data ?? {}; continue; }
      failed = true;
      console.log(`lookup ${i + 1} of ${streets.length} failed: HTTP ${reply.status}${reply.json ? '' : ', not JSON'}`);
      // The site itself said no: the rest of the streets are not asked.
      refused = reply.status === 403 || reply.status === 429;
      if (refused) break;
    }
    return { fact, houses, asked, failed, refused, streetList };
  } finally {
    await page.close().catch(() => {});
  }
}

function house(entry) {
  const groups = (entry.sub_type_reason ?? []).map((g) => String(g).replace(/^GPV/, ''));
  const active = !!(entry.sub_type || entry.start_date || entry.end_date);
  return {
    groups,
    // DTEK's own words and times for an outage at this house right now: emergency, repairs or an order from authorities.
    outage: active ? { type: entry.type || null, text: entry.sub_type || null, start: kyivTime(entry.start_date), end: kyivTime(entry.end_date) } : null,
  };
}

const { valid: addresses, invalid } = await readAddresses();
const previous = await readPrevious();
const streetsIndex = await readStreetsIndex();
const next = {
  v: 1,
  checkedAt: now.toISOString(),
  regions: {},
  addresses: {},
  // Which entries of the list were skipped and why, so the app can point at the one that is wrong.
  invalid,
  pause: {},
  // Regions whose page opens but whose address lookups were refused, and until when they are left alone.
  lookupPause: {},
  // When each address was last asked about, answered or not.
  tried: {},
  // Regions where DTEK has replaced the schedules with a notice of emergency outages, and when that was last seen.
  emergency: {},
  // When each region's page was last asked for, opened or not.
  visited: {},
  // How many times in a row a region's page was refused; the pause grows with it.
  refusals: {},
};
const byRegion = Object.groupBy(addresses, (a) => a.region);
const streetsDue = Object.keys(SITES).filter((r) => !(Date.parse(streetsIndex.regions?.[r]?.updatedAt ?? '') > now.getTime() - STREETS_EVERY_MS));
const visit = [...new Set([...Object.keys(byRegion), ...streetsDue])];
const tally = { ok: 0, emergency: 0, failed: 0, paused: 0, waiting: 0, skipped: 0, found: 0, missing: 0, kept: 0, streets: 0 };

const keepAddress = (a) => { if (previous.addresses?.[a.id]) next.addresses[a.id] = previous.addresses[a.id]; };

// Started for the first region that is due: a run in which all of them wait needs no browser.
let context;
try {
  for (const region of visit) {
    const list = byRegion[region] ?? [];
    const wantStreets = streetsDue.includes(region);
    const pausedUntil = previous.pause?.[region];
    const keep = () => {
      if (list.length && previous.regions?.[region]) next.regions[region] = previous.regions[region];
      for (const a of list) keepAddress(a);
      // A page that did not open says nothing new: the notice stays, with the time it was seen.
      if (list.length && previous.emergency?.[region]) next.emergency[region] = previous.emergency[region];
    };
    for (const a of list) if (previous.tried?.[a.id]) next.tried[a.id] = previous.tried[a.id];
    if (previous.visited?.[region]) next.visited[region] = previous.visited[region];
    if (previous.refusals?.[region]) next.refusals[region] = previous.refusals[region];
    const lookupPause = previous.lookupPause?.[region];
    const lookupsPaused = !!lookupPause && Date.parse(lookupPause) > now.getTime();
    if (lookupsPaused) next.lookupPause[region] = lookupPause;
    if (pausedUntil && Date.parse(pausedUntil) > now.getTime()) {
      next.pause[region] = pausedUntil;
      keep();
      tally.paused++;
      continue;
    }
    if (!isDue(settings, previous.visited?.[region], now.getTime())) {
      keep();
      tally.waiting++;
      continue;
    }
    // Street lists can wait: while DTEK refuses any region, regions without an address are not asked at all.
    if (!list.length && Object.keys(next.pause).length) {
      tally.skipped++;
      continue;
    }
    next.visited[region] = now.toISOString();
    try {
      context ??= await openBrowser(await readCookies());
      const { fact, houses, asked, failed, refused, streetList } = await readRegion(context, region, lookupsPaused ? [] : streetsToAsk(list), wantStreets);
      delete next.refusals[region];
      if (refused) next.lookupPause[region] = new Date(now.getTime() + LOOKUP_PAUSE_MS).toISOString();
      if (list.length) next.regions[region] = {
        regionId: region,
        lastUpdated: new Date().toISOString(),
        lastUpdateStatus: failed || lookupsPaused ? { ok: false, reason: 'lookup' } : { ok: true },
        fact,
      };
      for (const a of list) {
        if (asked.includes(streetOf(a))) next.tried[a.id] = now.toISOString();
        const answer = houses[streetOf(a)];
        if (!answer) { keepAddress(a); tally.kept++; continue; }
        const entry = answer[a.house];
        next.addresses[a.id] = entry
          ? { region, found: true, checkedAt: new Date().toISOString(), ...house(entry) }
          : { region, found: false, checkedAt: new Date().toISOString(), groups: [], outage: null };
        tally[entry ? 'found' : 'missing']++;
      }
      if (streetList && Object.keys(streetList.cities).length) {
        await mkdir(`${dir}/streets`, { recursive: true });
        await writeFile(`${dir}/streets/${region}.json`, JSON.stringify(streetList));
        streetsIndex.regions = { ...streetsIndex.regions, [region]: { updatedAt: streetList.updatedAt, settlements: Object.keys(streetList.cities).length } };
        tally.streets++;
      }
      tally.ok++;
    } catch (e) {
      const reason = e instanceof RegionError ? e.reason : 'error';
      keep();
      if (next.regions[region]) next.regions[region] = { ...next.regions[region], lastUpdateStatus: { ok: false, reason } };
      if (reason === 'emergency') {
        delete next.refusals[region];
        if (list.length) next.emergency[region] = { checkedAt: new Date().toISOString() };
        tally.emergency++;
        continue;
      }
      if (reason === 'challenge') {
        next.refusals[region] = (next.refusals[region] ?? 0) + 1;
        next.pause[region] = new Date(now.getTime() + refusalPause(settings, next.refusals[region])).toISOString();
      }
      tally.failed++;
      console.log(`region failed: ${reason}`);
    } finally {
      await pause(3000 + Math.random() * 3000);
    }
  }
} finally {
  if (context) {
    // The cookies the protection script set travel with the run's data, encrypted: the next run starts with them.
    const state = await context.storageState().catch(() => null);
    await context.close().catch(() => {});
    if (state) {
      await mkdir(dir, { recursive: true }).catch(() => {});
      await writeFile(`${dir}/profile.enc`, JSON.stringify(seal(key, state))).catch(() => {});
    }
  }
}

await mkdir(dir, { recursive: true });
await writeFile(`${dir}/strum.json`, JSON.stringify(seal(key, next)));
if (tally.streets) await writeFile(`${dir}/streets/index.json`, JSON.stringify(streetsIndex));
console.log(`regions ok ${tally.ok}, emergency ${tally.emergency}, failed ${tally.failed}, paused ${tally.paused}, waiting ${tally.waiting}, skipped ${tally.skipped}; addresses found ${tally.found}, missing ${tally.missing}, kept ${tally.kept}, invalid ${invalid.length}; street lists ${tally.streets}`);
// Pages were asked for and none opened: the workflow publishes what there is and then marks the run as failed.
const unread = tally.failed > 0 && tally.ok + tally.emergency === 0;
if (unread && process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'unread=true\n');
