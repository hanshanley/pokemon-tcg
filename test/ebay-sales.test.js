import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { catalogQueue, collectSales, normalizeSales, reconcileSalesReports } from '../src/ebay-sales.js';

const now = new Date('2026-12-14T14:00:00Z');
const products = [
  { product_id: 1, category_id: 3, group_id: 10, name: 'Pikachu', set_name: 'Base Set', number: '058/102', source_build: 'build' },
  { product_id: 2, category_id: 3, group_id: 10, name: 'Grass Energy', set_name: 'Base Set', number: '099/102', source_build: 'build' },
  { product_id: 3, category_id: 85, group_id: 20, name: 'Pikachu', set_name: 'Some Japanese Set', number: '001/010', source_build: 'build' },
  { product_id: 4, category_id: 3, group_id: 30, name: 'Some Set Booster Box', set_name: 'Some Set', number: '', source_build: 'build' },
];
const sale = (item = '123', changes = {}) => ({ sale_id: `ebay:${item}:1`, tcg_card_id: 'base1-58',
  sold_at: '2026-12-12T00:00:00', price_usd: 2.5, marketplace: 'ebay',
  grade_key: 'raw:near_mint', finish: null, edition: null, language: 'en',
  excluded: false, is_outlier: false, title: 'Pikachu Base Set 58/102',
  url: `https://www.ebay.com/itm/${item}`, ...changes });
const page = (rows = [], cursor = null) => ({ status: 200,
  payload: { contract: 'sales.v2', generated_at: now.toISOString(),
    data: { rows, next_cursor: cursor } } });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sales-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}
const readState = dir => JSON.parse(readFileSync(join(dir, 'state.json')));
const readArchive = dir => gunzipSync(readFileSync(join(dir, 'observations.jsonl.gz'))).toString('utf8');
const options = read => ({ now, read, batchSize: 1, wait: async () => {} });

test('the queue covers all products, interleaves sets, and automatically includes newly added IDs', () => {
  assert.deepEqual(catalogQueue(products, {}).map(p => p.product_id), [1, 3, 4, 2]);
  assert.deepEqual(catalogQueue(products, { 1: {} }).map(p => p.product_id), [3, 4, 2]);
  assert.equal(catalogQueue([...products, { ...products[0], product_id: 5 }], {}).length, 5);
  const groups = [10, 20, 30, 40].map((group_id, i) => ({ ...products[0], group_id, product_id: i + 1 }));
  assert.deepEqual(catalogQueue(groups, {}).map(p => p.group_id), [40, 10, 30, 20]);
});

test('normalization preserves unknown variants and rejects non-sales, bad dates, and incomplete pages', () => {
  const normalized = normalizeSales(page([sale()]).payload, now)[0];
  assert.equal(normalized.reported_price_usd, 2.5);
  assert.equal(normalized.source_sold_at, '2026-12-12T00:00:00');
  assert.equal(normalized.finish, null);
  const numeric = normalizeSales(page([sale('406356045302', {
    sale_id: '406356045302', stamp: 'master_ball',
  })]).payload, now)[0];
  assert.equal(numeric.sale_id, '406356045302');
  assert.equal(numeric.stamp, 'master_ball');
  for (const changed of [{ marketplace: 'tcgplayer' }, { sold_at: '2026-12-32' },
    { sold_at: '2026-12-15' }, { price_usd: -1 }, { url: 'https://other.example/itm/123' }]) {
    assert.throws(() => normalizeSales(page([sale('123', changed)]).payload, now));
  }
  for (const change of [{ warnings: [{ code: 'ids_truncated' }] },
    { data: { rows: [], next_cursor: null, truncated: true } },
    { generated_at: '2027-01-01T00:00:00Z' }]) {
    assert.throws(() => normalizeSales({ ...page().payload, ...change }, now));
  }
});

test('pagination resumes with identical scope, retains all actual rows, and never overwrites archive history', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  let result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, null); return page([sale()], 'opaque cursor');
  }), maxRequests: 1 });
  assert.equal(result.pending_cursors, 1);
  const prefix = readFileSync(join(dir, 'observations.jsonl.gz'));
  result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, 'opaque cursor');
    assert.equal(params.ids, '1'); assert.equal(params.source, 'ebay'); assert.equal(params.limit, '50');
    return page([sale('456')]);
  }), maxRequests: 1 });
  assert.equal(result.observations, 2);
  assert.equal(result.distinct_listing_dates, 2);
  assert.equal(result.pending_cursors, 0);
  assert.deepEqual(readFileSync(join(dir, 'observations.jsonl.gz')).subarray(0, prefix.length), prefix);
  assert.equal(gunzipSync(readFileSync(join(dir, 'observations.csv.gz'))).toString().trim().split('\n').length, 3);
  assert.equal(result.marketplace_completeness, 'partial_provider_records');
});

test('report-only reconciliation repairs identities without changing quota, cursors, or archive bytes', async t => {
  const dir = fixture(t);
  const before = await collectSales(dir, products, { ...options(async () => page([sale()], 'older')),
    maxRequests: 1 });
  assert.equal(before.matched_catalog_products, 1);
  const archive = readFileSync(join(dir, 'observations.jsonl.gz'));
  const checkpoint = readFileSync(join(dir, 'state.json'));
  const corrected = reconcileSalesReports(dir, products.filter(product => product.product_id !== 1));
  assert.equal(corrected.matched_catalog_products, 0);
  assert.equal(corrected.observations, 1);
  assert.equal(corrected.last_successful_sales_read_at, before.last_successful_sales_read_at);
  assert.deepEqual(readFileSync(join(dir, 'observations.jsonl.gz')), archive);
  assert.deepEqual(readFileSync(join(dir, 'state.json')), checkpoint);
  assert.throws(() => reconcileSalesReports(fixture(t), products), /Missing or invalid saved sales checkpoint/);
  assert.throws(() => reconcileSalesReports(dir, []), /Missing or invalid saved sales checkpoint/);
  const empty = fixture(t);
  await collectSales(empty, products.slice(0, 1), options(async () => page()));
  assert.throws(() => reconcileSalesReports(empty, products), /No retained observations/);
});

test('report-only reconciliation requires retained identity provenance before rewriting reports', async t => {
  const dir = fixture(t);
  await collectSales(dir, products, { ...options(async () => page([sale()])), maxRequests: 1 });
  const state = readState(dir);
  const files = ['coverage.json', 'observations.csv.gz', 'listings.csv.gz', 'daily.csv',
    'catalog-coverage.csv.gz', 'query-identities.csv.gz'];
  const reports = files.map(file => readFileSync(join(dir, file)));
  for (const identities of [
    { query_ids: { 1: { id: 'base1-58' } } },
    { identity_discovery: { groups: { 20: { status: 'complete' } } } },
  ]) {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...state, ...identities }));
    const checkpoint = readFileSync(join(dir, 'state.json'));
    assert.throws(() => reconcileSalesReports(dir, products), /Missing saved identity observations/);
    assert.deepEqual(files.map(file => readFileSync(join(dir, file))), reports);
    assert.deepEqual(readFileSync(join(dir, 'state.json')), checkpoint);
  }
});

test('query IDs are not canonical matches, empty results remain unknown, and all catalog gaps are downloadable', async t => {
  const dir = fixture(t);
  const result = await collectSales(dir, products, { ...options(async params =>
    params.ids === '1' ? page([sale('123', { title: 'Pikachu' })]) : page()), maxRequests: 4 });
  assert.equal(result.products_queried, 4);
  assert.equal(result.products_without_returned_rows, 3);
  assert.equal(result.observed_provider_cards, 1);
  assert.equal(result.matched_catalog_products, 0);
  const inventory = gunzipSync(readFileSync(join(dir, 'catalog-coverage.csv.gz'))).toString();
  assert.equal(inventory.trim().split('\n').length, 5);
  assert.match(inventory, /no_rows_or_unsupported/);
  assert.equal(readArchive(dir).trim().split('\n').length, 1);
});

test('unlinked provider sales are retained without invented listing IDs or listing counts', async t => {
  const dir = fixture(t);
  const result = await collectSales(dir, products.slice(0, 1), options(async () => page([
    sale(), sale('456', { url: null }), sale('789', { url: null }),
  ])));
  assert.equal(result.observations, 3);
  assert.equal(result.distinct_listing_dates, 1);
  assert.equal(result.unlinked_observations, 2);
  assert.equal(readArchive(dir).trim().split('\n').length, 3);
  assert.equal(gunzipSync(readFileSync(join(dir, 'listings.csv.gz'))).toString().trim().split('\n').length, 2);
});

test('conflicting provider identities retain observations but never become asserted product matches', async t => {
  const dir = fixture(t);
  const result = await collectSales(dir, products.slice(0, 1), options(async () => page([
    sale(), sale('123', { tcg_card_id: 'another-card' }),
  ])));
  assert.equal(result.observations, 2);
  assert.equal(result.distinct_listing_dates, 1);
  assert.equal(result.matched_catalog_products, 0);
  assert.match(gunzipSync(readFileSync(join(dir, 'listings.csv.gz'))).toString(), /conflicting_provider_products/);
});

test('daily refresh rereads the public tape, deduplicates unchanged facts, and retains price corrections', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, options(async () => page([sale()])));
  const next = new Date('2026-12-15T14:00:00Z');
  const result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, null);
    assert.equal(params.since, undefined); assert.equal(params.until, undefined);
    return page([sale(), sale('123', { price_usd: 3 })]);
  }), now: next });
  assert.equal(result.observations, 2);
  assert.equal(result.distinct_listing_dates, 1);
  assert.match(gunzipSync(readFileSync(join(dir, 'listings.csv.gz'))).toString(), /,"3","ebay",/);
});

test('failed sales reads do not refresh the successful-source timestamp', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, options(async () => page([sale()])));
  const checkedAt = readState(dir).last_successful_sales_read_at;
  assert.equal(checkedAt.slice(0, 10), '2026-12-14');
  await assert.rejects(collectSales(dir, single, { ...options(async () => ({ status: 500 })),
    now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, focus: 'refresh' }), /No sales page succeeded/);
  const report = JSON.parse(readFileSync(join(dir, 'coverage.json')));
  assert.equal(report.last_successful_sales_read_at, checkedAt);
  assert.equal(readState(dir).last_successful_sales_read_at, checkedAt);
  assert.equal(report.generated_at.slice(0, 10), '2026-12-15');
});

test('observed provider IDs refresh independently of catalog identity and unfinished native cursors', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, { ...options(async () => page([sale('123', { title: 'Pikachu' })], 'old-history')),
    maxRequests: 1 });
  const before = readState(dir), prefix = readFileSync(join(dir, 'observations.jsonl.gz'));
  before.batches[before.progress[1].batch_id].query_ids = ['base1-58'];
  writeFileSync(join(dir, 'state.json'), JSON.stringify(before));
  const result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.ids, 'base1-58'); assert.equal(params.cursor, null);
    return page([sale('456', { title: 'Pikachu', sold_at: '2026-12-14T00:00:00' })]);
  }), now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, maxUnits: 1, focus: 'refresh', refreshObservedSources: true });
  const after = readState(dir);
  assert.deepEqual(after.progress, before.progress);
  assert.deepEqual(after.batches, before.batches);
  assert.equal(after.query_ids?.[1], undefined);
  assert.equal(result.latest_retained_sale_date, '2026-12-14');
  assert.equal(result.observed_source_heads_queried_today, 1);
  assert.equal(result.matched_catalog_products, 0);
  assert.equal(result.products_queried, 1);
  assert.deepEqual(readFileSync(join(dir, 'observations.jsonl.gz')).subarray(0, prefix.length), prefix);
});

test('provider refresh cursors retain their exact query scope across collection restarts', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, options(async () => page([sale()])));
  await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.ids, 'base1-58'); assert.equal(params.cursor, null);
    return page([sale('456')], 'provider-head-next');
  }), now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, maxUnits: 1, focus: 'refresh', refreshObservedSources: true });
  const pending = Object.values(readState(dir).batches);
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].product_ids, []);
  assert.deepEqual(pending[0].query_ids, ['base1-58']);
  const result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.ids, 'base1-58'); assert.equal(params.cursor, 'provider-head-next');
    return page([sale()]);
  }), now: new Date('2026-12-16T14:00:00Z'), maxRequests: 1, maxUnits: 1, focus: 'backfill' });
  assert.equal(result.pending_refresh_cursors, 0);
  assert.equal(result.observations, 2);
  assert.equal(result.observed_source_heads_queried_today, 0);
});

test('provider refresh balances the newest retained activity with overdue heads without rereading today', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, options(async () => page([
    sale('101', { tcg_card_id: 'old-source', sold_at: '2026-10-12T00:00:00' }),
    sale('102', { tcg_card_id: 'recent-source', sold_at: '2026-12-14T00:00:00' }),
    sale('103', { tcg_card_id: 'other-source', sold_at: '2026-12-13T00:00:00' }),
  ])));
  const state = readState(dir), archive = readFileSync(join(dir, 'observations.jsonl.gz'));
  delete state.source_head_checks['old-source'];
  state.source_head_checks['other-source'] = '2026-12-01T14:00:00Z';
  state.head_checks['1:1'] = '2026-12-15T00:00:00Z';
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const requests = [], next = new Date('2026-12-15T14:00:00Z');
  await collectSales(dir, single, { ...options(async params => {
    requests.push(params.ids); return page();
  }), now: next, maxRequests: 2, maxUnits: 2, focus: 'refresh', refreshObservedSources: true });
  assert.deepEqual(requests, ['recent-source', 'old-source']);
  await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.ids, 'other-source'); return page();
  }), now: next, maxRequests: 1, maxUnits: 1, focus: 'refresh', refreshObservedSources: true });
  assert.deepEqual(readState(dir).progress, state.progress);
  assert.deepEqual(readFileSync(join(dir, 'observations.jsonl.gz')), archive);
});

test('a provider refresh cursor from yesterday does not block a new daily head or lose its scope', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, options(async () => page([sale()])));
  await collectSales(dir, single, { ...options(async () => page([sale('456')], 'older-refresh')),
    now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, maxUnits: 1,
    focus: 'refresh', refreshObservedSources: true });
  const before = readState(dir);
  const result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.ids, 'base1-58'); assert.equal(params.cursor, null);
    return page([sale('789', { sold_at: '2026-12-15T00:00:00' })]);
  }), now: new Date('2026-12-16T14:00:00Z'), maxRequests: 1, maxUnits: 1,
    focus: 'refresh', refreshObservedSources: true });
  const after = readState(dir);
  assert.deepEqual(after.batches, before.batches);
  assert.deepEqual(after.progress, before.progress);
  assert.equal(result.observations, 3);
  assert.equal(result.observed_source_heads_queried_today, 1);
  const batch = Object.values(after.batches)[0];
  batch.retry_after = '2026-12-18T00:00:00Z';
  after.head_checks['1:1'] = '2026-12-17T00:00:00Z';
  writeFileSync(join(dir, 'state.json'), JSON.stringify(after));
  await collectSales(dir, single, { ...options(async () => {
    assert.fail('A deferred refresh must not be cloned into a new head.');
  }), now: new Date('2026-12-17T14:00:00Z'), maxRequests: 1, maxUnits: 1,
    focus: 'refresh', refreshObservedSources: true });
  assert.deepEqual(readState(dir).batches, after.batches);
});

test('provider refresh scopes shrink to the allowance and preserve isolated failures without catalog progress', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, options(async () => page(Array.from({ length: 6 }, (_, i) =>
    sale(String(100 + i), { tcg_card_id: `known-${i}` })))));
  const before = readState(dir).progress;
  await assert.rejects(collectSales(dir, single, { ...options(async params => {
    assert.equal(params.ids, 'known-0,known-1');
    return { status: 500 };
  }), now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, maxUnits: 2, batchSize: 5, focus: 'refresh', refreshObservedSources: true }),
  /No sales page succeeded/);
  const failed = readState(dir), scopes = Object.values(failed.batches);
  assert.equal(failed.monthly_units, 3);
  assert.equal(scopes.length, 2);
  assert.deepEqual(scopes.map(batch => batch.query_ids), [['known-0'], ['known-1']]);
  assert.ok(scopes.every(batch => batch.source_refresh && batch.refresh && !batch.product_ids.length));
  assert.ok(scopes.every(batch => batch.retry_after && batch.parent_failure.status === 500));
  await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.ids, 'known-0'); return page();
  }), now: new Date('2026-12-15T21:00:00Z'), maxRequests: 1, maxUnits: 1, focus: 'backfill' });
  assert.deepEqual(readState(dir).progress, before);
  assert.equal(readState(dir).monthly_units, 4);
});

test('a rejected backfill cursor keeps its scope and history while other reads use the refunded budget', async t => {
  const dir = fixture(t);
  const catalog = Array.from({ length: 9 }, (_, i) => ({ ...products[0], product_id: 100 + i }));
  await collectSales(dir, catalog, { ...options(async () => page([sale()], 'saved')),
    batchSize: 5, maxRequests: 1 });
  const state = readState(dir), [saved] = Object.values(state.batches);
  state.monthly_units = 1795;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const calls = [];
  const result = await collectSales(dir, catalog, {
    ...options(async params => {
      calls.push(params);
      return params.cursor ? { status: 400, quotaCost: 1 } : page([sale(params.ids)]);
    }),
    now: new Date('2026-12-31T21:30:00Z'), batchSize: 10, preserveDailyBudget: true, focus: 'backfill',
  });
  assert.equal(calls[0].ids, saved.query_ids.join(','));
  assert.equal(calls.filter(p => p.cursor).length, 1);
  assert.equal(result.monthly_reserved_units, 1800);
  assert.equal(result.source_errors_in_last_run, 1);
  assert.equal(result.observations, 5);
  const deferred = readState(dir).batches[saved.id];
  assert.deepEqual(deferred, { ...saved, error_status: 400, retry_after: '2027-01-07T21:30:00.000Z' });
  assert.equal(result.pending_cursors, 1);
  assert.equal(result.products_with_unmapped_query_ids, 0);
});

test('explicitly unmapped products do not block collection and are not falsely reported as zero sales', async t => {
  const dir = fixture(t);
  const result = await collectSales(dir, products, options(async params => params.ids === '1' ? {
    status: 400, payload: { contract: 'error.v1', error: { code: 'invalid_query',
      details: { invalid: [{ input: '1', tcgplayer_id: 1, reason: 'unmapped_tcgplayer_id' }] } } },
  } : page([sale(params.ids)])));
  assert.equal(result.products_queried, 4);
  assert.equal(result.products_with_unmapped_query_ids, 1);
  assert.equal(result.products_without_returned_rows, 0);
  assert.equal(result.observations, 3);
  await collectSales(dir, products, { ...options(async params => {
    assert.notEqual(params.ids, '1'); return page();
  }), now: new Date('2026-12-15T14:00:00Z') });
  assert.equal(normalizeSales(page([sale('123', { sale_id: 'pricecharting:abcdef:1796817600' })]).payload, now).length, 1);
  await assert.rejects(collectSales(fixture(t), products, options(async () => ({ status: 400, payload: {
    contract: 'error.v1', error: { code: 'invalid_query', details: {} },
  } }))));
});

test('monthly allowance is persistent across reruns and new months do not discard data or cursors', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, { ...options(async () => page([sale()], 'next')), maxRequests: 1 });
  const state = readState(dir); state.monthly_requests = 1799; state.monthly_units = 1799;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  let calls = 0;
  let result = await collectSales(dir, single, options(async () => { calls++; return page([], 'last'); }));
  assert.equal(calls, 1); assert.equal(result.monthly_requests, 1800);
  result = await collectSales(dir, single, options(async () => { throw new Error('must not fetch'); }));
  assert.equal(result.stop_reason, 'project_monthly_quota');
  result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, 'last'); return page();
  }), now: new Date('2027-01-01T00:00:00Z'), maxRequests: 1, focus: 'backfill' });
  assert.equal(result.monthly_requests, 1); assert.equal(result.observations, 1);
});

test('scheduled passes spread the remaining quota across future days and reserve a sales read before metadata', async t => {
  const dir = fixture(t), catalog = Array.from({ length: 20 }, (_, i) => ({ ...products[0], product_id: i + 1000 }));
  await collectSales(dir, catalog, { ...options(async () => page()), maxRequests: 1 });
  const state = readState(dir); state.monthly_units = 1770;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  let calls = 0;
  const result = await collectSales(dir, catalog, { ...options(async () => { calls++; return page(); }),
    now: new Date('2026-12-29T14:00:00Z'), preserveDailyBudget: true });
  assert.equal(calls, 10);
  assert.equal(result.last_run_unit_budget, 10);
  assert.equal(result.monthly_reserved_units, 1780);
  const low = readState(dir); low.monthly_units = 1799;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(low));
  calls = 0;
  await collectSales(dir, [...catalog, { ...products[2], set_name: 'SV4K: Ancient Roar' }], {
    ...options(async () => { calls++; return page(); }), now: new Date('2026-12-30T14:00:00Z'),
    preserveDailyBudget: true, identityRequests: 5,
    readIdentities: async () => { throw Error('Metadata cannot consume the last reserved sales unit'); },
  });
  assert.equal(calls, 1);
  assert.equal(readState(dir).monthly_units, 1800);
});

test('denials, gateway errors, malformed records, and repeated cursors stop without retrying or losing saved rows', async t => {
  for (const response of [{ status: 403 }, { status: 503 },
    page([sale('123', { price_usd: -1 })]), page([], 'same')]) {
    const dir = fixture(t), single = products.slice(0, 1);
    await collectSales(dir, single, { ...options(async () => page([sale()], 'same')), maxRequests: 1 });
    let calls = 0;
    await assert.rejects(collectSales(dir, single, options(async () => { calls++; return response; })));
    assert.equal(calls, 1);
    assert.equal(readArchive(dir).trim().split('\n').length, 1);
    assert.equal(readState(dir).progress[1].cursor, 'same');
  }
  const dir = fixture(t);
  const result = await collectSales(dir, products, options(async () => ({ status: 429 })));
  assert.equal(result.monthly_requests, 1);
  assert.equal(result.stop_reason, 'provider_rate_or_quota_limit');
});

test('batches retain more than 50 rows and reconcile observed charges instead of billing every unmapped ID', async t => {
  const dir = fixture(t), catalog = Array.from({ length: 100 }, (_, i) => ({ ...products[0], product_id: i + 1000 }));
  let calls = 0;
  const result = await collectSales(dir, catalog, { ...options(async params => {
    assert.equal(params.ids.split(',').length, 50);
    const response = page(Array.from({ length: 100 }, (_, i) => sale(String(100000 + calls * 100 + i))));
    calls++;
    return { ...response, quotaCost: 2 };
  }), batchSize: 50, maxUnits: 52, maxRequests: 2 });
  assert.equal(calls, 2);
  assert.equal(result.observations, 200);
  assert.equal(result.products_queried, 100);
  assert.equal(result.monthly_requests, 2);
  assert.equal(result.monthly_reserved_units, 4);
  assert.equal(result.products_with_unmapped_query_ids, 0);
  assert.equal(result.matched_catalog_products, 0);
  assert.equal(readState(dir).progress[1000].status, 'batch_scope_read_not_product_verified');
});

test('backfill chooses an affordable saved scope before new reads when a larger scope cannot fit', async t => {
  const dir = fixture(t);
  await collectSales(dir, products.slice(0, 1), options(async () => page([sale()])));
  const state = readState(dir);
  const large = { id: 'large', product_ids: [], query_ids: ['large-0', 'large-1', 'large-2'],
    source_refresh: true, refresh: true, cursor: 'large-cursor', rows: 50, seen: ['large-cursor'] };
  state.batches = { large, small: { id: 'small', product_ids: [], query_ids: ['small-0', 'small-1'],
    source_refresh: true, refresh: true, cursor: 'small-cursor', rows: 50, seen: ['small-cursor'] } };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  await collectSales(dir, products, { ...options(async params => {
    assert.equal(params.ids, 'small-0,small-1'); assert.equal(params.cursor, 'small-cursor');
    return page();
  }), now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, maxUnits: 2, batchSize: 2, focus: 'backfill' });
  assert.deepEqual(readState(dir).batches.large, large);
  assert.equal(readState(dir).batches.small, undefined);
  assert.deepEqual(readState(dir).progress, state.progress);
});

test('backfill reserves the full daily budget for a saved scope instead of starving behind metadata and new products', async t => {
  const dir = fixture(t), catalog = Array.from({ length: 50 }, (_, i) => ({ ...products[0], product_id: i + 1000 }));
  await collectSales(dir, catalog, { ...options(async () => page([sale()], 'saved-scope')), batchSize: 50, maxRequests: 1 });
  const state = readState(dir); state.monthly_units = 1710;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  let calls = 0;
  await collectSales(dir, [...catalog, { ...products[2], set_name: 'SV4K: Ancient Roar' }], {
    ...options(async params => {
      calls++; assert.equal(params.cursor, 'saved-scope'); assert.equal(params.ids.split(',').length, 50); return page();
    }), batchSize: 50, maxUnits: 50, maxRequests: 10, focus: 'backfill', identityRequests: 5,
    now: new Date('2026-12-29T14:00:00Z'), preserveDailyBudget: true,
    readIdentities: async () => { throw Error('metadata must yield to the existing scope'); },
  });
  assert.equal(calls, 1);
  assert.equal(Object.keys(readState(dir).batches).length, 0);
});

test('refresh priority reads an older completed product before undiscovered catalog additions', async t => {
  const dir = fixture(t);
  await collectSales(dir, products.slice(0, 1), options(async () => page([sale()])));
  let calls = 0;
  await collectSales(dir, products, { ...options(async params => {
    calls++; assert.equal(params.ids, '1'); return page();
  }), now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, focus: 'refresh' });
  assert.equal(calls, 1);
});

test('new sales refresh independently of an unchanged historical cursor and stop only after retained overlap', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, { ...options(async () => page([sale()], 'original-history')), maxRequests: 1 });
  const original = Object.values(readState(dir).batches)[0], progress = readState(dir).progress[1];
  const prefix = readFileSync(join(dir, 'observations.jsonl.gz'));
  const next = new Date('2026-12-15T14:00:00Z');
  let result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, null);
    return page([sale('456', { sold_at: '2026-12-15T00:00:00' }), sale()], 'head-catchup');
  }), now: next, maxRequests: 1, focus: 'refresh' });
  assert.equal(result.observations, 2);
  assert.equal(result.pending_refresh_cursors, 1);
  assert.equal(result.products_head_queried_today, 1);
  assert.deepEqual(readState(dir).batches[original.id], original);
  assert.deepEqual(readState(dir).progress[1], progress);
  result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, 'head-catchup'); return page([sale()], 'older-already-backed-up');
  }), now: next, maxRequests: 1, focus: 'refresh' });
  assert.equal(result.observations, 2);
  assert.equal(result.pending_refresh_cursors, 0);
  assert.deepEqual(Object.values(readState(dir).batches), [original]);
  assert.deepEqual(readFileSync(join(dir, 'observations.jsonl.gz')).subarray(0, prefix.length), prefix);
});

test('mixed-card refreshes do not stop at an old page before another card reaches its retained history', async t => {
  const dir = fixture(t), catalog = products.slice(0, 2);
  const a = sale(), b = sale('234', { tcg_card_id: 'base1-99' });
  const config = { now, batchSize: 2, maxRequests: 1, wait: async () => {} };
  await collectSales(dir, catalog, { ...config, read: async () => page([a, b], 'history') });
  const original = Object.values(readState(dir).batches)[0];
  const refresh = { ...config, now: new Date('2026-12-15T14:00:00Z'), focus: 'refresh' };
  await collectSales(dir, catalog, { ...refresh, read: async params => {
    assert.equal(params.cursor, null);
    return page([a, sale('345', { tcg_card_id: 'base1-99' })], 'head-1');
  } });
  let result = await collectSales(dir, catalog, { ...refresh, read: async params => {
    assert.equal(params.cursor, 'head-1'); return page([a], 'head-2');
  } });
  assert.equal(result.pending_refresh_cursors, 1);
  result = await collectSales(dir, catalog, { ...refresh, read: async params => {
    assert.equal(params.cursor, 'head-2'); return page([b], 'unneeded-head-tail');
  } });
  assert.equal(result.pending_refresh_cursors, 0);
  assert.equal(result.observations, 3);
  assert.deepEqual(Object.values(readState(dir).batches), [original]);
});

test('refresh failures preserve historical progress and do not spawn another head request during cooldown', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, { ...options(async () => page([sale()], 'history')), maxRequests: 1 });
  const original = Object.values(readState(dir).batches)[0], progress = readState(dir).progress[1];
  const config = { now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, focus: 'refresh' };
  await assert.rejects(collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, null); return { status: 503 };
  }), ...config }));
  assert.deepEqual(readState(dir).batches[original.id], original);
  assert.deepEqual(readState(dir).progress[1], progress);
  await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, 'history'); return page([sale()], 'history-next');
  }), ...config });
  assert.equal(Object.values(readState(dir).batches).filter(batch => batch.refresh).length, 1);
});

test('a failed unread scope is not cloned into head refresh ahead of previously working products', async t => {
  const dir = fixture(t), catalog = products.slice(0, 2);
  await collectSales(dir, catalog.slice(0, 1), { ...options(async () => page([sale()], 'history')), maxRequests: 1 });
  await assert.rejects(collectSales(dir, catalog, { ...options(async params => {
    assert.equal(params.ids, '2'); return { status: 503 };
  }), maxRequests: 1 }));
  await collectSales(dir, catalog, { ...options(async params => {
    assert.equal(params.ids, '1'); assert.equal(params.cursor, null); return page([sale()], 'overlap');
  }), now: new Date('2026-12-15T14:00:00Z'), maxRequests: 1, focus: 'refresh' });
  assert.equal(Object.values(readState(dir).batches).filter(batch => batch.refresh).length, 0);
  assert.equal(Object.values(readState(dir).batches).find(batch => batch.cursor)?.cursor, 'history');
});

test('all-unmapped batches cost their reported minimum without claiming the products do not exist', async t => {
  const dir = fixture(t);
  const result = await collectSales(dir, products, { ...options(async params => ({
    status: 400, quotaCost: 1, payload: { contract: 'error.v1', error: { code: 'invalid_query', details: {
      invalid: params.ids.split(',').map(input => ({ input, tcgplayer_id: Number(input), reason: 'unmapped_tcgplayer_id' })),
    } } },
  })), batchSize: 50 });
  assert.equal(result.products_with_unmapped_query_ids, 4);
  assert.equal(result.monthly_reserved_units, 1);
  assert.equal(result.pending_batches, 0);
  assert.equal(result.observations, 0);
});

test('discovery leaves older cursors intact and batch pagination resumes its exact original ID scope', async t => {
  const dir = fixture(t);
  await collectSales(dir, products.slice(0, 1), { ...options(async () => page([sale()], 'older')), maxRequests: 1 });
  let scope;
  await collectSales(dir, products, { ...options(async params => {
    scope = params.ids;
    assert.ok(!scope.split(',').includes('1'));
    return page([sale('456')], 'newer');
  }), batchSize: 50, mode: 'discover', maxRequests: 1 });
  assert.equal(readState(dir).progress[1].cursor, 'older');
  await collectSales(dir, products, { ...options(async params => {
    assert.equal(params.ids, '1'); assert.equal(params.cursor, 'older'); return page();
  }), batchSize: 50, maxRequests: 1 });
  await collectSales(dir, [...products, { ...products[0], product_id: 5 }], { ...options(async params => {
    if (params.ids === '5') return page();
    assert.equal(params.ids, scope); assert.equal(params.cursor, 'newer'); return page([sale('789')]);
  }), batchSize: 50, maxRequests: 2 });
  assert.equal(readArchive(dir).trim().split('\n').length, 3);
});

test('legacy checkpoints migrate without resetting charged requests, history, or source cursors', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await collectSales(dir, single, { ...options(async () => page([sale()], 'legacy')), maxRequests: 1 });
  const before = readFileSync(join(dir, 'observations.jsonl.gz')), state = readState(dir);
  state.version = 1; state.cursors_seen = { 1: ['legacy'] };
  delete state.batches; delete state.next_batch; delete state.monthly_units;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const result = await collectSales(dir, single, options(async params => {
    assert.equal(params.ids, '1'); assert.equal(params.cursor, 'legacy'); return page([sale('456')]);
  }));
  assert.equal(result.monthly_reserved_units, 2);
  assert.equal(result.observations, 2);
  assert.deepEqual(readFileSync(join(dir, 'observations.jsonl.gz')).subarray(0, before.length), before);
});

test('discovery resumes a failed first page rather than silently abandoning its query targets', async t => {
  const dir = fixture(t);
  await assert.rejects(collectSales(dir, products, { ...options(async () => page([sale('123', { price_usd: -1 })])),
    batchSize: 50, mode: 'discover', maxRequests: 1 }));
  const result = await collectSales(dir, products, { ...options(async params => {
    assert.equal(params.ids.split(',').length, 4); assert.equal(params.cursor, null); return page([sale()]);
  }), batchSize: 50, mode: 'discover', maxRequests: 1 });
  assert.equal(result.observations, 1);
  assert.equal(result.pending_batches, 0);
});

test('one broken scope is isolated without blocking other products or immediately retrying its singleton', async t => {
  const dir = fixture(t), calls = [];
  const result = await collectSales(dir, products, { ...options(async params => {
    calls.push(params.ids);
    if (params.ids.split(',').includes('1')) return { status: 500 };
    return page(params.ids.split(',').map(id => sale(id)));
  }), batchSize: 2, mode: 'discover' });
  assert.equal(new Set(calls).size, calls.length);
  assert.equal(result.observations, 3);
  assert.equal(result.failed_batches, 1);
  await collectSales(dir, products, { ...options(async () => { throw Error('deferred scopes must not fetch'); }),
    batchSize: 2, mode: 'discover' });
  const recovered = await collectSales(dir, products, { ...options(async params => {
    assert.equal(params.ids, '1'); return page([sale('1')]);
  }), now: new Date('2026-12-14T21:00:00Z'), mode: 'discover' });
  assert.equal(recovered.failed_batches, 0);
  assert.equal(recovered.observations, 4);
});

test('a provider outage stops after three failed scopes without dropping any split work', async t => {
  const dir = fixture(t); let calls = 0;
  await assert.rejects(collectSales(dir, products, { ...options(async () => { calls++; return { status: 503 }; }),
    batchSize: 2, mode: 'discover' }), /Three consecutive/);
  assert.equal(calls, 3);
  const saved = new Set(Object.values(readState(dir).batches).flatMap(batch => batch.product_ids));
  assert.deepEqual([...saved].sort(), [1, 2, 3, 4]);
  assert.ok(Object.values(readState(dir).batches).every(batch => batch.retry_after));
  const expanded = [...products, { ...products[0], product_id: 5 }];
  const continued = await collectSales(dir, expanded, { ...options(async params => {
    assert.equal(params.ids, '5'); return page([sale('5')]);
  }), mode: 'discover', maxRequests: 1 });
  assert.equal(continued.observations, 1);
  assert.deepEqual(new Set(Object.values(readState(dir).batches).flatMap(batch => batch.product_ids)), saved);
  const recovered = await collectSales(dir, expanded, { ...options(async params => {
    assert.ok(!params.ids.split(',').includes('5'));
    return page(params.ids.split(',').map(id => sale(id)));
  }), now: new Date('2026-12-14T21:00:00Z'), mode: 'discover' });
  assert.equal(recovered.failed_batches, 0);
  assert.equal(recovered.observations, 5);
});

test('failed coded queries can read native IDs without replacing their saved query scope', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await assert.rejects(collectSales(dir, single, options(async () => { throw Error('Interrupted'); })));
  const state = readState(dir), original = Object.values(state.batches)[0];
  original.query_ids = ['coded-1']; state.progress[1].query_id = 'coded-1';
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const calls = [];
  const result = await collectSales(dir, single, { ...options(async params => {
    calls.push(params.ids);
    return params.ids === 'coded-1' ? { status: 500 } : page([sale()]);
  }), mode: 'discover', maxUnits: 2 });
  assert.deepEqual(calls, ['coded-1', '1']);
  assert.equal(result.observations, 1);
  assert.equal(result.source_errors_in_last_run, 1);
  assert.equal(result.monthly_reserved_units, 3);
  assert.equal(readState(dir).progress[1].query_id, 'coded-1');
  assert.deepEqual(readState(dir).batches[original.id].query_ids, ['coded-1']);
});

test('native fallback failures do not recurse or claim successful sales coverage', async t => {
  const dir = fixture(t), single = products.slice(0, 1);
  await assert.rejects(collectSales(dir, single, options(async () => { throw Error('Interrupted'); })));
  const state = readState(dir);
  Object.values(state.batches)[0].query_ids = ['coded-1'];
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const calls = [];
  await assert.rejects(collectSales(dir, single, { ...options(async params => {
    calls.push(params.ids); return { status: 503 };
  }), mode: 'discover', maxUnits: 2 }), /No sales page succeeded/);
  assert.deepEqual(calls, ['coded-1', '1']);
  assert.equal(readState(dir).last_successful_sales_read_at, undefined);
  assert.ok(Object.values(readState(dir).batches).every(batch => batch.retry_after));
  assert.equal(readArchive(dir), '');
});
