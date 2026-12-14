import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { catalogQueue, collectSales, normalizeSales } from '../src/ebay-sales.js';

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
const options = read => ({ now, read, wait: async () => {} });

test('the queue covers all products, interleaves sets, and automatically includes newly added IDs', () => {
  assert.deepEqual(catalogQueue(products, {}).map(p => p.product_id), [1, 3, 4, 2]);
  assert.deepEqual(catalogQueue(products, { 1: {} }).map(p => p.product_id), [3, 4, 2]);
  assert.equal(catalogQueue([...products, { ...products[0], product_id: 5 }], {}).length, 5);
});

test('normalization preserves unknown variants and rejects non-sales, bad dates, and incomplete pages', () => {
  const normalized = normalizeSales(page([sale()]).payload, now)[0];
  assert.equal(normalized.reported_price_usd, 2.5);
  assert.equal(normalized.source_sold_at, '2026-12-12T00:00:00');
  assert.equal(normalized.finish, null);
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

test('explicitly unmapped products do not block collection and are not falsely reported as zero sales', async t => {
  const dir = fixture(t);
  const result = await collectSales(dir, products, options(async params => params.ids === '1' ? {
    status: 400, payload: { contract: 'error.v1', error: { code: 'invalid_query',
      details: { invalid: [{ input: '1', tcgplayer_id: 1, reason: 'unmapped_tcgplayer_id' }] } } },
  } : page([sale(params.ids)])));
  assert.equal(result.products_queried, 4);
  assert.equal(result.products_unsupported_by_provider, 1);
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
  const state = readState(dir); state.monthly_requests = 1799;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  let calls = 0;
  let result = await collectSales(dir, single, options(async () => { calls++; return page([], 'last'); }));
  assert.equal(calls, 1); assert.equal(result.monthly_requests, 1800);
  result = await collectSales(dir, single, options(async () => { throw new Error('must not fetch'); }));
  assert.equal(result.stop_reason, 'project_monthly_quota');
  result = await collectSales(dir, single, { ...options(async params => {
    assert.equal(params.cursor, 'last'); return page();
  }), now: new Date('2027-01-01T00:00:00Z') });
  assert.equal(result.monthly_requests, 1); assert.equal(result.observations, 1);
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
