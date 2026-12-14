import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const words = value => String(value).normalize('NFKD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '');
const number = value => String(value).split('/')[0].toUpperCase().replace(/\s/g, '')
  .replace(/\d+/g, n => String(Number(n)));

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
  const groups = new Map(), started = Date.now();
  for (const product of products) {
    if (product.category_id !== 85 || !product.number) continue;
    const match = /^([a-z0-9]+):\s*(.+)$/i.exec(product.set_name);
    if (!match) continue;
    if (!groups.has(product.group_id)) groups.set(product.group_id, {
      id: product.group_id, source_set: match[1].toLowerCase(), name: match[2], products: [],
    });
    groups.get(product.group_id).products.push(product);
  }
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
        if ((!legacy && (payload?.contract !== 'traded-search.v1' || payload.ok !== true)) ||
            payload.request?.game !== 'pokemon' || payload.request?.language !== 'ja' ||
            payload.request?.q !== group.name || !Array.isArray(rows) || rows.length > 50 ||
            Number(payload.request?.limit) !== 50 || paging?.limit !== 50 ||
            Number(payload.request?.offset) !== progress.offset ||
            legacy && paging.offset !== progress.offset ||
            typeof paging?.has_more !== 'boolean' || paging.has_more && !rows.length ||
            paging.next_cursor != null && (typeof paging.next_cursor !== 'string' || !paging.next_cursor) ||
            !legacy && paging.has_more !== Boolean(paging.next_cursor) || payload.warnings?.length ||
            rows.some(row => typeof row.tcg_card_id !== 'string' || !/^[a-z0-9_.:-]+$/i.test(row.tcg_card_id) ||
              row.language !== 'ja' || typeof row.set_id !== 'string' || typeof row.set_name !== 'string' ||
              !['string', 'number'].includes(typeof row.card_number))) {
          throw new Error('Invalid or changed Japanese identity search response.');
        }
        const fingerprint = createHash('sha256').update(JSON.stringify(rows.map(row => row.tcg_card_id))).digest('hex');
        if (rows.length && fingerprint === progress.last_page_fingerprint) throw new Error('Repeated Japanese identity search page.');
        for (const row of rows) {
          if (row.set_id.toLowerCase() !== group.source_set || words(row.set_name) !== words(group.name)) continue;
          const matches = group.products.filter(product => number(product.number) === number(row.card_number));
          if (matches.length !== 1) continue;
          const id = matches[0].product_id;
          progress.candidates[id] = [...new Set([...(progress.candidates[id] ?? []), row.tcg_card_id])];
          (progress.activity ??= {})[id] ||= [row.price, row.sales_7d, row.sales_30d, row.sales_90d]
            .some(value => Number.isFinite(value) && value > 0);
        }
        progress.offset += 50; progress.pages++; progress.checked_at = captured;
        progress.last_page_fingerprint = fingerprint;
        progress.complete = !paging.has_more;
        delete progress.retry_after; delete scan.last_error;
        if (progress.complete) {
          for (const [id, candidates] of Object.entries(progress.candidates)) {
            if (candidates.length === 1) state.query_ids[id] = { id: candidates[0],
              source_set: group.source_set, verified_at: captured, basis: 'provider_language_set_number_unique',
              has_reported_market_data: Boolean(progress.activity?.[id]) };
            else delete state.query_ids[id];
          }
        }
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
