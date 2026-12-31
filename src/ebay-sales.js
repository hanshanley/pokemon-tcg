import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { csv } from './store.js';
import { productResolver, readProductCatalog } from './ebay-products.js';
import { discoverQueryIdentities, reconcileQueryIdentities } from './ebay-identities.js';

const endpoint = 'https://silphcoanalytics.xyz/api/v3/sales';
const monthlyBudget = 1800;
const scopeSize = batch => batch.query_ids?.length ?? batch.product_ids.length;
const observationFields = ['sale_id', 'source_card_id', 'item_id', 'sold_date', 'source_sold_at',
  'reported_price_usd', 'marketplace', 'grade_key', 'finish', 'edition', 'stamp', 'language',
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

export function normalizeSales(payload, now, maxRows = 50) {
  if (payload?.contract !== 'sales.v2' || !Array.isArray(payload.data?.rows) ||
      payload.data.rows.length > maxRows ||
      payload.data.next_cursor !== null && typeof payload.data.next_cursor !== 'string' ||
      payload.data.next_cursor === '' || payload.data.truncated ||
      payload.warnings?.length || !Number.isFinite(Date.parse(payload.generated_at)) ||
      Date.parse(payload.generated_at) > now.getTime() + 300000) {
    throw new Error('Invalid, truncated, or changed public sales response.');
  }
  return payload.data.rows.map((row, index) => {
    const url = typeof row.url === 'string' &&
      /^https:\/\/www\.ebay\.(?:com|ca|de|it|co\.uk|com\.au|com\.hk|com\.my|com\.sg)\/itm\/(\d+)(?:[?#].*)?$/.exec(row.url);
    const soldDate = typeof row.sold_at === 'string' && row.sold_at.slice(0, 10);
    if (row.url !== null && !url || !/^ebay(?:_[a-z]{2})?$/.test(row.marketplace) ||
        typeof row.sale_id !== 'string' || !/^\S{1,512}$/.test(row.sale_id) ||
        typeof row.tcg_card_id !== 'string' || !row.tcg_card_id.trim() ||
        !soldDate || !date(soldDate) || soldDate > now.toISOString().slice(0, 10) ||
        row.price_usd !== null && (!Number.isFinite(row.price_usd) || row.price_usd < 0) ||
        !['grade_key', 'finish', 'edition', 'stamp', 'language', 'title'].every(key =>
          row[key] == null || typeof row[key] === 'string') ||
        !['excluded', 'is_outlier'].every(key => row[key] == null || typeof row[key] === 'boolean')) {
      throw new Error(`Invalid public eBay sale at row ${index}, card ${row.tcg_card_id}, sale ${row.sale_id}; no page was retained.`);
    }
    return { sale_id: row.sale_id, source_card_id: row.tcg_card_id, item_id: url?.[1] ?? null,
      sold_date: soldDate, source_sold_at: row.sold_at, reported_price_usd: row.price_usd,
      marketplace: row.marketplace, grade_key: row.grade_key ?? null, finish: row.finish ?? null,
      edition: row.edition ?? null, stamp: row.stamp ?? null, language: row.language ?? null,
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
    const sequence = [], byGroup = [...groups.values()].sort((a, b) => Number(a[0].group_id) - Number(b[0].group_id));
    const lists = [];
    for (let first = 0, last = byGroup.length - 1; first <= last; first++, last--) {
      lists.push(byGroup[last]);
      if (first < last) lists.push(byGroup[first]);
    }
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
  const cost = response.headers.get('x-quota-cost');
  return { status: response.status, quotaRemaining: remaining === null ? null : Number(remaining),
    quotaCost: cost === null ? null : Number(cost),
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
  const observedSourceCards = new Set(enriched.map(row => row.source_card_id));
  const inventory = products.map(product => ({ ...product,
    query_status: state.progress[product.product_id]?.status ?? 'not_checked',
    preferred_query_input: state.query_ids?.[product.product_id]?.id ?? String(product.product_id),
    last_query_at: state.progress[product.product_id]?.checked_at ?? null,
    last_head_query_at: state.head_checks?.[`${product.product_id}:${state.query_ids?.[product.product_id]?.id ?? product.product_id}`] ?? null }));
  const coverage = { provider: 'SilphCo Analytics', source: endpoint, generated_at: state.updated_at,
    last_successful_sales_read_at: state.last_successful_sales_read_at ?? null,
    catalog_products: products.length, catalog_source_build: products[0]?.source_build,
    products_queried: products.filter(product => state.progress[product.product_id]).length,
    products_without_returned_rows: checked.filter(p => p.status === 'no_rows_or_unsupported').length,
    products_with_unmapped_query_ids: checked.filter(p => p.status === 'unmapped_query_id').length,
    pending_cursors: Object.values(state.batches).filter(batch => batch.cursor).length,
    pending_refresh_cursors: Object.values(state.batches).filter(batch => batch.refresh && batch.cursor).length,
    products_head_queried_today: inventory.filter(product =>
      product.last_head_query_at?.slice(0, 10) === state.updated_at.slice(0, 10)).length,
    observed_source_heads_queried_today: Object.values(state.source_head_checks ?? {}).filter(checkedAt =>
      checkedAt.slice(0, 10) === state.updated_at.slice(0, 10)).length,
    pending_batches: Object.keys(state.batches).length,
    failed_batches: Object.values(state.batches).filter(batch => batch.retry_after).length,
    source_errors_in_last_run: state.source_errors_in_last_run ?? 0,
    verified_query_aliases: Object.keys(state.query_ids ?? {}).length,
    query_aliases_with_retained_rows: Object.values(state.query_ids ?? {}).filter(identity => observedSourceCards.has(identity.id)).length,
    identity_discovery_error: state.identity_discovery?.last_error ?? null,
    observations: observations.length, distinct_listing_dates: listings.length,
    unlinked_observations: enriched.filter(row => row.item_id === null).length,
    observed_provider_cards: observedSourceCards.size,
    matched_catalog_products: new Set(enriched.map(row => row.product_id).filter(Boolean)).size,
    latest_retained_sale_date: enriched.map(row => row.sold_date).sort().at(-1) ?? null,
    quota_month: state.month, monthly_requests: state.monthly_requests,
    monthly_reserved_units: state.monthly_units, monthly_unit_cap: monthlyBudget,
    last_run_unit_budget: state.last_run_unit_budget ?? null,
    stop_reason: state.stop_reason, marketplace_completeness: 'partial_provider_records',
    source_timezone: 'Not reported; source_sold_at is preserved without assuming UTC.',
    notes: ['All current English/Japanese catalog IDs, including sealed, trainer and energy products, are queued; source support is not guaranteed.',
      'Reads use the provider default public tape and source=ebay. Date-filtered and set-wide API reads failed live validation and are not used. No unlimited-history or all-country coverage is asserted.',
      'No rows can mean unsupported identity or missing coverage, never certified zero sales.',
      'Batch responses can silently omit unresolved query IDs. A read batch is not evidence that every requested product was resolved; unmapped IDs do not prove unsupported products.',
      'Verified query aliases use provider language, set and unique collector number; they recover acquisition IDs, not independently verified listing-product matches.',
      'Product matches use provider listing titles, not independently verified listing identities; query-target IDs are not asserted as matches.',
      'Counts are distinct listing/date pairs, not transactions or units. Prices are provider-reported USD amounts, not independently verified paid totals.',
      'Captured and generated timestamps do not certify new sales or source completeness. No revenue totals are computed.',
      'Head queries run separately from older history cursors. Head-query timestamps measure requests, not resolved products or current source coverage.',
      'Refresh-focused passes also query already-observed provider IDs independently of catalog mappings; these requests do not establish canonical product identities.',
      'This archive is separate from Jsonify and TCGplayer; overlapping records must not be added together.'],
    attribution: 'Data: SilphCo Analytics, https://silphcoanalytics.xyz/terms',
    downloads: ['observations.csv.gz', 'listings.csv.gz', 'daily.csv', 'catalog-coverage.csv.gz', 'observations.jsonl.gz',
      'query-identities.csv.gz', 'state.json', ...(existsSync(join(directory, 'identity-observations.jsonl.gz')) ? ['identity-observations.jsonl.gz'] : []),
      ...(existsSync(join(directory, 'source-probes.jsonl.gz')) ? ['source-probes.jsonl.gz'] : [])] };
  writeFileSync(join(directory, 'observations.csv.gz'), gzipSync(csv(enriched, observationFields)));
  writeFileSync(join(directory, 'listings.csv.gz'), gzipSync(csv(listings, observationFields)));
  writeFileSync(join(directory, 'daily.csv'), csv([...days].map(([sold_date, distinct_listing_dates]) =>
    ({ sold_date, distinct_listing_dates })), ['sold_date', 'distinct_listing_dates']));
  writeFileSync(join(directory, 'catalog-coverage.csv.gz'), gzipSync(csv(inventory,
    [...Object.keys(products[0]), 'query_status', 'preferred_query_input', 'last_query_at', 'last_head_query_at'])));
  writeFileSync(join(directory, 'query-identities.csv.gz'), gzipSync(csv(
    Object.entries(state.query_ids ?? {}).map(([product_id, identity]) => ({ product_id, ...identity,
      has_retained_source_rows: observedSourceCards.has(identity.id) })),
    ['product_id', 'id', 'source_set', 'verified_at', 'basis', 'has_reported_market_data', 'has_retained_source_rows'])));
  saveJson(join(directory, 'coverage.json'), coverage);
  return coverage;
}

export function reconcileSalesReports(directory, products) {
  const state = readJson(join(directory, 'state.json'));
  if (!state || state.version !== 2 || !state.progress || !state.batches ||
      !Number.isSafeInteger(state.monthly_units) || state.monthly_units < 0 ||
      !Number.isSafeInteger(state.monthly_requests) || state.monthly_requests < 0 ||
      !Array.isArray(products) || !products.length ||
      !Number.isFinite(Date.parse(state.updated_at))) {
    throw new Error('Missing or invalid saved sales checkpoint or catalog; refusing to regenerate reports.');
  }
  if ((Object.keys(state.query_ids ?? {}).length || Object.keys(state.identity_discovery?.groups ?? {}).length) &&
      !existsSync(join(directory, 'identity-observations.jsonl.gz'))) {
    throw new Error('Missing saved identity observations; refusing to discard provenance.');
  }
  const raw = gunzipSync(readFileSync(join(directory, 'observations.jsonl.gz'))).toString('utf8').trim();
  if (!raw) throw new Error('No retained observations; refusing metadata-only reports.');
  return salesReports(directory, products, state, raw.split('\n').map(line => JSON.parse(line)));
}

export async function collectSales(directory, products, { maxRequests = 50, maxUnits = 50, batchSize = 50,
  identityRequests = 0, readIdentities, mode = 'balanced', focus = 'discovery', preserveDailyBudget = false,
  refreshObservedSources = false,
  now = new Date(), read = requestSales,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 500 ||
      !Number.isSafeInteger(maxUnits) || maxUnits < 1 || maxUnits > monthlyBudget ||
      !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 50 ||
      !Number.isSafeInteger(identityRequests) || identityRequests < 0 || identityRequests > 100 ||
      !['discovery', 'backfill', 'refresh'].includes(focus) ||
      !['balanced', 'discover'].includes(mode) || !products.length) {
    throw new Error('Expected a catalog, 1-500 requests, 1-1800 units, 1-50 IDs per batch and balanced/discover mode.');
  }
  mkdirSync(directory, { recursive: true });
  const statePath = join(directory, 'state.json'), archivePath = join(directory, 'observations.jsonl.gz');
  const state = readJson(statePath, { version: 2, month: now.toISOString().slice(0, 7),
    monthly_requests: 0, monthly_units: 0, progress: {}, batches: {}, next_batch: 0 });
  if (![1, 2].includes(state.version) || !/^\d{4}-\d{2}$/.test(state.month) ||
      !Number.isSafeInteger(state.monthly_requests) || state.monthly_requests < 0 ||
      !state.progress || existsSync(statePath) !== existsSync(archivePath)) {
    throw new Error('Missing or invalid saved sales checkpoint; refusing to reset the quota or archive.');
  }
  if ((Object.keys(state.query_ids ?? {}).length || Object.keys(state.identity_discovery?.groups ?? {}).length) &&
      !existsSync(join(directory, 'identity-observations.jsonl.gz'))) {
    throw new Error('Missing saved identity observations; refusing to discard provenance.');
  }
  if (state.version === 1) {
    state.version = 2; state.monthly_units = state.monthly_requests;
    state.batches = {}; state.next_batch = 0;
    for (const [id, progress] of Object.entries(state.progress)) {
      if (progress.status === 'unsupported_provider_id') progress.status = 'unmapped_query_id';
      if (progress.status !== 'paginating') continue;
      const key = `legacy-${id}`;
      state.batches[key] = { id: key, product_ids: [Number(id)], cursor: progress.cursor,
        rows: progress.rows, seen: state.cursors_seen?.[id] ?? [] };
      progress.batch_id = key;
    }
    delete state.cursors_seen;
  }
  if (!Number.isSafeInteger(state.monthly_units) || state.monthly_units < 0 ||
      !state.batches || !Number.isSafeInteger(state.next_batch) || state.next_batch < 0 ||
      Object.values(state.batches).some(batch => !Array.isArray(batch.product_ids) ||
        (batch.source_refresh
          ? !batch.refresh || batch.product_ids.length !== 0 || !batch.query_ids?.length
          : !batch.product_ids.length) ||
        scopeSize(batch) > 50 || !Array.isArray(batch.seen) ||
        batch.query_ids && (!Array.isArray(batch.query_ids) || !batch.source_refresh && batch.query_ids.length !== batch.product_ids.length ||
          batch.query_ids.some(id => typeof id !== 'string' || !/^[a-z0-9_.:-]+$/i.test(id))))) {
    throw new Error('Invalid saved batch or quota checkpoint; refusing to discard pending work.');
  }
  if (state.month !== now.toISOString().slice(0, 7)) {
    state.month = now.toISOString().slice(0, 7); state.monthly_requests = 0; state.monthly_units = 0;
  }
  if (preserveDailyBudget) {
    const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate() - now.getUTCDate() + 1;
    const remaining = Math.max(0, monthlyBudget - state.monthly_units);
    const reservedScope = mode === 'balanced' && focus === 'backfill' ? Math.max(0,
      ...Object.values(state.batches).filter(batch =>
        (!batch.retry_after || Date.parse(batch.retry_after) <= now.getTime()) &&
        scopeSize(batch) <= maxUnits && scopeSize(batch) <= remaining - (days - 1))
        .map(scopeSize)) : 0;
    maxUnits = Math.min(maxUnits, remaining, Math.max(reservedScope, 1, Math.floor(remaining / days)));
  }
  state.last_run_unit_budget = maxUnits;
  const observations = existsSync(archivePath) ? gunzipSync(readFileSync(archivePath)).toString('utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const hash = row => createHash('sha256').update(JSON.stringify(Object.fromEntries(
    Object.entries({ ...row, stamp: row.stamp ?? null })
      .filter(([key]) => !['captured_at', 'source_generated_at'].includes(key))
      .sort(([a], [b]) => a.localeCompare(b))))).digest('hex');
  const seen = new Set(observations.map(hash));
  state.head_checks ??= {};
  state.source_head_checks ??= {};
  reconcileQueryIdentities(directory, products, state);
  if (!existsSync(archivePath)) writeFileSync(archivePath, gzipSync(''));
  const started = Date.now(), deadline = started + 24 * 60000;
  const beforeIdentityUnits = state.monthly_units, beforeIdentityRequests = state.monthly_requests;
  const available = Math.min(maxUnits, monthlyBudget - state.monthly_units);
  const backfillReservation = mode === 'balanced' && focus === 'backfill' ? Math.max(0,
    ...Object.values(state.batches).filter(batch =>
      (!batch.retry_after || Date.parse(batch.retry_after) <= now.getTime()) && scopeSize(batch) <= available)
      .map(scopeSize)) : 0;
  // Leave room for independent sales reads up to the three-failure cutoff.
  const pacedReads = preserveDailyBudget ? Math.min(3, maxRequests, available) : 0;
  const salesReservation = Math.max(backfillReservation, pacedReads);
  let identityFailure;
  if (identityRequests && state.monthly_units < monthlyBudget) {
    try {
      await discoverQueryIdentities(directory, products, state, {
        maxRequests: Math.min(identityRequests, maxRequests - Math.max(pacedReads, Number(backfillReservation > 0))),
        maxUnits: maxUnits - salesReservation,
        now, read: readIdentities, wait, deadline, checkpoint: () => saveJson(statePath, state),
      });
    } catch (error) {
      if (error.fatal || [401, 403, 429].includes(error.status)) identityFailure = error;
      else console.warn(error.message);
    }
  }
  // Size only new batches against the actual post-discovery budget. Saved cursors
  // must keep their original query scope.
  if (pacedReads > 1) {
    const salesUnits = available - (state.monthly_units - beforeIdentityUnits);
    batchSize = Math.min(batchSize, Math.max(1, Math.floor(salesUnits / pacedReads)));
  }
  const allBatches = Object.values(state.batches);
  const nativeFallbackInputs = new Set(allBatches.filter(batch => batch.native_fallback)
    .flatMap(batch => batch.product_ids));
  const pending = allBatches.filter(batch => !batch.retry_after || Date.parse(batch.retry_after) <= now.getTime());
  const activeInputs = new Set(allBatches.flatMap(batch => batch.product_ids.map((id, i) =>
    `${id}:${batch.query_ids?.[i] ?? id}`)));
  const refreshingInputs = new Set(allBatches.filter(batch => batch.refresh).flatMap(batch =>
    batch.product_ids.map((id, i) => `${id}:${batch.query_ids?.[i] ?? id}`)));
  const unreadInputs = new Set(allBatches.filter(batch => !batch.refresh && !batch.cursor && !batch.rows).flatMap(batch =>
    batch.product_ids.map((id, i) => `${id}:${batch.query_ids?.[i] ?? id}`)));
  const deferredInputs = new Set(allBatches.filter(batch => batch.retry_after && Date.parse(batch.retry_after) > now.getTime())
    .flatMap(batch => batch.product_ids.map((id, i) => `${id}:${batch.query_ids?.[i] ?? id}`)));
  const queryKey = product => `${product.product_id}:${state.query_ids?.[product.product_id]?.id ?? product.product_id}`;
  const recordProgress = (batch, i, update, replace = false) => {
    const id = batch.product_ids[i], query = batch.query_ids[i], preferred = state.query_ids?.[id]?.id;
    if (preferred && preferred !== query && state.progress[id]?.query_id === preferred) return;
    state.progress[id] = { ...(replace ? {} : state.progress[id]), query_id: query, ...update };
  };
  const makeBatches = (rows, refresh = false) => {
    const batches = [];
    for (let i = 0; i < rows.length; i += batchSize) {
      const members = rows.slice(i, i + batchSize);
      batches.push({ product_ids: members.map(p => p.product_id),
        query_ids: members.map(p => state.query_ids?.[p.product_id]?.id ?? String(p.product_id)),
        cursor: null, rows: 0, seen: [], ...(refresh ? { refresh: true } : {}) });
    }
    return batches;
  };
  const discoveryProgress = { ...state.progress };
  for (const product of products) {
    const alias = state.query_ids?.[product.product_id]?.id;
    if (alias && !activeInputs.has(`${product.product_id}:${alias}`) &&
        (state.progress[product.product_id]?.query_id ?? String(product.product_id)) !== alias) {
      delete discoveryProgress[product.product_id];
    }
  }
  const candidates = catalogQueue(products, discoveryProgress);
  const aliases = makeBatches(candidates.filter(product => state.query_ids?.[product.product_id]).sort((a, b) =>
    Number(Boolean(state.query_ids?.[b.product_id]?.has_reported_market_data)) -
      Number(Boolean(state.query_ids?.[a.product_id]?.has_reported_market_data))));
  const native = makeBatches(candidates.filter(product => !state.query_ids?.[product.product_id]));
  const fresh = [];
  for (let i = 0; i < Math.max(aliases.length, native.length); i++) {
    if (aliases[i]) fresh.push(aliases[i]);
    if (native[i]) fresh.push(native[i]);
  }
  const freshTargets = new Set(fresh.flatMap(batch => batch.product_ids));
  const refresh = makeBatches(products.filter(p => state.progress[p.product_id] &&
    !freshTargets.has(p.product_id) &&
    !refreshingInputs.has(queryKey(p)) && !unreadInputs.has(queryKey(p)) && !deferredInputs.has(queryKey(p)) &&
    (state.progress[p.product_id].status !== 'unmapped_query_id' ||
      now.getTime() - Date.parse(state.progress[p.product_id].checked_at) >= 30 * 86400000) &&
    (state.head_checks[queryKey(p)] ?? '').slice(0, 10) < now.toISOString().slice(0, 10))
    .sort((a, b) => (state.head_checks[queryKey(a)] ?? '').localeCompare(state.head_checks[queryKey(b)] ?? '') ||
      Number(Boolean(state.query_ids?.[b.product_id]?.has_reported_market_data)) -
      Number(Boolean(state.query_ids?.[a.product_id]?.has_reported_market_data))), true);
  const activeSourceInputs = new Set(allBatches.filter(batch =>
    batch.retry_after && Date.parse(batch.retry_after) > now.getTime() || !batch.cursor && !batch.rows)
    .flatMap(batch => batch.query_ids ?? batch.product_ids.map(String)));
  const observedSources = new Map();
  for (const row of refreshObservedSources ? observations : []) {
    if (/^[a-z0-9_.:-]+$/i.test(row.source_card_id) && !activeSourceInputs.has(row.source_card_id) &&
        (state.source_head_checks[row.source_card_id] ?? '').slice(0, 10) < now.toISOString().slice(0, 10)) {
      if (row.sold_date > (observedSources.get(row.source_card_id) ?? '')) observedSources.set(row.source_card_id, row.sold_date);
    }
  }
  const oldestSourceIds = [...observedSources.keys()].sort((a, b) =>
    (state.source_head_checks[a] ?? '').localeCompare(state.source_head_checks[b] ?? '') ||
    observedSources.get(b).localeCompare(observedSources.get(a)) || a.localeCompare(b));
  const recentSourceIds = [...oldestSourceIds].sort((a, b) =>
    observedSources.get(b).localeCompare(observedSources.get(a)) ||
    (state.source_head_checks[a] ?? '').localeCompare(state.source_head_checks[b] ?? '') || a.localeCompare(b));
  const sourceIds = [], queuedSources = new Set();
  for (let i = 0; i < oldestSourceIds.length; i++) {
    for (const id of [recentSourceIds[i], oldestSourceIds[i]]) if (!queuedSources.has(id)) {
      queuedSources.add(id); sourceIds.push(id);
    }
  }
  const sourceRefresh = [];
  for (let i = 0; i < sourceIds.length; i += batchSize) sourceRefresh.push({
    product_ids: [], query_ids: sourceIds.slice(i, i + batchSize), source_refresh: true,
    refresh: true, cursor: null, rows: 0, seen: [],
  });
  if (focus === 'backfill') {
    const allowance = Math.min(maxUnits - (state.monthly_units - beforeIdentityUnits), monthlyBudget - state.monthly_units);
    pending.sort((a, b) => Number(scopeSize(a) > allowance) - Number(scopeSize(b) > allowance) || scopeSize(b) - scopeSize(a));
  }
  if (focus === 'refresh') pending.sort((a, b) => Number(Boolean(b.refresh)) - Number(Boolean(a.refresh)));
  const lists = mode === 'discover' ? [pending.filter(batch => !batch.cursor), fresh] :
    focus === 'backfill' ? [pending, refresh, fresh] : focus === 'refresh' ? [[...sourceRefresh, ...refresh], fresh, pending] : [fresh, pending, refresh];
  const queue = [];
  for (let i = 0; i < Math.max(...lists.map(list => list.length)); i++) {
    for (const list of lists) if (list[i]) queue.push(list[i]);
  }
  state.stop_reason = 'request_budget';
  let requests = state.monthly_requests - beforeIdentityRequests, units = state.monthly_units - beforeIdentityUnits;
  let consecutiveErrors = 0, successfulPages = 0, sourceErrors = 0;
  try {
    if (identityFailure) throw identityFailure;
    while (queue.length && requests < maxRequests && units < maxUnits && state.monthly_units < monthlyBudget) {
      if (Date.now() >= deadline) { state.stop_reason = 'time_budget'; break; }
      const allowance = Math.min(maxUnits - units, monthlyBudget - state.monthly_units);
      const index = queue.findIndex(batch => !batch.id || scopeSize(batch) <= allowance);
      if (index < 0) { state.stop_reason = 'batch_reservation_budget'; break; }
      const batch = queue.splice(index, 1)[0];
      if (!batch.id) {
        if (scopeSize(batch) > allowance) queue.unshift({
          product_ids: batch.product_ids.splice(allowance), query_ids: batch.query_ids?.splice(allowance),
          cursor: null, rows: 0, seen: [], ...(batch.refresh ? { refresh: true } : {}),
          ...(batch.source_refresh ? { source_refresh: true } : {}) });
        batch.id = `batch-${state.next_batch++}`;
      }
      batch.query_ids ??= batch.product_ids.map(String);
      const reserved = scopeSize(batch);
      requests++; state.monthly_requests++; units += reserved; state.monthly_units += reserved;
      state.batches[batch.id] = batch;
      if (!batch.refresh) for (const [i, id] of batch.product_ids.entries()) recordProgress(batch, i, {
        batch_id: batch.id, status: 'query_pending', checked_at: state.progress[id]?.checked_at ?? now.toISOString() });
      state.updated_at = now.toISOString(); saveJson(statePath, state);
      const response = await read({ ids: batch.query_ids.join(','), source: 'ebay', limit: '50', cursor: batch.cursor });
      if (Number.isSafeInteger(response.quotaCost) && response.quotaCost >= 0) {
        units += response.quotaCost - reserved; state.monthly_units += response.quotaCost - reserved;
        saveJson(statePath, state);
        if (response.quotaCost > reserved) throw new Error('Provider billed more identities than the reserved batch scope.');
      }
      if (response.status === 429) { state.stop_reason = 'provider_rate_or_quota_limit'; break; }
      // A rejected continuation says nothing about the validity of the individual
      // IDs. Keep the original cursor and scope intact while other batches run.
      const rejectedContinuation = response.status === 400 && Boolean(batch.cursor);
      if (rejectedContinuation || [500, 502, 503, 504].includes(response.status)) {
        consecutiveErrors++; sourceErrors++;
        if (!batch.cursor && !batch.rows && reserved > 1) {
          const middle = Math.ceil(reserved / 2);
          const parentFailure = { id: batch.id, status: response.status,
            at: new Date(now.getTime() + Date.now() - started).toISOString() };
          const children = [0, middle].map((start, i) => ({
            id: `batch-${state.next_batch++}`, product_ids: batch.product_ids.slice(start, i ? undefined : middle),
            query_ids: batch.query_ids.slice(start, i ? undefined : middle), cursor: null, rows: 0, seen: [],
            parent_failure: parentFailure,
            ...(batch.refresh ? { refresh: true } : {}),
            ...(batch.source_refresh ? { source_refresh: true } : {}),
          }));
          delete state.batches[batch.id];
          for (const child of children) {
            state.batches[child.id] = child;
            if (!child.refresh) for (let i = 0; i < child.product_ids.length; i++) recordProgress(child, i, { batch_id: child.id });
          }
          queue.splice(Math.min(1, queue.length), 0, ...children);
        } else {
          batch.error_status = response.status;
          const cooldown = rejectedContinuation ? 7 * 86400000 : 6 * 3600000;
          batch.retry_after = new Date(now.getTime() + cooldown).toISOString();
          if (rejectedContinuation) {
            console.warn(`HTTP 400 resuming ${batch.id}. Saved cursor retained until retry after ${batch.retry_after}.`);
          }
          if (!batch.refresh) for (let i = 0; i < batch.product_ids.length; i++) recordProgress(batch, i, { status: 'source_error_retry_pending' });
        }
        if (!batch.cursor && !batch.rows) {
          const nativeIds = batch.product_ids.filter((id, i) => batch.query_ids[i] !== String(id) &&
            !nativeFallbackInputs.has(id) &&
            (state.head_checks[`${id}:${id}`] ?? '').slice(0, 10) < now.toISOString().slice(0, 10));
          if (nativeIds.length) {
            const fallback = { id: `batch-${state.next_batch++}`, product_ids: nativeIds,
              query_ids: nativeIds.map(String), refresh: true, native_fallback: true,
              cursor: null, rows: 0, seen: [] };
            state.batches[fallback.id] = fallback;
            for (const id of nativeIds) nativeFallbackInputs.add(id);
            queue.unshift(fallback);
          }
        }
        saveJson(statePath, state);
        if (consecutiveErrors >= 3) throw new Error('Three consecutive sales scopes failed upstream; pending work was retained.');
        if (Number.isFinite(response.quotaRemaining) && response.quotaRemaining <= 0) {
          state.stop_reason = 'provider_rate_or_quota_limit'; break;
        }
        if (queue.length && requests < maxRequests) await wait(1000);
        continue;
      }
      consecutiveErrors = 0;
      const invalid = response.payload?.error?.details?.invalid;
      const unmapped = response.status === 400 && response.payload?.contract === 'error.v1' &&
        response.payload.error.code === 'invalid_query' && !batch.cursor && Array.isArray(invalid) &&
        invalid.length === reserved && new Set(invalid.map(row => row.input)).size === reserved &&
        invalid.every(row => row.reason === 'unmapped_tcgplayer_id' &&
          batch.product_ids.includes(row.tcgplayer_id) && row.input === String(row.tcgplayer_id));
      const captured = new Date(now.getTime() + Date.now() - started);
      if (unmapped) {
        if (batch.refresh) for (let i = 0; i < batch.product_ids.length; i++) {
          state.head_checks[`${batch.product_ids[i]}:${batch.query_ids[i]}`] = captured.toISOString();
        }
        if (!batch.refresh) for (let i = 0; i < batch.product_ids.length; i++) recordProgress(batch, i, {
          cursor: null, rows: 0, checked_at: captured.toISOString(), status: 'unmapped_query_id' }, true);
        delete state.batches[batch.id];
      } else {
        if (response.status !== 200) throw new Error(`Public sales batch ${batch.id} returned HTTP ${response.status}; collection stopped without retries.`);
        const rows = normalizeSales(response.payload, captured, 50 * reserved);
        let cursor = response.payload.data.next_cursor;
        successfulPages++;
        delete batch.retry_after; delete batch.error_status; delete batch.parent_failure;
        if (cursor && (cursor === batch.cursor || batch.seen.includes(cursor))) throw new Error('Repeated public sales cursor.');
        const known = rows.map(row => seen.has(hash(row)));
        if (batch.refresh) {
          const awaiting = new Set(batch.overlap_pending ?? []), byCard = new Map();
          for (const [i, row] of rows.entries()) byCard.set(row.source_card_id,
            (byCard.get(row.source_card_id) ?? true) && known[i]);
          for (const [id, allKnown] of byCard) { if (allKnown) awaiting.delete(id); else awaiting.add(id); }
          batch.overlap_pending = [...awaiting];
          if (rows.length && !awaiting.size) cursor = null;
        }
        const added = rows.filter(row => {
          const key = hash(row); if (seen.has(key)) return false; seen.add(key); return true;
        });
        if (added.length) {
          appendFileSync(archivePath, gzipSync(`${added.map(row => JSON.stringify(row)).join('\n')}\n`));
          observations.push(...added);
        }
        if (!batch.cursor) for (let i = 0; i < batch.product_ids.length; i++) {
          state.head_checks[`${batch.product_ids[i]}:${batch.query_ids[i]}`] = captured.toISOString();
        }
        if (!batch.cursor) {
          const checkedSources = batch.source_refresh ? batch.query_ids : rows.map(row => row.source_card_id);
          for (const id of checkedSources) state.source_head_checks[id] = captured.toISOString();
        }
        batch.rows += rows.length; batch.cursor = cursor;
        if (!batch.refresh) for (let i = 0; i < batch.product_ids.length; i++) recordProgress(batch, i, {
          batch_id: cursor ? batch.id : null, checked_at: captured.toISOString(),
          ...(reserved === 1 ? { cursor, rows: batch.rows } : {}),
          status: cursor ? 'paginating' : reserved > 1 ? 'batch_scope_read_not_product_verified' :
            batch.rows ? 'tape_read_not_marketplace_complete' : 'no_rows_or_unsupported' }, true);
        if (cursor) {
          batch.seen.push(cursor);
          if (mode === 'balanced') queue.push(batch);
        } else delete state.batches[batch.id];
        state.last_successful_sales_read_at = captured.toISOString();
      }
      saveJson(statePath, state);
      if (typeof response.quotaRemaining === 'number' && Number.isFinite(response.quotaRemaining) && response.quotaRemaining <= 0) {
        state.stop_reason = 'provider_rate_or_quota_limit'; break;
      }
      if (queue.length && requests < maxRequests) await wait(1000);
    }
    if (sourceErrors && !successfulPages) throw new Error('No sales page succeeded; failed scopes were retained for later collection.');
    if (state.monthly_units >= monthlyBudget) state.stop_reason = 'project_monthly_quota';
    else if (units >= maxUnits) state.stop_reason = 'run_unit_budget';
    else if (!queue.length) state.stop_reason = mode === 'discover' ? 'discovery_pass_read_backfill_may_remain' : 'catalog_pass_read_not_marketplace_complete';
  } catch (error) {
    state.stop_reason = 'source_error'; throw error;
  } finally {
    // Allow isolation within this pass, then cool down any untried children.
    for (const batch of Object.values(state.batches)) {
      if (batch.parent_failure && !batch.cursor && !batch.rows && !batch.retry_after) {
        batch.retry_after = new Date(Date.parse(batch.parent_failure.at) + 6 * 3600000).toISOString();
      }
    }
    state.source_errors_in_last_run = sourceErrors;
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
    const maxUnits = Number(process.env.EBAY_SALES_MAX_UNITS ?? 50);
    const directory = resolve('reports/ebay-sales');
    const coverage = process.env.EBAY_SALES_PUBLISH_ONLY === 'true'
      ? reconcileSalesReports(directory, products) : await collectSales(directory, products,
      { maxRequests: Number(process.env.EBAY_SALES_MAX_REQUESTS ?? 50),
        maxUnits, batchSize: Math.min(10, Math.max(1, Math.floor(maxUnits / 3))),
        preserveDailyBudget: process.env.GITHUB_EVENT_NAME === 'schedule' || process.env.EBAY_SALES_PRESERVE_DAILY_BUDGET === 'true',
        refreshObservedSources: true,
        identityRequests: Number(process.env.EBAY_SALES_IDENTITY_REQUESTS ?? 5),
        focus: process.env.EBAY_SALES_FOCUS && process.env.EBAY_SALES_FOCUS !== 'auto' ? process.env.EBAY_SALES_FOCUS :
          ['discovery', 'backfill', 'refresh'][Math.floor(Date.now() / 86400000) % 3],
        mode: process.env.EBAY_SALES_MODE ?? 'balanced' });
    console.log(JSON.stringify(coverage, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
