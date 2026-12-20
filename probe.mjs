// One-off check: does a plain headless browser on a GitHub runner get DTEK's shutdowns pages,
// and what does the per-house lookup return. A challenge page is recorded, never solved.
import { chromium } from 'playwright';
import { writeFile, mkdir } from 'node:fs/promises';

const SITES = [
  { id: 'kem', name: 'Київ', url: 'https://www.dtek-kem.com.ua/ua/shutdowns' },
  { id: 'krem', name: 'Київська область', url: 'https://www.dtek-krem.com.ua/ua/shutdowns' },
  { id: 'dnem', name: 'Дніпропетровська область', url: 'https://www.dtek-dnem.com.ua/ua/shutdowns' },
  { id: 'oem', name: 'Одеська область', url: 'https://www.dtek-oem.com.ua/ua/shutdowns' },
];

const trim = (s, n = 1500) => (s && s.length > n ? s.slice(0, n) + `…(+${s.length - n})` : s);

async function probe(browser, site) {
  const report = { site: site.id, name: site.name };
  const context = await browser.newContext({ locale: 'uk-UA', timezoneId: 'Europe/Kyiv' });
  const page = await context.newPage();
  const ajax = [];
  page.on('response', async (r) => {
    if (!r.url().includes('/ajax')) return;
    let body = null;
    try { body = await r.text(); } catch {}
    ajax.push({ url: r.url(), status: r.status(), request: trim(r.request().postData(), 600), body: trim(body, 800) });
  });
  const started = Date.now();
  try {
    const response = await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    report.status = response?.status();
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await page.waitForFunction(() => typeof window.DisconSchedule !== 'undefined', null, { timeout: 20000 }).catch(() => {});
    report.seconds = (Date.now() - started) / 1000;
    report.finalUrl = page.url();
    report.title = await page.title();
    const html = await page.content();
    report.htmlBytes = html.length;
    report.protection = {
      incapsula: /_Incapsula_Resource|incapsula/i.test(html),
      hcaptcha: /hcaptcha/i.test(html),
      blocked: /Request unsuccessful|Access denied/i.test(html),
    };
    // Top-level const/let in a page script does not land on window, so read the binding itself.
    report.page = await page.evaluate(() => {
      let ds = null;
      try { ds = DisconSchedule; } catch {}
      const fact = ds?.fact;
      const firstDay = fact?.data ? Object.values(fact.data)[0] : null;
      const streets = ds?.streets;
      return {
        disconSchedule: ds ? Object.keys(ds) : null,
        factUpdate: fact?.update ?? null,
        factToday: fact?.today ?? null,
        factDays: fact?.data ? Object.keys(fact.data).length : 0,
        groups: firstDay ? Object.keys(firstDay) : [],
        sampleGroup: firstDay ? Object.values(firstDay)[0] : null,
        streetsShape: streets ? (Array.isArray(streets) ? 'array:' + streets.length : 'object:' + Object.keys(streets).length) : null,
        csrf: !!document.querySelector('meta[name="csrf-token"]'),
      };
    });
    if (report.page.csrf) {
      // A public lookup: Khreshchatyk in Kyiv, elsewhere the first street of the first settlement in the page's own list.
      report.lookup = await page.evaluate(async (kyiv) => {
        let ds = null;
        try { ds = DisconSchedule; } catch {}
        let city = kyiv ? 'м. Київ' : null, street = kyiv ? 'вул. Хрещатик' : null;
        if (!kyiv && ds?.streets) {
          const s = ds.streets;
          if (Array.isArray(s)) { street = s[0]; }
          else { city = Object.keys(s)[0]; const list = s[city]; street = Array.isArray(list) ? list[0] : Object.keys(list || {})[0]; }
        }
        if (!street) return { skipped: 'no street list' };
        const token = document.querySelector('meta[name="csrf-token"]').content;
        const form = new URLSearchParams();
        form.append('method', 'getHomeNum');
        form.append('data[0][name]', 'city'); form.append('data[0][value]', city ?? '');
        form.append('data[1][name]', 'street'); form.append('data[1][value]', street);
        form.append('data[2][name]', 'updateFact'); form.append('data[2][value]', ds?.fact?.update ?? '');
        const r = await fetch('/ua/ajax', { method: 'POST', body: form, headers: { 'X-CSRF-Token': token, 'X-Requested-With': 'XMLHttpRequest' } });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch {}
        const houses = json?.data ? Object.entries(json.data) : [];
        return {
          city, street, status: r.status,
          keys: json ? Object.keys(json) : null,
          houses: houses.length,
          sample: houses[0] ?? null,
          withStatus: houses.filter(([, h]) => h.sub_type || h.start_date || h.end_date).slice(0, 3),
          updateTimestamp: json?.updateTimestamp ?? null,
          text: json ? undefined : text.slice(0, 400),
        };
      }, site.id === 'kem');
    }
    await mkdir('out', { recursive: true });
    await page.screenshot({ path: `out/${site.id}.png`, fullPage: false });
  } catch (e) {
    report.error = String(e.message || e).split('\n')[0];
  }
  report.ajax = ajax.slice(0, 6);
  await context.close();
  return report;
}

const browser = await chromium.launch();
const results = [];
for (const site of SITES) {
  const r = await probe(browser, site);
  results.push(r);
  console.log(JSON.stringify(r, null, 2));
  // A pause between sites, so the probe never looks like a burst.
  await new Promise((ok) => setTimeout(ok, 5000));
}
await browser.close();
await mkdir('out', { recursive: true });
await writeFile('out/report.json', JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
