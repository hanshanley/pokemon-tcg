import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const words = value => String(value).normalize('NFKD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '');
const number = value => String(value).split('/')[0].toUpperCase().replace(/\s/g, '')
  .replace(/\d+/g, n => String(Number(n)));

function nativeGroups(products) {
  const groups = new Map(), labels = new Map();
  for (const product of products) {
    if (product.category_id !== 85 || !product.number) continue;
    const match = /^([a-z][a-z0-9.-]*):\s*(.+)$/i.exec(product.set_name);
    if (!groups.has(product.group_id)) groups.set(product.group_id, {
      id: product.group_id, source_set: match?.[1].toLowerCase() ?? null,
      name: match?.[2] ?? product.set_name, products: [],
    });
    groups.get(product.group_id).products.push(product);
  }
  for (const group of groups.values()) labels.set(words(group.name), (labels.get(words(group.name)) ?? 0) + 1);
  for (const group of groups.values()) group.ambiguous_label = !group.source_set && labels.get(words(group.name)) !== 1;
  return groups;
}

function addCandidates(group, progress, rows) {
  for (const row of rows) {
    if (row.language !== 'ja' || words(row.set_name) !== words(group.name) ||
        group.source_set && ![group.source_set, `ja-${group.source_set}`].includes(row.set_id.toLowerCase())) continue;
    progress.provider_sets = [...new Set([...(progress.provider_sets ?? []), row.set_id.toLowerCase()])];
    const matches = group.products.filter(product => number(product.number) === number(row.card_number));
    if (matches.length !== 1) continue;
    const id = matches[0].product_id;
    progress.candidates[id] = [...new Set([...(progress.candidates[id] ?? []), row.tcg_card_id])];
    (progress.activity ??= {})[id] ||= [row.price, row.sales_7d, row.sales_30d, row.sales_90d]
      .some(value => Number.isFinite(value) && value > 0);
  }
}

function publishAliases(group, progress, state) {
  for (const product of group.products) delete state.query_ids[product.product_id];
  if (group.ambiguous_label || !group.source_set && progress.provider_sets?.length !== 1) return;
  for (const [id, candidates] of Object.entries(progress.candidates)) {
    if (candidates.length === 1) state.query_ids[id] = { id: candidates[0],
      source_set: progress.provider_sets?.[0] ?? group.source_set, verified_at: progress.checked_at,
      basis: 'provider_language_set_number_unique', has_reported_market_data: Boolean(progress.activity?.[id]) };
  }
}

function validPage(query, payload, rows, paging, legacy) {
  return (legacy || payload?.contract === 'traded-search.v1' && payload.ok === true) &&
    payload.request?.game === 'pokemon' && payload.request?.language === 'ja' && payload.request?.q === query.q &&
    Number(payload.request?.limit) === 50 && Number(payload.request?.offset) === Number(query.offset) &&
    (!legacy || paging?.offset === Number(query.offset)) && paging?.limit === 50 &&
    typeof paging.has_more === 'boolean' && (!paging.has_more || rows?.length > 0) &&
    (paging.next_cursor == null || typeof paging.next_cursor === 'string' && Boolean(paging.next_cursor)) &&
    (legacy || paging.has_more === Boolean(paging.next_cursor)) && !payload.warnings?.length && validRows(rows);
}

function validRows(rows) {
  return Array.isArray(rows) && rows.length <= 50 && rows.every(row =>
    row && typeof row.tcg_card_id === 'string' && /^[a-z0-9_.:-]+$/i.test(row.tcg_card_id) && row.language === 'ja' &&
    typeof row.set_id === 'string' && typeof row.set_name === 'string' && ['string', 'number'].includes(typeof row.card_number));
}

export function reconcileQueryIdentities(directory, products, state) {
  const groups = nativeGroups(products), scan = state.identity_discovery;
  if (!scan || !existsSync(join(directory, 'identity-observations.jsonl.gz'))) return groups;
  state.query_ids ??= {};
  const signature = createHash('sha256').update(JSON.stringify([...groups.values()].map(group =>
    [group.id, group.name, group.source_set, group.products.map(product => [product.product_id, product.number])]))).digest('hex');
  if (scan.matching_version === 2 && scan.catalog_signature === signature) return groups;
  const pages = new Map(), byName = new Map();
  for (const group of groups.values()) {
    if (!byName.has(group.name)) byName.set(group.name, []);
    byName.get(group.name).push(group);
    for (const product of group.products) {
      if (group.ambiguous_label || group.products.filter(p => number(p.number) === number(product.number)).length !== 1) {
        delete state.query_ids?.[product.product_id];
      }
    }
  }
  const records = gunzipSync(readFileSync(join(directory, 'identity-observations.jsonl.gz'))).toString().trim().split('\n').filter(Boolean);
  for (const line of records) {
    const record = JSON.parse(line), offset = Number(record.query?.offset), payload = record.response;
    if (record.query?.offset == null || !Number.isSafeInteger(offset) || offset < 0 || offset % 50 ||
        record.query.language !== 'ja' || !validRows(record.rows)) continue;
    if (payload) {
      const legacy = payload.contract === 'search.v1';
      if (!validPage(record.query, payload, record.rows, legacy ? payload.data?.pagination : payload.data?.paging, legacy)) continue;
    }
    for (const group of byName.get(record.query.q) ?? []) {
      if (!scan.groups[group.id]?.complete) continue;
      if (offset === 0) pages.set(group.id, new Map());
      pages.get(group.id)?.set(offset, record.rows);
    }
  }
  for (const group of groups.values()) {
    const progress = scan.groups[group.id], saved = pages.get(group.id);
    if (!progress?.complete) continue;
    if (!saved || Array.from({ length: progress.offset / 50 }, (_, i) => i * 50).some(offset => !saved.has(offset))) {
      for (const product of group.products) delete state.query_ids[product.product_id];
      progress.checked_at = '1970-01-01T00:00:00.000Z';
      continue;
    }
    progress.candidates = {}; progress.activity = {}; progress.provider_sets = [];
    for (let offset = 0; offset < progress.offset; offset += 50) addCandidates(group, progress, saved.get(offset));
    publishAliases(group, progress, state);
  }
  scan.matching_version = 2; scan.catalog_signature = signature;
  return groups;
}

async function readSearch(params) {
  const url = new URL('https://silphcoanalytics.xyz/api/v3/search');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, { signal: AbortSignal.timeout(45000), headers: {
    Accept: 'application/json', 'User-Agent': 'pokemon-tcg-sales/0.1 (+https://github.com/hanshanley/pokemon-tcg)',
  } });
  const cost = response.headers.get('x-quota-cost');
  return { status: response.status, quotaCost: cost === null ? null : Number(cost),
    payload: response.ok ? await response.json() : null };
}

export async function discoverQueryIdentities(directory, products, state, { maxRequests, maxUnits, now,
  read = readSearch, checkpoint, wait, deadline = Date.now() + 24 * 60000 } = {}) {
  const started = Date.now();
  state.query_ids ??= {};
  state.identity_discovery ??= { groups: {} };
  const scan = state.identity_discovery, archive = join(directory, 'identity-observations.jsonl.gz');
  if (scan.pagination_version !== 3) {
    if (scan.last_error?.message === 'Invalid or changed Japanese identity search response.') {
      for (const progress of Object.values(scan.groups)) if (!progress.complete) delete progress.retry_after;
    }
    for (const progress of Object.values(scan.groups)) { delete progress.cursor; delete progress.seen; }
    scan.pagination_version = 3;
  }
  if (!existsSync(archive)) {
    if (Object.keys(scan.groups).length || Object.keys(state.query_ids).length) {
      const error = new Error('Missing saved identity observations; refusing to discard provenance.');
      error.fatal = true; throw error;
    }
    writeFileSync(archive, gzipSync(''));
  }
  const groups = reconcileQueryIdentities(directory, products, state);
  let requests = 0, units = 0, active;
  try {
    const sorted = [...groups.values()].sort((a, b) => Number(a.id) - Number(b.id)), ordered = [];
    for (let first = 0, last = sorted.length - 1; first <= last; first++, last--) {
      ordered.push(sorted[last]);
      if (first < last) ordered.push(sorted[first]);
    }
    for (const group of ordered) {
      let progress = scan.groups[group.id];
      if (progress?.retry_after && Date.parse(progress.retry_after) > now.getTime()) continue;
      if (progress?.complete && now.getTime() - Date.parse(progress.checked_at) < 7 * 86400000) continue;
      if (!progress || progress.complete) progress = { offset: 0, pages: 0, candidates: {} };
      scan.groups[group.id] = progress; active = progress;
      do {
        if (requests >= maxRequests || units >= maxUnits || state.monthly_units >= 1800 || Date.now() + 45000 >= deadline) return;
        const query = { q: group.name, game: 'pokemon', language: 'ja', limit: '50', offset: String(progress.offset) };
        requests++; units++; state.monthly_requests++; state.monthly_units++;
        checkpoint();
        const response = await read(query);
        if (Number.isSafeInteger(response.quotaCost) && response.quotaCost >= 0) {
          units += response.quotaCost - 1; state.monthly_units += response.quotaCost - 1;
          checkpoint();
          if (response.quotaCost > 1) throw new Error('Identity search exceeded its reserved one-unit scope.');
        }
        if (response.status !== 200) {
          const error = new Error(`Japanese identity discovery returned HTTP ${response.status}.`);
          error.status = response.status; throw error;
        }
        const payload = response.payload, rows = payload?.data?.results;
        const legacy = payload?.contract === 'search.v1';
        const paging = legacy ? payload?.data?.pagination : payload?.data?.paging;
        const captured = new Date(now.getTime() + Date.now() - started).toISOString();
        appendFileSync(archive, gzipSync(`${JSON.stringify({ query, captured_at: captured,
          source_generated_at: payload?.generated_at, rows, response: payload })}\n`));
        if (!validPage(query, payload, rows, paging, legacy)) {
          throw new Error('Invalid or changed Japanese identity search response.');
        }
        const fingerprint = createHash('sha256').update(JSON.stringify(rows.map(row => row.tcg_card_id))).digest('hex');
        if (rows.length && fingerprint === progress.last_page_fingerprint) throw new Error('Repeated Japanese identity search page.');
        addCandidates(group, progress, rows);
        progress.offset += 50; progress.pages++; progress.checked_at = captured;
        progress.last_page_fingerprint = fingerprint;
        progress.complete = !paging.has_more;
        delete progress.retry_after; delete scan.last_error;
        if (progress.complete) publishAliases(group, progress, state);
        checkpoint();
        if (requests < maxRequests && units < maxUnits) await wait(1000);
      } while (!progress.complete);
    }
  } catch (error) {
    if (active) active.retry_after = new Date(now.getTime() + 6 * 3600000).toISOString();
    scan.last_error = { message: error.message, status: error.status ?? null, at: now.toISOString() };
    checkpoint(); throw error;
  }
}
