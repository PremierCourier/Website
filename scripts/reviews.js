// Syncs Google reviews into content/data/reviews.json, which the home page renders under
// "What customers say". Runs weekly in CI (.github/workflows/reviews.yml) and on demand:
//
//   GBP_CLIENT_ID=… GBP_CLIENT_SECRET=… GBP_REFRESH_TOKEN=… node scripts/reviews.js
//
// Source: the Google Business Profile API, authorized once by an owner or manager of the
// profile (OAuth scope https://www.googleapis.com/auth/business.manage). GBP_ACCOUNT
// ("accounts/123…") and GBP_LOCATION ("locations/456…") are optional; without them the
// script finds the single location whose title contains "Premier Courier".
//
// Rules (docs/content-rules.md → Customer reviews):
//   - Every review with text is published verbatim, newest first. Star-only reviews are skipped.
//   - The owner's name is the one correction: "Alana" → "Alanna".
//   - A review containing a forbidden string is skipped and reported, so the audit never fails.
//   - Google's machine translation is dropped; the reviewer's original words are kept.
//   - An empty or failed fetch never overwrites existing reviews.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadForbidden, wordRe, stripAllowlisted } from './audit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REVIEWS_FILE = path.join(ROOT, 'content/data/reviews.json');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ACCOUNTS_URL = 'https://mybusinessaccountmanagement.googleapis.com/v1/accounts';
const INFO_URL = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const REVIEWS_URL = 'https://mybusiness.googleapis.com/v4';
const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const NAME_FIXES = [[/\bAlana\b/g, 'Alanna']];
const TIMEOUT_MS = 20_000;

function requireEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

async function request(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${url.split('?')[0]} → ${res.status}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : {};
}

async function accessToken() {
  const { access_token: token } = await request(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: requireEnv('GBP_CLIENT_ID'),
      client_secret: requireEnv('GBP_CLIENT_SECRET'),
      refresh_token: requireEnv('GBP_REFRESH_TOKEN'),
      grant_type: 'refresh_token',
    }),
  });
  if (!token) throw new Error('OAuth token response had no access_token');
  return token;
}

async function paged(url, key, auth) {
  const items = [];
  let pageToken = '';
  do {
    const u = new URL(url);
    if (pageToken) u.searchParams.set('pageToken', pageToken);
    const data = await request(u.toString(), { headers: auth });
    items.push(...(data[key] ?? []));
    pageToken = data.nextPageToken ?? '';
  } while (pageToken);
  return items;
}

async function resolveLocation(auth) {
  const account = process.env.GBP_ACCOUNT?.trim();
  const location = process.env.GBP_LOCATION?.trim();
  if (account && location) return { account, location };

  const accounts = account ? [{ name: account }] : await paged(ACCOUNTS_URL, 'accounts', auth);
  const matches = [];
  for (const a of accounts) {
    const url = `${INFO_URL}/${a.name}/locations?readMask=name,title&pageSize=100`;
    for (const l of await paged(url, 'locations', auth)) {
      if (/premier courier/i.test(l.title ?? '')) matches.push({ account: a.name, location: l.name, title: l.title });
    }
  }
  if (matches.length !== 1) {
    const found = matches.map((m) => `${m.account}/${m.location} (${m.title})`).join(', ') || 'none';
    throw new Error(`Expected exactly one "Premier Courier" location, found: ${found}. Set GBP_ACCOUNT and GBP_LOCATION.`);
  }
  return matches[0];
}

// "(Translated by Google) … (Original) …" → the original; plain comments pass through.
export function originalText(comment) {
  const text = String(comment ?? '').replace(/\r\n/g, '\n');
  const original = text.match(/\(Original\)\s*\n([\s\S]*)$/);
  const kept = original ? original[1] : text.replace(/\(Translated by Google\)[\s\S]*$/, '');
  return kept.trim();
}

export function cleanText(comment) {
  return NAME_FIXES.reduce((t, [re, to]) => t.replace(re, to), originalText(comment))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

export async function toItems(reviews) {
  const forbidden = await loadForbidden();
  const items = [];
  const skipped = [];
  for (const r of reviews) {
    const text = cleanText(r.comment);
    if (!text) continue;
    const name = r.reviewer?.isAnonymous ? 'A Google user' : (r.reviewer?.displayName ?? '').trim() || 'A Google user';
    const hit = forbidden.find((term) => wordRe(term).test(stripAllowlisted(`${name}\n${text}`)));
    if (hit) {
      skipped.push(`${name}: contains forbidden "${hit}"`);
      continue;
    }
    items.push({ id: r.reviewId, name, rating: STARS[r.starRating] ?? null, created: r.createTime, text });
  }
  items.sort((a, b) => String(b.created).localeCompare(String(a.created)));
  return { items, skipped };
}

async function readExisting() {
  if (!existsSync(REVIEWS_FILE)) return null;
  return JSON.parse(await readFile(REVIEWS_FILE, 'utf8'));
}

export async function sync() {
  const token = await accessToken();
  const auth = { Authorization: `Bearer ${token}` };
  const { account, location } = await resolveLocation(auth);
  const raw = await paged(`${REVIEWS_URL}/${account}/${location}/reviews?pageSize=50&orderBy=updateTime%20desc`, 'reviews', auth);
  const { items, skipped } = await toItems(raw);

  const existing = await readExisting();
  if (!items.length && existing?.items?.length) {
    throw new Error(`Google returned ${raw.length} review(s) with no publishable text; keeping the existing ${existing.items.length}.`);
  }
  const next = { source: 'Google Business Profile', items };
  const changed = JSON.stringify(existing) !== JSON.stringify(next);
  if (changed) {
    await mkdir(path.dirname(REVIEWS_FILE), { recursive: true });
    await writeFile(REVIEWS_FILE, `${JSON.stringify(next, null, 2)}\n`);
  }
  return { fetched: raw.length, published: items.length, skipped, changed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  sync()
    .then(({ fetched, published, skipped, changed }) => {
      for (const s of skipped) console.warn(`skip  ${s}`);
      console.log(`Reviews: ${fetched} fetched, ${published} published, ${skipped.length} skipped, ${changed ? 'updated' : 'no change'}.`);
    })
    .catch((e) => {
      console.error(`Review sync failed: ${e.message}`);
      process.exit(1);
    });
}
