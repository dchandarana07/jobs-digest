// North American Food Systems Network. In Dec 2026 NAFSN moved to a new site
// (a Circle community at www.foodsystemsnetwork.org) and retired the old
// members.foodsystemsnetwork.org classifieds table. Jobs now live on the
// public /jobs page inside an embedded "Jobs Portal" that is built in the
// browser, so a plain fetch sees no listings. We load the page in headless
// Chromium (Playwright), find the frame that holds the portal and read its
// cards: title, org, category tag, Work Location, State or Province,
// Posted Date (M/D/YYYY) and Job Link.
//
// NAFSN posts a batch once a week (Tuesday evenings), so a 3-day window would
// miss most batches. We look back LOOKBACK_DAYS (three weekly batches) instead; each posting is filed
// under its own posting date and the store's dedupe makes the overlap free.
// The portal shows newest first with a "see more" button; we press it until
// the oldest card shown is older than the lookback (or it runs out).

import { chromium } from 'playwright';
import { cleanText, dateMinusDays, PartialScrapeError } from '../util.mjs';

const URL = 'https://www.foodsystemsnetwork.org/jobs';
const LOOKBACK_DAYS = 21;
const MAX_SEE_MORE = 15;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export function toIsoDate(mdyyyy) {
  const m = String(mdyyyy || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

// Runs inside the portal's frame. A job card is a list item with an h2 title
// and labelled fields ("Posted Date", "Work Location", ...), each label being
// a <p> followed by its value.
function readCards() {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const cards = [];
  for (const li of document.querySelectorAll('li')) {
    const h2 = li.querySelector('h2');
    if (!h2 || !/Posted Date/.test(li.textContent)) continue;
    // Skip a wrapper item that holds other cards.
    if (li.querySelector('li h2') && li.querySelectorAll('h2').length > 1) continue;
    const ps = [...li.querySelectorAll('p')].map((p) => clean(p.textContent));
    const field = (label) => {
      const i = ps.indexOf(label);
      return i >= 0 && i + 1 < ps.length ? ps[i + 1] : '';
    };
    const tag = li.querySelector('ul li, ol li');
    const link = li.querySelector('a[href^="http"]');
    cards.push({
      title: clean(h2.textContent),
      org: ps[0] && ps[0] !== 'Work Location' ? ps[0] : '',
      category: tag ? clean(tag.textContent) : '',
      workLocation: field('Work Location'),
      region: field('State or Province'),
      posted: field('Posted Date'),
      url: link ? link.href : '',
    });
  }
  const more = [...document.querySelectorAll('button')].some((b) => /^see more$/i.test(clean(b.textContent)));
  return { cards, more };
}

async function findPortalFrame(page, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      try {
        if ((await frame.locator('text=Posted Date').count()) > 0) return frame;
      } catch {
        // Frame went away mid-check; try the rest.
      }
    }
    await page.waitForTimeout(1000);
  }
  return null;
}

function location(card) {
  const { workLocation: w, region: r } = card;
  if (!w) return r;
  if (!r || w.toLowerCase().includes(r.toLowerCase())) return w;
  return `${w}, ${r}`;
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

export function toPostings(cards, { runDate }) {
  const oldest = dateMinusDays(runDate, LOOKBACK_DAYS - 1);
  const postings = [];
  for (const c of cards) {
    const date = toIsoDate(c.posted);
    if (!date || date < oldest || date > runDate || !c.title) continue;
    postings.push({
      source: 'nafsn',
      date,
      title: cleanText(c.title),
      org: cleanText(c.org),
      location: cleanText(location(c)),
      jobType: '',
      salary: '',
      category: cleanText(c.category),
      url: c.url || URL,
    });
  }
  // The store dedupes by URL, and some employers list several jobs under one
  // careers page. Give each job in such a group its own link anchor so none
  // of them is dropped.
  const byUrl = new Map();
  for (const p of postings) {
    const k = `${p.date}|${p.url}`;
    if (!byUrl.has(k)) byUrl.set(k, []);
    byUrl.get(k).push(p);
  }
  for (const group of byUrl.values()) {
    if (new Set(group.map((p) => p.title)).size < 2) continue;
    for (const p of group) {
      if (!p.url.includes('#')) p.url = `${p.url}#nafsn-${slug(p.title)}`;
    }
  }
  return postings;
}

export async function scrapeNafsn({ runDate }) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ userAgent: UA });
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const frame = await findPortalFrame(page);
    if (!frame) throw new Error('NAFSN: jobs portal not found on the jobs page (page layout changed?)');
    console.log(`  nafsn: portal frame ${frame.url() || '(inline)'}`);

    const oldest = dateMinusDays(runDate, LOOKBACK_DAYS - 1);
    let { cards, more } = await frame.evaluate(readCards);
    let pressed = 0;
    let gaveUp = false;
    while (more && pressed < MAX_SEE_MORE) {
      const dates = cards.map((c) => toIsoDate(c.posted)).filter(Boolean).sort();
      if (dates.length && dates[0] < oldest) break;
      const before = cards.length;
      await frame.getByRole('button', { name: /see more/i }).first().click();
      pressed++;
      const deadline = Date.now() + 20000;
      do {
        await page.waitForTimeout(500);
        ({ cards, more } = await frame.evaluate(readCards));
      } while (cards.length <= before && Date.now() < deadline);
      if (cards.length <= before) {
        gaveUp = true;
        break;
      }
    }

    const dated = cards.filter((c) => toIsoDate(c.posted));
    if (!dated.length) throw new Error('NAFSN: no dated job cards in the jobs portal (page layout changed?)');
    console.log(`  nafsn: read ${cards.length} cards after ${pressed} "see more" presses`);

    const postings = toPostings(cards, { runDate });
    const reachedCutoff = dated.map((c) => toIsoDate(c.posted)).sort()[0] < oldest;
    if (more && !reachedCutoff && (gaveUp || pressed >= MAX_SEE_MORE)) {
      throw new PartialScrapeError('NAFSN: stopped paging before reaching the lookback window', postings);
    }
    return postings;
  } finally {
    await browser.close();
  }
}
