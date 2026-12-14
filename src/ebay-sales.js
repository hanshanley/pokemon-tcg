import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { csv } from './store.js';
import { productResolver, readProductCatalog } from './ebay-products.js';

const endpoint = 'https://silphcoanalytics.xyz/api/v3/sales';
const monthlyBudget = 1800;
const observationFields = ['sale_id', 'source_card_id', 'item_id', 'sold_date', 'source_sold_at',
  'reported_price_usd', 'marketplace', 'grade_key', 'finish', 'edition', 'language',
  'excluded', 'is_outlier', 'item_url', 'captured_at', 'source_generated_at',
  'product_id', 'product_name', 'set_name', 'collector_number', 'product_match_status'];

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return fallback; }
}

function saveJson(path, value) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value)}\n`);
  renameSync(`${path}.tmp`, path);
}

function date(value) {
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(parsed) &&
    new Date(parsed).toISOString().slice(0, 10) === value;
}

export function normalizeSales(payload, now) {
  if (payload?.contract !== 'sales.v2' || !Array.isArray(payload.data?.rows) ||
      payload.data.rows.length > 50 ||
      payload.data.next_cursor !== null && typeof payload.data.next_cursor !== 'string' ||
      payload.data.next_cursor === '' || payload.data.truncated ||
      payload.warnings?.length || !Number.isFinite(Date.parse(payload.generated_at)) ||
      Date.parse(payload.generated_at) > now.getTime() + 300000) {
    throw new Error('Invalid, truncated, or changed public sales response.');
  }
  return payload.data.rows.map(row => {
    const url = typeof row.url === 'string' &&
      /^https:\/\/www\.ebay\.(?:com|ca|de|it|co\.uk|com\.au|com\.hk|com\.my|com\.sg)\/itm\/(\d+)(?:[?#].*)?$/.exec(row.url);
    const soldDate = typeof row.sold_at === 'string' && row.sold_at.slice(0, 10);
    if (row.url !== null && !url || !/^ebay(?:_[a-z]{2})?$/.test(row.marketplace) ||
        typeof row.sale_id !== 'string' || !/^[a-z0-9_]+:[a-z0-9:_-]+$/i.test(row.sale_id) ||
        typeof row.tcg_card_id !== 'string' || !row.tcg_card_id.trim() ||
        !soldDate || !date(soldDate) || soldDate > now.toISOString().slice(0, 10) ||
        row.price_usd !== null && (!Number.isFinite(row.price_usd) || row.price_usd < 0) ||
        !['grade_key', 'finish', 'edition', 'language', 'title'].every(key =>
          row[key] == null || typeof row[key] === 'string') ||
        !['excluded', 'is_outlier'].every(key => row[key] == null || typeof row[key] === 'boolean')) {
      throw new Error('Invalid public eBay sale record; no page was retained.');
    }
    return { sale_id: row.sale_id, source_card_id: row.tcg_card_id, item_id: url?.[1] ?? null,
      sold_date: soldDate, source_sold_at: row.sold_at, reported_price_usd: row.price_usd,
      marketplace: row.marketplace, grade_key: row.grade_key ?? null, finish: row.finish ?? null,
      edition: row.edition ?? null, language: row.language ?? null,
      excluded: row.excluded ?? null, is_outlier: row.is_outlier ?? null,
      item_url: row.url, title: row.title ?? '', captured_at: now.toISOString(),
      source_generated_at: payload.generated_at };
  });
}

export function catalogQueue(products, progress) {
  const lanes = new Map();
  for (const product of [...products].sort((a, b) => a.product_id - b.product_id)) {
    const lane = `${product.category_id}:${Boolean(product.number)}`;
    if (!lanes.has(lane)) lanes.set(lane, new Map());
    const groups = lanes.get(lane);
    if (!groups.has(product.group_id)) groups.set(product.group_id, []);
    groups.get(product.group_id).push(product);
  }
  const sequences = [...lanes.values()].map(groups => {
    const sequence = [], lists = [...groups.values()];
    const maximum = Math.max(...lists.map(group => group.length));
    for (let i = 0; i < maximum; i++) for (const group of lists) if (group[i]) sequence.push(group[i]);
    return sequence;
  });
  const ordered = [];
  for (let i = 0; ordered.length < products.length; i++) {
    for (const sequence of sequences) if (sequence[i]) ordered.push(sequence[i]);
  }
  return ordered.filter(product => !progress[product.product_id]);
}

async function requestSales(params) {
  const url = new URL(endpoint);
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  const response = await fetch(url, { signal: AbortSignal.timeout(45000), headers: {
    Accept: 'application/json',
    'User-Agent': 'pokemon-tcg-sales/0.1 (+https://github.com/hanshanley/pokemon-tcg)',
  } });
  const remaining = response.headers.get('x-quota-remaining');
  return { status: response.status, quotaRemaining: remaining === null ? null : Number(remaining),
    payload: response.ok || response.status === 400 ? await response.json() : null };
}

export function salesReports(directory, products, state, observations) {
  const resolver = productResolver(products), enriched = observations.map(row => {
    const grade = /^(PSA|BGS|CGC|SGC):(.+)$/i.exec(row.grade_key ?? '');
    const identity = resolver({ card: row.title, grade: grade ? `${grade[1]} ${grade[2]}` : 'raw' },
      { en: 'English', ja: 'Japanese' }[row.language] ?? 'unsupported');
    return { ...row, ...Object.fromEntries(['product_id', 'product_name', 'set_name',
      'collector_number', 'product_match_status'].map(key => [key, identity[key]])) };
  });
  const identities = new Map();
  for (const row of enriched.filter(row => row.item_id !== null)) {
    const key = `${row.item_id}:${row.sold_date}`;
    if (!identities.has(key)) identities.set(key, []);
    identities.get(key).push(row);
  }
  const listings = [...identities.values()].map(rows => {
    if (new Set(rows.map(row => row.source_card_id)).size > 1 ||
        new Set(rows.map(row => row.product_id).filter(Boolean)).size > 1) {
      for (const row of rows) {
        row.product_id = null; row.product_name = null; row.set_name = null; row.collector_number = null;
        row.product_match_status = 'conflicting_provider_products';
      }
    }
    return rows.reduce((a, b) => a.captured_at > b.captured_at ? a : b);
  }).sort((a, b) => a.sold_date.localeCompare(b.sold_date) || a.item_id.localeCompare(b.item_id));
  const days = new Map();
  for (const row of listings) days.set(row.sold_date, (days.get(row.sold_date) ?? 0) + 1);
  const checked = Object.values(state.progress);
  const inventory = products.map(product => ({ ...product,
    query_status: state.progress[product.product_id]?.status ?? 'not_checked',
    last_query_at: state.progress[product.product_id]?.checked_at ?? null }));
  const coverage = { provider: 'SilphCo Analytics', source: endpoint, generated_at: state.updated_at,
    catalog_products: products.length, catalog_source_build: products[0]?.source_build,
    products_queried: products.filter(product => state.progress[product.product_id]).length,
    products_without_returned_rows: checked.filter(p => p.status === 'no_rows_or_unsupported').length,
    products_unsupported_by_provider: checked.filter(p => p.status === 'unsupported_provider_id').length,
    pending_cursors: checked.filter(p => p.status === 'paginating').length,
    observations: observations.length, distinct_listing_dates: listings.length,
    unlinked_observations: enriched.filter(row => row.item_id === null).length,
    observed_provider_cards: new Set(enriched.map(row => row.source_card_id)).size,
    matched_catalog_products: new Set(enriched.map(row => row.product_id).filter(Boolean)).size,
    latest_retained_sale_date: enriched.map(row => row.sold_date).sort().at(-1) ?? null,
    quota_month: state.month, monthly_requests: state.monthly_requests, monthly_request_cap: monthlyBudget,
    stop_reason: state.stop_reason, marketplace_completeness: 'partial_provider_records',
    source_timezone: 'Not reported; source_sold_at is preserved without assuming UTC.',
    notes: ['All current English/Japanese catalog IDs, including sealed, trainer and energy products, are queued; source support is not guaranteed.',
      'Reads use the provider default public tape and source=ebay. Date-filtered and set-wide API reads failed live validation and are not used. No unlimited-history or all-country coverage is asserted.',
      'No rows can mean unsupported identity or missing coverage, never certified zero sales.',
      'Product matches use provider listing titles, not independently verified listing identities; query-target IDs are not asserted as matches.',
      'Counts are distinct listing/date pairs, not transactions or units. Prices are provider-reported USD amounts, not independently verified paid totals.',
      'Captured and generated timestamps do not certify new sales or source completeness. No revenue totals are computed.',
      'This archive is separate from Jsonify and TCGplayer; overlapping records must not be added together.'],
    attribution: 'Data: SilphCo Analytics, https://silphcoanalytics.xyz/terms',
    downloads: ['observations.csv.gz', 'listings.csv.gz', 'daily.csv', 'catalog-coverage.csv.gz', 'observations.jsonl.gz', 'state.json'] };
  writeFileSync(join(directory, 'observations.csv.gz'), gzipSync(csv(enriched, observationFields)));
  writeFileSync(join(directory, 'listings.csv.gz'), gzipSync(csv(listings, observationFields)));
  writeFileSync(join(directory, 'daily.csv'), csv([...days].map(([sold_date, distinct_listing_dates]) =>
    ({ sold_date, distinct_listing_dates })), ['sold_date', 'distinct_listing_dates']));
  writeFileSync(join(directory, 'catalog-coverage.csv.gz'), gzipSync(csv(inventory,
    [...Object.keys(products[0]), 'query_status', 'last_query_at'])));
  saveJson(join(directory, 'coverage.json'), coverage);
  return coverage;
}

export async function collectSales(directory, products, { maxRequests = 50, now = new Date(),
  read = requestSales, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 500 || !products.length) {
    throw new Error('Expected a nonempty catalog and a request budget of 1-500.');
  }
  mkdirSync(directory, { recursive: true });
  const statePath = join(directory, 'state.json'), archivePath = join(directory, 'observations.jsonl.gz');
  const state = readJson(statePath, { version: 1, month: now.toISOString().slice(0, 7),
    monthly_requests: 0, progress: {}, cursors_seen: {} });
  if (state.version !== 1 || !/^\d{4}-\d{2}$/.test(state.month) ||
      !Number.isSafeInteger(state.monthly_requests) || state.monthly_requests < 0 ||
      !state.progress || !state.cursors_seen || existsSync(statePath) !== existsSync(archivePath)) {
    throw new Error('Missing or invalid saved sales checkpoint; refusing to reset the quota or archive.');
  }
  if (state.month !== now.toISOString().slice(0, 7)) {
    state.month = now.toISOString().slice(0, 7); state.monthly_requests = 0;
  }
  const observations = existsSync(archivePath) ? gunzipSync(readFileSync(archivePath)).toString('utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const hash = row => createHash('sha256').update(JSON.stringify(Object.fromEntries(
    Object.entries(row).filter(([key]) => !['captured_at', 'source_generated_at'].includes(key))))).digest('hex');
  const seen = new Set(observations.map(hash));
  if (!existsSync(archivePath)) writeFileSync(archivePath, gzipSync(''));
  const pending = Object.entries(state.progress).filter(([, p]) => p.status === 'paginating')
    .map(([id]) => products.find(p => p.product_id === Number(id))).filter(Boolean);
  const fresh = catalogQueue(products, state.progress);
  const refresh = products.filter(p => state.progress[p.product_id] &&
    state.progress[p.product_id].status !== 'paginating' &&
    (state.progress[p.product_id].status !== 'unsupported_provider_id' ||
      now.getTime() - Date.parse(state.progress[p.product_id].checked_at) >= 30 * 86400000) &&
    state.progress[p.product_id].checked_at.slice(0, 10) < now.toISOString().slice(0, 10))
    .sort((a, b) => state.progress[a.product_id].checked_at.localeCompare(state.progress[b.product_id].checked_at));
  const queue = [];
  for (let i = 0; i < Math.max(fresh.length, pending.length, refresh.length); i++) {
    for (const list of [fresh, pending, refresh]) if (list[i]) queue.push(list[i]);
  }
  state.stop_reason = 'request_budget';
  let requests = 0;
  const started = Date.now(), deadline = started + 24 * 60000;
  try {
    while (queue.length && requests < maxRequests && state.monthly_requests < monthlyBudget) {
      if (Date.now() >= deadline) { state.stop_reason = 'time_budget'; break; }
      const product = queue.shift(), id = product.product_id;
      const progress = state.progress[id]?.status === 'paginating' ? state.progress[id] : { cursor: null, rows: 0 };
      const params = { ids: String(id), source: 'ebay', limit: '50', cursor: progress.cursor };
      requests++; state.monthly_requests++;
      state.updated_at = now.toISOString();
      saveJson(statePath, state);
      const response = await read(params);
      if (response.status === 429) { state.stop_reason = 'provider_rate_or_quota_limit'; break; }
      const invalid = response.payload?.error?.details?.invalid;
      if (response.status === 400 && response.payload?.contract === 'error.v1' &&
          response.payload.error.code === 'invalid_query' && Array.isArray(invalid) && invalid.length === 1 &&
          invalid[0].reason === 'unmapped_tcgplayer_id' && invalid[0].input === String(id) &&
          invalid[0].tcgplayer_id === id && !progress.cursor) {
        state.progress[id] = { cursor: null, rows: 0, checked_at: now.toISOString(), status: 'unsupported_provider_id' };
        saveJson(statePath, state);
        if (queue.length && requests < maxRequests) await wait(1000);
        continue;
      }
      if (response.status !== 200) throw new Error(`Public sales for product ${id} returned HTTP ${response.status}; collection stopped without retries.`);
      const captured = new Date(now.getTime() + Date.now() - started);
      const rows = normalizeSales(response.payload, captured), cursor = response.payload.data.next_cursor;
      const cursors = state.cursors_seen[id] ?? [];
      if (cursor && (cursor === progress.cursor || cursors.includes(cursor))) throw new Error('Repeated public sales cursor.');
      const fresh = rows.filter(row => {
        const key = hash(row); if (seen.has(key)) return false; seen.add(key); return true;
      });
      if (fresh.length) {
        appendFileSync(archivePath, gzipSync(`${fresh.map(row => JSON.stringify(row)).join('\n')}\n`));
        observations.push(...fresh);
      }
      state.progress[id] = { cursor, rows: progress.rows + rows.length,
        checked_at: captured.toISOString(), status: cursor ? 'paginating' :
          progress.rows + rows.length ? 'tape_read_not_marketplace_complete' : 'no_rows_or_unsupported' };
      if (cursor) { state.cursors_seen[id] = [...cursors, cursor]; queue.push(product); }
      else delete state.cursors_seen[id];
      saveJson(statePath, state);
      if (typeof response.quotaRemaining === 'number' && Number.isFinite(response.quotaRemaining) && response.quotaRemaining <= 0) {
        state.stop_reason = 'provider_rate_or_quota_limit'; break;
      }
      if (queue.length && requests < maxRequests) await wait(1000);
    }
    if (state.monthly_requests >= monthlyBudget) state.stop_reason = 'project_monthly_quota';
    else if (!queue.length) state.stop_reason = 'catalog_pass_read_not_marketplace_complete';
  } catch (error) {
    state.stop_reason = 'source_error'; throw error;
  } finally {
    state.updated_at = new Date(now.getTime() + Date.now() - started).toISOString(); saveJson(statePath, state);
    salesReports(directory, products, state, observations);
  }
  return readJson(join(directory, 'coverage.json'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const response = await fetch('https://github.com/hanshanley/pokemon-tcg/releases/download/daily-volume/pokemon-product-catalog.csv.gz',
      { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error(`Catalog download returned HTTP ${response.status}.`);
    const products = readProductCatalog(Buffer.from(await response.arrayBuffer()));
    console.log(JSON.stringify(await collectSales(resolve('reports/ebay-sales'), products,
      { maxRequests: Number(process.env.EBAY_SALES_MAX_REQUESTS ?? 50) }), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
