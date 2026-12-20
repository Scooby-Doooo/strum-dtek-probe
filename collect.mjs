// Reads DTEK's outage pages for the regions of a few saved addresses and writes one encrypted file for Strum.
// The repository is public, so nothing here may print an address or its status: logs carry counts only.
import { chromium } from 'playwright';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

// Keys are Strum's region ids, so the app reads each region like its current source.
const SITES = {
  kyiv: 'https://www.dtek-kem.com.ua/ua/shutdowns',
  'kyiv-region': 'https://www.dtek-krem.com.ua/ua/shutdowns',
  dnipro: 'https://www.dtek-dnem.com.ua/ua/shutdowns',
  odesa: 'https://www.dtek-oem.com.ua/ua/shutdowns',
};
// After a challenge page the region is left alone for an hour instead of being asked again every run.
const CHALLENGE_PAUSE_MS = 60 * 60 * 1000;

const [previousPath, outputPath] = process.argv.slice(2);
const key = Buffer.from(process.env.STRUM_KEY ?? '', 'base64');
if (key.length !== 32) fail('STRUM_KEY must be 32 bytes in base64.');
const addresses = readAddresses(process.env.ADDRESSES);
const now = new Date();

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readAddresses(text) {
  let list;
  try { list = JSON.parse(text ?? ''); } catch { fail('ADDRESSES is not valid JSON.'); }
  if (!Array.isArray(list) || list.length === 0) fail('ADDRESSES must be a non-empty array.');
  const ids = new Set();
  return list.map((a, i) => {
    const where = `ADDRESSES[${i}]`;
    if (!/^[a-z0-9-]{1,32}$/.test(a?.id ?? '')) fail(`${where}.id must be 1-32 of a-z, 0-9 and -.`);
    if (ids.has(a.id)) fail(`${where}.id repeats.`);
    ids.add(a.id);
    if (!SITES[a.region]) fail(`${where}.region must be one of ${Object.keys(SITES).join(', ')}.`);
    const city = a.region === 'kyiv' ? (a.city || 'м. Київ') : a.city;
    if (!city || !a.street || !a.house) fail(`${where} needs city (outside Kyiv), street and house.`);
    // No ::add-mask:: here: masking a short house number blanks every "36" in the log and so reveals it.
    return { id: a.id, region: a.region, city, street: a.street, house: String(a.house) };
  });
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(value))), cipher.final(), cipher.getAuthTag()]);
  return { v: 1, alg: 'A256GCM-gzip', iv: iv.toString('base64'), data: body.toString('base64') };
}

function decrypt(file) {
  const body = Buffer.from(file.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return JSON.parse(gunzipSync(Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])).toString('utf8'));
}

async function readPrevious() {
  try {
    return decrypt(JSON.parse(await readFile(previousPath, 'utf8')));
  } catch {
    // First run, or the key was replaced: start over rather than fail.
    return { regions: {}, addresses: {}, pause: {} };
  }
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

async function readRegion(browser, region, list) {
  const context = await browser.newContext({ locale: 'uk-UA', timezoneId: 'Europe/Kyiv' });
  const page = await context.newPage();
  try {
    try {
      await page.goto(SITES[region], { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForFunction(() => { try { return !!DisconSchedule?.fact?.data; } catch { return false; } }, null, { timeout: 45000 });
    } catch {
      const html = await page.content().catch(() => '');
      throw new RegionError(/hcaptcha|Request unsuccessful/i.test(html) ? 'challenge' : 'page');
    }
    const fact = await page.evaluate(() => ({ data: DisconSchedule.fact.data, update: DisconSchedule.fact.update, today: DisconSchedule.fact.today }));
    const houses = {};
    // One request per street returns every house on it, so addresses on one street cost one request.
    const streets = [...new Map(list.map((a) => [`${a.city}|${a.street}`, a])).values()];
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
        try { return { ok: r.ok, json: await r.json() }; } catch { return { ok: false }; }
      }, { city: a.city, street: a.street, update: fact.update });
      if (!reply.ok || reply.json?.result !== true) throw new RegionError('lookup');
      houses[`${a.city}|${a.street}`] = reply.json.data ?? {};
    }
    return { fact, houses };
  } finally {
    await context.close();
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

const previous = await readPrevious();
const next = {
  v: 1,
  checkedAt: now.toISOString(),
  regions: {},
  addresses: {},
  pause: {},
};
const byRegion = Object.groupBy(addresses, (a) => a.region);
const tally = { ok: 0, failed: 0, paused: 0, found: 0, missing: 0 };

const browser = await chromium.launch();
try {
  for (const [region, list] of Object.entries(byRegion)) {
    const pausedUntil = previous.pause?.[region];
    const keep = () => {
      if (previous.regions?.[region]) next.regions[region] = previous.regions[region];
      for (const a of list) if (previous.addresses?.[a.id]) next.addresses[a.id] = previous.addresses[a.id];
    };
    if (pausedUntil && Date.parse(pausedUntil) > now.getTime()) {
      next.pause[region] = pausedUntil;
      keep();
      tally.paused++;
      continue;
    }
    try {
      const { fact, houses } = await readRegion(browser, region, list);
      next.regions[region] = {
        regionId: region,
        lastUpdated: new Date().toISOString(),
        lastUpdateStatus: { ok: true },
        fact,
      };
      for (const a of list) {
        const entry = houses[`${a.city}|${a.street}`]?.[a.house];
        next.addresses[a.id] = entry
          ? { region, found: true, checkedAt: new Date().toISOString(), ...house(entry) }
          : { region, found: false, checkedAt: new Date().toISOString(), groups: [], outage: null };
        tally[entry ? 'found' : 'missing']++;
      }
      tally.ok++;
    } catch (e) {
      const reason = e instanceof RegionError ? e.reason : 'error';
      keep();
      if (next.regions[region]) next.regions[region] = { ...next.regions[region], lastUpdateStatus: { ok: false, reason } };
      if (reason === 'challenge') next.pause[region] = new Date(now.getTime() + CHALLENGE_PAUSE_MS).toISOString();
      tally.failed++;
      console.log(`region failed: ${reason}`);
    }
    await pause(3000 + Math.random() * 3000);
  }
} finally {
  await browser.close();
}

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(encrypt(next)));
console.log(`regions ok ${tally.ok}, failed ${tally.failed}, paused ${tally.paused}; addresses found ${tally.found}, missing ${tally.missing}`);
