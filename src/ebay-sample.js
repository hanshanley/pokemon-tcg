import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { csv } from './store.js';

const endpoint = 'repos/jsonifyco/public-datasets';
const path = 'datasets/ebay-us-pok-mon-sold-listings-9c1de2dcf5cc/outputs/77b8757ad9a2/listings-8a836f245cd6/sample.json';
const source = 'https://www.jsonify.com/datasets/ebay-us-pok-mon-sold-listings-9c1de2dcf5cc';
const rowsEndpoint = 'https://www.jsonify.com/api/directory/pipelines/9c1de2dcf5cc/outputs/77b8757ad9a2/rows';
const maxPublicPages = 2000;
const revisionPattern = /^[a-f0-9]{40}$/;
const pageRevisionPattern = /^jsonify-page:[1-9]\d*:[a-f0-9]{64}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const priceBases = new Set([
  'displayed sold price', 'displayed price; offer status unknown',
  'asking price; accepted offer undisclosed',
]);
const fields = ['item_id', 'sold_date', 'card', 'grade', 'condition', 'listing_format',
  'currency', 'displayed_price_usd', 'shipping_cost_usd', 'price_basis',
  'best_offer_accepted', 'captured_at', 'retrieved_at', 'item_url'];

function isDate(value) {
  const time = Date.parse(value);
  return datePattern.test(value) && Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === value;
}

export function normalizeSample(payload, retrievedAt) {
  if (!Array.isArray(payload) || !payload.length || payload.length > 50) {
    throw new Error('Expected 1–50 rows in the public listing sample.');
  }
  return payload.map(row => {
    const item = /^https:\/\/www\.ebay\.com\/itm\/(\d+)$/.exec(row?.item_url);
    const missingCapture = row?.captured_at == null;
    const capture = row && Date.parse(missingCapture ? retrievedAt?.toISOString() : row.captured_at);
    const quantity = value => value == null || Number.isFinite(value) && value >= 0;
    if (!item || !isDate(row.sold_date) || !Number.isFinite(capture) ||
        !missingCapture && !/(?:Z|[+-]\d{2}:\d{2})$/.test(row.captured_at) ||
        row.sold_date > new Date(capture).toISOString().slice(0, 10) ||
        !['card','grade','condition','listing_format'].every(key => typeof row[key] === 'string') ||
        !row.card.trim() || row.currency !== 'USD' || !priceBases.has(row.price_basis) ||
        ![null, true, false].includes(row.best_offer_accepted) ||
        !quantity(row.sold_price) || !quantity(row.shipping_cost)) {
      throw new Error('Unexpected public eBay sample row; no report was updated.');
    }
    return {
      item_id: item[1], sold_date: row.sold_date, card: row.card, grade: row.grade,
      condition: row.condition, listing_format: row.listing_format, currency: row.currency,
      displayed_price_usd: row.sold_price ?? null, shipping_cost_usd: row.shipping_cost ?? null,
      price_basis: row.price_basis, best_offer_accepted: row.best_offer_accepted,
      captured_at: missingCapture ? null : new Date(capture).toISOString(),
      ...(missingCapture ? { retrieved_at: retrievedAt.toISOString() } : {}), item_url: item[0],
    };
  });
}

export function summarizeSamples(samples) {
  const identities = new Map(), days = new Map();
  for (const { revision, rows } of samples) {
    for (const row of rows) {
      const key = `${row.item_id}:${row.sold_date}`;
      const old = identities.get(key);
      if (!old || (old.captured_at ?? old.retrieved_at) <= (row.captured_at ?? row.retrieved_at)) identities.set(key, { ...row, revision });
    }
  }
  const listings = [...identities.values()].sort((a,b) =>
    a.sold_date.localeCompare(b.sold_date) || a.item_id.localeCompare(b.item_id));
  for (const { sold_date } of listings) days.set(sold_date, (days.get(sold_date) ?? 0) + 1);
  const daily = [...days].map(([sold_date, distinct_listings]) => ({ sold_date, distinct_listings }));
  return { listings, daily };
}

function github(path) {
  try {
    return JSON.parse(execFileSync('gh', ['api', path], {
      encoding: 'utf8', env: { ...process.env, GH_PAGER: 'cat' },
      timeout: 45_000, maxBuffer: 2_000_000,
    }));
  } catch (error) {
    error.httpStatus = Number(/\(HTTP (\d{3})\)/.exec(error.stderr ?? '')?.[1]);
    throw error;
  }
}

function publicRequest(url, accept) {
  try {
    const response = execFileSync('curl', ['--fail', '--silent', '--show-error', '--max-time', '45',
      '--write-out', '\n%{http_code}', '--header', `Accept: ${accept}`, String(url)], {
      encoding: 'utf8', timeout: 50_000, maxBuffer: 2_000_000,
    });
    return response.slice(0, response.lastIndexOf('\n'));
  } catch (error) {
    error.httpStatus = Number(/\n(\d{3})\s*$/.exec(error.stdout ?? '')?.[1]) ||
      Number(/returned error: (50[234])\b/.exec(error.stderr ?? '')?.[1]);
    throw error;
  }
}

function publicPage() {
  return publicRequest(source, 'text/html');
}

function publicRows(cursor, revision) {
  const url = new URL(rowsEndpoint);
  for (const [key, value] of Object.entries({ cursor, revision, table: 'listings' })) {
    url.searchParams.set(key, value);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  return JSON.parse(publicRequest(url, 'application/json'));
}

export function parsePublicSample(html, readRows = publicRows, retained = [],
  wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), now = new Date()) {
  const payloads = [...html.matchAll(/<script\b[^>]*\bdata-directory-rows\b[^>]*>([\s\S]*?)<\/script>/g)]
    .map(match => JSON.parse(match[1])).filter(payload => payload.table === 'listings');
  const payload = payloads[0];
  if (payloads.length !== 1 || !['sample', 'browse'].includes(payload.data_access) ||
      !Number.isSafeInteger(payload.revision) || payload.revision < 1 ||
      typeof payload.has_more !== 'boolean' ||
      payload.data_access === 'sample' && payload.has_more ||
      !Array.isArray(payload.oversized_rows) || payload.oversized_rows.length) {
    throw new Error('Expected one complete public listings sample on the Jsonify page.');
  }
  const rows = normalizeSample(payload.rows, now);
  const browse = payload.data_access === 'browse';
  const publications = [...html.matchAll(/<[^>]+\bdata-output-publication\b[^>]*>\s*<time\b[^>]*\bdatetime=["']([^"']+)["']/g)];
  const published = publications[0]?.[1];
  if (publications.length > 1 || published !== undefined &&
      (!/(?:Z|[+-]\d{2}:\d{2})$/.test(published) || !Number.isFinite(Date.parse(published)) ||
        Date.parse(published) > now.getTime() + 300000)) throw new Error('Invalid public dataset publication time.');
  const publishedAt = published === undefined ? null : new Date(published).toISOString();
  const stableHash = value => createHash('sha256').update(JSON.stringify(value.map(({ retrieved_at, ...row }) => row))).digest('hex');
  let firstPageHash;
  if (browse) {
    if (!Number.isSafeInteger(payload.row_count) || payload.row_count < rows.length ||
        payload.row_count > 50 * maxPublicPages) {
      throw new Error('Invalid public browse row count or request limit.');
    }
    firstPageHash = stableHash(rows);
    const cached = retained.find(sample => sample.scope === 'public-browse' &&
      sample.source_rows === payload.row_count && sample.first_page_hash === firstPageHash &&
      (sample.published_at ?? null) === publishedAt &&
      sample.revision.startsWith(`jsonify-page:${payload.revision}:`));
    if (cached) return cached;
  }
  const cursors = new Set(), keys = new Set();
  const keyed = payload.rows.some(row => row.row_key !== undefined);
  let current = payload, requests = 1;
  while (true) {
    if (browse) {
      for (const row of current.rows) {
        if (keyed && (typeof row.row_key !== 'string' || !row.row_key.trim() || keys.has(row.row_key)) ||
            !keyed && row.row_key !== undefined) {
          throw new Error('Missing or repeated public browse row key.');
        }
        if (keyed) keys.add(row.row_key);
      }
      if (rows.length > payload.row_count) throw new Error('Public browse row count changed.');
    }
    if (!current.has_more) break;
    const cursor = current.next_cursor;
    if (typeof cursor !== 'string' || !cursor.trim() || cursors.has(cursor) ||
        rows.length >= payload.row_count || requests >= maxPublicPages) {
      throw new Error('Invalid public browse cursor or request limit.');
    }
    cursors.add(cursor);
    for (let attempt = 0; ; attempt++) {
      if (requests >= maxPublicPages) throw new Error('Public browse request limit reached.');
      requests++;
      try { current = readRows(cursor, payload.revision); break; }
      catch (error) {
        if (![502, 503, 504].includes(error.httpStatus) || attempt >= 2) throw error;
        wait(2000 * 2 ** attempt);
      }
    }
    if (!current || current.table !== 'listings' || current.data_access !== 'browse' ||
        current.revision !== payload.revision || typeof current.has_more !== 'boolean' ||
        current.row_count !== undefined && current.row_count !== payload.row_count ||
        !Array.isArray(current.oversized_rows) || current.oversized_rows.length) {
      throw new Error('Public browse publication changed or returned an incomplete page.');
    }
    rows.push(...normalizeSample(current.rows, now));
  }
  if (browse && rows.length !== payload.row_count) throw new Error('Public browse download is incomplete.');
  const hash = stableHash(rows);
  return { revision: `jsonify-page:${payload.revision}:${hash}`, rows,
    ...(publishedAt ? { published_at: publishedAt } : {}),
    ...(rows.some(row => row.captured_at === null) ? { capture_timestamps_complete: false } : {}),
    ...(browse ? { scope: 'public-browse', source_rows: payload.row_count,
      first_page_hash: firstPageHash, row_keys_provided: keyed } : {}) };
}

function latestCapture(samples) {
  return samples.flatMap(sample => sample.rows)
    .reduce((last, row) => last < row.captured_at ? row.captured_at : last, '');
}

export function updateSample(directory, read = github, now = new Date(), readPage = publicPage,
  readRows = publicRows) {
  let samples;
  try { samples = JSON.parse(readFileSync(join(directory, 'samples.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; samples = []; }
  if (!Array.isArray(samples) || samples.some(s =>
    !(revisionPattern.test(s.revision) || pageRevisionPattern.test(s.revision)) || !Array.isArray(s.rows))) {
    throw new Error('Invalid retained sample archive.');
  }
  const commits = read(`${endpoint}/commits?path=${encodeURIComponent(path)}&per_page=30`);
  if (!Array.isArray(commits) || !commits.length || commits.some(c => !revisionPattern.test(c.sha))) {
    throw new Error('Missing public sample revisions.');
  }
  const seen = new Set(samples.map(sample => sample.revision));
  let mirrorRemoved = false;
  for (const { sha } of commits.slice().reverse()) {
    if (seen.has(sha)) continue;
    let response;
    try { response = read(`${endpoint}/contents/${path}?ref=${sha}`); }
    catch (error) {
      if (error.httpStatus !== 404) throw error;
      // Path history includes deletion commits, which have no attachment to read.
      const commit = read(`${endpoint}/commits/${sha}`);
      if (!commit?.files?.some(file => file.filename === path && file.status === 'removed')) throw error;
      mirrorRemoved = true;
      continue;
    }
    if (response.encoding !== 'base64') throw new Error('Expected a public JSON sample attachment.');
    const rows = normalizeSample(JSON.parse(Buffer.from(response.content, 'base64').toString('utf8')), now);
    samples.push({ revision: sha, rows,
      ...(rows.some(row => row.captured_at === null) ? { capture_timestamps_complete: false } : {}) });
    seen.add(sha);
  }
  const mirrorCapture = latestCapture(samples.filter(sample => revisionPattern.test(sample.revision)));
  if (mirrorRemoved || !mirrorCapture || now.getTime() - Date.parse(mirrorCapture) > 30 * 3_600_000 ||
      samples.some(sample => sample.scope === 'public-browse')) {
    const sample = parsePublicSample(readPage(), readRows, samples, undefined, now);
    if (!seen.has(sample.revision) || sample.published_at && !samples.some(previous =>
      previous.revision === sample.revision && previous.published_at === sample.published_at)) {
      if (sample.scope === 'public-browse') {
        const key = row => JSON.stringify(fields.filter(field => field !== 'retrieved_at').map(field => row[field]));
        const retained = new Map();
        for (const previous of samples) for (const row of previous.rows) {
          const identity = key(row);
          retained.set(identity, (retained.get(identity) ?? 0) + 1);
        }
        sample.rows = sample.rows.filter(row => {
          const identity = key(row), count = retained.get(identity) ?? 0;
          if (!count) return true;
          retained.set(identity, count - 1);
          return false;
        });
      }
      samples.push(sample);
    }
  }
  const { listings, daily } = summarizeSamples(samples);
  const observations = samples.flatMap(({revision, rows}) => rows.map(row => ({ ...row, revision })));
  const lastCapture = latestCapture(samples) || null;
  const age = lastCapture === null ? null : now.getTime() - Date.parse(lastCapture);
  if (lastCapture !== null && (!Number.isFinite(age) || age < -5 * 60_000)) {
    throw new Error(`Public eBay sample capture is invalid (${lastCapture || 'missing'}); retained reports were not changed.`);
  }
  const coverage = {
    provider: 'Jsonify', marketplace: 'eBay US', source, license: 'CC BY 4.0',
    license_url: 'https://creativecommons.org/licenses/by/4.0/',
    revisions: samples.length, sample_rows: observations.length, distinct_listings: listings.length,
    last_capture_at: lastCapture,
    last_publication_at: samples.findLast(sample => sample.published_at)?.published_at ?? null,
    freshness: lastCapture === null || samples.at(-1)?.capture_timestamps_complete === false
      ? 'unknown' : age > 30 * 3_600_000 ? 'stale' : 'fresh',
    first_sold_date: daily[0].sold_date, last_sold_date: daily.at(-1).sold_date,
    coverage: 'Retained public samples and browse observations; not all eBay sales or TCGplayer sales. Distinct listing ID and sale date pairs, not units or unique transactions.',
    changes: 'Retained factual listing fields only; images and listing titles omitted. Repeated listing/date pairs count once in summaries. Displayed prices may not be the paid amount; no dollar totals.',
  };
  const complete = samples.findLast(sample => sample.scope === 'public-browse');
  if (complete) coverage.last_complete_publication = {
    revision: Number(complete.revision.split(':')[1]), rows: complete.source_rows,
    row_keys_provided: complete.row_keys_provided ?? true,
  };
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'samples.json'), `${JSON.stringify(samples, null, 2)}\n`);
  writeFileSync(join(directory, 'observations.csv'), csv(observations, [...fields, 'revision']));
  writeFileSync(join(directory, 'listings.csv'), csv(listings, [...fields, 'revision']));
  writeFileSync(join(directory, 'daily.csv'), csv(daily, ['sold_date', 'distinct_listings']));
  writeFileSync(join(directory, 'coverage.json'), `${JSON.stringify(coverage, null, 2)}\n`);
  return coverage;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const coverage = updateSample(resolve('reports/ebay-sample'));
  console.log(JSON.stringify(coverage, null, 2));
  if (coverage.freshness === 'stale') {
    const message = `Jsonify's newest public eBay sample capture (${coverage.last_capture_at}) is more than 30 hours old. Historical observations were retained; no fresh capture is available.`;
    console.warn(process.env.GITHUB_ACTIONS === 'true' ? `::warning::${message}` : message);
  }
  if (coverage.freshness === 'unknown') {
    const message = 'Public eBay rows omit source capture timestamps. Retrieval times are retained separately; source freshness is unknown.';
    console.warn(process.env.GITHUB_ACTIONS === 'true' ? `::warning::${message}` : message);
  }
}
