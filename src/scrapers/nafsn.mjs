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
// The portal is a Softr app embedded in that page. We find its address on the
// jobs page each run (so a rebuilt portal is picked up), and fall back to the
// address it had in Dec 2026 if the page doesn't show it in time.
const KNOWN_PORTAL = 'https://blaine45859.softr.app/embed/pages/d965bfbf-c1f0-4a86-8a94-cced562893ae/blocks/list1';
const LOOKBACK_DAYS = 21;
const MAX_SEE_MORE = 15;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export function toIsoDate(mdyyyy) {
  const m = String(mdyyyy || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

// Runs inside the portal's frame (a Softr app embed). A job card is a list
// item, by tag or by role, with a heading and labelled fields ("Posted Date",
// "Work Location", ...). Inside a card we read the text of each leaf element
// in page order: title, org, category tag, then label, value, label, value.
function readCards() {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const LABELS = ['Work Location', 'State or Province', 'Posted Date', 'Job Link'];
  const isCard = (el) =>
    /Posted Date/.test(el.textContent) && el.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]');
  const all = [...document.querySelectorAll('li,[role="listitem"]')].filter(isCard);
  // Keep the innermost candidates: a card, not a list that wraps cards.
  const cardsEls = all.filter((el) => !all.some((o) => o !== el && el.contains(o)));
  const cards = cardsEls.map((li) => {
    const heading = li.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]');
    const title = clean(heading.textContent);
    const leaves = [...li.querySelectorAll('*')]
      .filter((el) => !el.children.length && !['SCRIPT', 'STYLE', 'SVG', 'PATH'].includes(el.tagName.toUpperCase()))
      .map((el) => clean(el.textContent))
      .filter(Boolean);
    const field = (label) => {
      const i = leaves.indexOf(label);
      return i >= 0 && i + 1 < leaves.length && !LABELS.includes(leaves[i + 1]) ? leaves[i + 1] : '';
    };
    const ti = leaves.indexOf(title);
    const firstLabel = leaves.findIndex((t) => LABELS.includes(t));
    const head = leaves.slice(ti + 1, firstLabel < 0 ? undefined : firstLabel).filter((t) => t !== title);
    const link = [...li.querySelectorAll('a[href]')].map((a) => a.href).find((h) => /^https?:/.test(h));
    return {
      title,
      org: head[0] || '',
      category: head.slice(1).join(', '),
      workLocation: field('Work Location'),
      region: field('State or Province'),
      posted: field('Posted Date'),
      url: link || field('Job Link'),
    };
  });
  const more = [...document.querySelectorAll('button,[role="button"]')].some((b) => /^see more$/i.test(clean(b.textContent)));
  return { cards, more };
}

// For the error message when cards can't be read: a slice of the markup
// around the first "Posted Date" so the next fix doesn't start blind.
function sampleMarkup() {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (/Posted Date/.test(walker.currentNode.textContent)) {
      let el = walker.currentNode.parentElement;
      for (let i = 0; i < 5 && el.parentElement; i++) el = el.parentElement;
      return el.outerHTML.replace(/\s+/g, ' ').slice(0, 1500);
    }
  }
  return '(no "Posted Date" text in the frame)';
}

// The jobs page loads the portal lazily, so scroll it into view and wait for
// a frame that looks like the Softr embed.
async function findPortalUrl(page, timeoutMs = 45000) {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.mouse.wheel(0, 1500).catch(() => {});
    for (const frame of page.frames()) {
      const u = frame.url();
      if (/softr\.app\/embed\//.test(u)) return u;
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
    const page = await browser.newPage({ userAgent: UA, viewport: { width: 1280, height: 1600 } });
    let portal = null;
    try {
      portal = await findPortalUrl(page);
    } catch (err) {
      console.log(`  nafsn: jobs page didn't load (${err.message}); using the known portal address`);
    }
    if (!portal) {
      console.log('  nafsn: portal not seen on the jobs page; using the known portal address');
      portal = KNOWN_PORTAL;
    } else if (portal !== KNOWN_PORTAL) {
      console.log(`  nafsn: portal moved to ${portal}`);
    }
    // Read the portal on its own, as a full page, rather than inside the frame.
    await page.goto(portal, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const frame = page.mainFrame();

    const oldest = dateMinusDays(runDate, LOOKBACK_DAYS - 1);
    // The portal fills in after its own data request; wait for real cards.
    let cards = [];
    let more = false;
    const ready = Date.now() + 30000;
    do {
      ({ cards, more } = await frame.evaluate(readCards));
      if (cards.some((c) => toIsoDate(c.posted))) break;
      await page.waitForTimeout(1000);
    } while (Date.now() < ready);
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
    if (!dated.length) {
      console.log(`  nafsn: ${cards.length} cards, none dated; markup sample: ${await frame.evaluate(sampleMarkup)}`);
      throw new Error('NAFSN: no dated job cards in the jobs portal (page layout changed?)');
    }
    console.log(`  nafsn: read ${cards.length} cards after ${pressed} "see more" presses`);

    const postings = toPostings(cards, { runDate });
    for (const p of postings.slice(0, 3)) {
      console.log(`  nafsn: e.g. ${p.date} | ${p.title} | ${p.org} | ${p.location} | ${p.category} | ${p.url}`);
    }
    const reachedCutoff = dated.map((c) => toIsoDate(c.posted)).sort()[0] < oldest;
    if (more && !reachedCutoff && (gaveUp || pressed >= MAX_SEE_MORE)) {
      throw new PartialScrapeError('NAFSN: stopped paging before reaching the lookback window', postings);
    }
    return postings;
  } finally {
    await browser.close();
  }
}
