import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { csv } from '../src/store.js';
import { readProductCatalog, productResolver, writeProductReports } from '../src/ebay-products.js';

const fields = ['product_id', 'category_id', 'group_id', 'set_name', 'name', 'number',
  'rarity', 'card_type', 'hp', 'pokemon', 'source_modified', 'source_build', 'url'];
const product = (product_id, name, set_name, number = '', category_id = 3) => ({
  product_id, name, set_name, number, category_id, source_build: '2026-12-13T20:06:24+0000',
});
const catalog = [
  product(590027, 'Pikachu ex - 238/191', 'SV08: Surging Sparks', '238/191'),
  product(226434, 'Pikachu VMAX (Secret)', 'SWSH04: Vivid Voltage', '188/185'),
  product(42382, 'Charizard', 'Base Set', '004/102'),
  product(106999, 'Charizard', 'Base Set (Shadowless)', '004/102'),
  product(657516, 'Charizard (Black Dot Error)', 'Base Set', '004/102'),
  product(100, 'Surging Sparks Booster Box', 'SV08: Surging Sparks'),
  product(200, 'Pikachu ex - 132/106', 'SV8: Super Electric Breaker', '132/106', 85),
];
const row = (card, grade = 'raw (no grading stated)', overrides = {}) => ({
  item_id: '123', sold_date: '2026-12-12', card, grade, condition: 'Pre-Owned',
  captured_at: '2026-12-13T09:00:00.000Z', item_url: 'https://www.ebay.com/itm/123', ...overrides,
});

test('catalog input retains quoted metadata and rejects incomplete, duplicated or mixed snapshots', () => {
  const products = [...catalog, product(300, 'A box, "special"\nedition', 'Some Set')];
  const parsed = readProductCatalog(gzipSync(csv(products, fields)));
  assert.equal(parsed.length, products.length);
  assert.equal(parsed.at(-1).name, 'A box, "special"\nedition');
  for (const invalid of [[], [catalog[0], catalog[0]],
    [catalog[0], { ...catalog[1], source_build: 'another-build' }],
    [{ ...catalog[0], category_id: 1 }], [{ ...catalog[0], product_id: '' }]]) {
    assert.throws(() => readProductCatalog(gzipSync(csv(invalid, fields))));
  }
  assert.throws(() => readProductCatalog(gzipSync('"product_id","name"\r\n"1","Pikachu"\r\n')));
});

test('species never substitute for card products, sets, numbers, languages or grades', () => {
  const resolve = productResolver(catalog);
  const ex = resolve(row('Pikachu ex Surging Sparks SIR 238/191 | PSA 10', 'PSA 10'));
  const vmax = resolve(row('Pikachu VMAX Vivid Voltage Rainbow 188/185 | raw'));
  assert.equal(ex.product_id, 590027);
  assert.equal(ex.set_name, 'SV08: Surging Sparks');
  assert.equal(ex.collector_number, '238/191');
  assert.equal(ex.grading_company, 'PSA');
  assert.equal(ex.grade_value, 10);
  assert.equal(ex.finish, null);
  assert.equal(ex.product_match_basis, 'provider_search_label_not_listing_verified');
  assert.equal(vmax.product_id, 226434);
  assert.equal(vmax.grading_company, null);
  assert.equal(vmax.grade_value, null);
  for (const label of ['Pikachu', 'Pikachu ex', 'Pikachu ex 238/191',
    'Pikachu ex Surging Sparks 188/185', 'Japanese Pikachu ex Surging Sparks 238/191']) {
    assert.equal(resolve(row(label)).product_id, null);
  }
  assert.equal(resolve(row('Pikachu ex Super Electric Breaker 132/106'), 'Japanese').product_id, 200);
  assert.equal(resolve(row('Pikachu ex Super Electric Breaker 132/106')).product_id, null);
  assert.equal(resolve(row('Pikachu ex Surging Sparks 238/191 | PSA 10')).product_match_status,
    'conflicting_grade');
  assert.equal(resolve(row('Pikachu ex Surging Sparks 238/191 | raw', 'PSA 10')).product_match_status,
    'conflicting_grade');
});

test('same-number reprints and errors stay separate and sealed products do not require a collector number', () => {
  const resolve = productResolver(catalog);
  const unlimited = resolve(row('Charizard Base Set Unlimited 4/102 | raw'));
  assert.equal(unlimited.product_id, 42382);
  assert.equal(unlimited.printing, 'Unlimited');
  assert.equal(resolve(row('Charizard Base Set Shadowless 4/102')).product_id, 106999);
  assert.equal(resolve(row('Charizard Base Set Black Dot Error 4/102')).product_id, 657516);
  assert.equal(resolve(row('Surging Sparks Booster Box')).product_id, 100);
  assert.equal(resolve(row('Booster Box')).product_id, null);
  const ambiguous = productResolver([...catalog, { ...catalog[0], product_id: 999 }]);
  assert.equal(ambiguous(row('Pikachu ex Surging Sparks 238/191')).product_match_status, 'ambiguous');
});

test('hash collector numbers match unique card, set and language identities without a denominator', () => {
  const resolve = productResolver([...catalog,
    product(83456, 'Absol ex', 'Power Keepers', '092/108'),
    product(300, 'Charizard', 'SM Black Star Promos', 'SM60'),
    product(301, 'Box of Disaster', 'Lost Origin', '154/196'),
  ]);
  assert.equal(resolve(row('2007 Pokemon EX Power Keepers Absol ex Holo #92 PSA 9', 'PSA 9')).product_id, 83456);
  assert.equal(resolve(row('Charizard Base Set Shadowless #004')).product_id, 106999);
  assert.equal(resolve(row('Charizard SM Black Star Promos #SM60')).product_id, 300);
  assert.equal(resolve(row('Box of Disaster Lost Origin #154')).product_id, 301);
  assert.equal(resolve(row('PSA 10 Pokemon Pikachu ex Surging Sparks #238', 'PSA 10')).product_id, 590027);
  assert.equal(resolve(row('Pikachu ex Super Electric Breaker #132'), 'Japanese').product_id, 200);
  assert.equal(resolve(row('Pikachu ex Surging Sparks #238 | raw', 'PSA 10')).product_match_status, 'conflicting_grade');
  const ambiguous = productResolver([...catalog,
    { ...catalog[0], product_id: 999, name: 'Pikachu ex - 238/200', number: '238/200' },
  ]);
  assert.equal(ambiguous(row('Pikachu ex Surging Sparks #238')).product_match_status, 'ambiguous');
});

test('hash numbers never substitute for card identity or come from grading labels and contents', () => {
  const resolve = productResolver(catalog);
  for (const label of ['Pikachu ex Surging Sparks #188', 'Pikachu ex #238',
    'Charizard Base Set PSA #4', 'Charizard Base Set PSA4 #4', 'Charizard Base Set PSA GEM-MT #4',
    'Charizard Base Set CGC Pristine #4', 'Charizard Base Set #4 #58',
    'Charizard Base Set #4 Empty Box', 'Charizard Base Set #4 Card Sleeves',
    'Charizard Base Set Booster Pack #4', 'Charizard Base Set Gift Box #4',
    'Pikachu ex Surging Sparks Elite Trainer Box #238', 'Charizard Base Set #4 Card Lot']) {
    assert.equal(resolve(row(label, 'PSA 9')).product_id, null);
  }
});

test('graded singles and box contents never become sealed collection matches', () => {
  const resolve = productResolver([...catalog,
    product(101, 'Surging Sparks Booster Pack', 'SV08: Surging Sparks'),
    product(102, 'Celebrations Ultra-Premium Collection', 'Celebrations'),
    product(103, 'First Partner Illustration Collection (Series 1)', 'First Partner Illustration Collection'),
  ]);
  for (const [label, grade] of [
    ['2021 Pokemon Celebrations Ultra-Premium Collection #4 Charizard PSA 9', 'PSA 9'],
    ['2026 Pokemon First Partner Illustration Collection Series 1 Rowlet PSA 10', 'PSA 10'],
    ['Surging Sparks Booster Box Empty Box', 'raw'],
    ['Surging Sparks Booster Box Card Sleeves', 'raw'],
  ]) assert.equal(resolve(row(label, grade)).product_id, null);
  assert.equal(resolve(row('Surging Sparks Booster Box')).product_id, 100);
  assert.equal(resolve(row('Surging Sparks Booster Pack PSA 10', 'PSA 10')).product_id, 101);
  assert.equal(resolve(row('Pikachu ex Surging Sparks 238/191 PSA 10', 'PSA 10')).product_id, 590027);
});

test('product reports flag conflicting listing labels, retain all rows, and expose every catalog gap', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ebay-products-test-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const rows = [row('Pikachu ex Surging Sparks 238/191'),
    row('Pikachu VMAX Vivid Voltage 188/185', undefined, { captured_at: '2026-12-13T10:00:00.000Z' }),
    row('Pikachu VMAX Vivid Voltage 188/185', undefined, { item_id: '456' }),
    row('Pikachu', undefined, { item_id: '789' })];
  const samples = `${JSON.stringify([{ revision: '1'.repeat(40), rows }])}\n`;
  writeFileSync(join(directory, 'samples.json'), samples);
  writeFileSync(join(directory, 'coverage.json'), JSON.stringify({
    provider: 'Jsonify', sample_rows: 4, last_capture_at: '2026-12-13T10:00:00.000Z',
  }));
  const result = writeProductReports(directory, catalog);
  assert.equal(result.catalog_products, 7);
  assert.equal(result.observed_catalog_products, 1);
  assert.equal(result.products_without_observations, 6);
  assert.equal(result.matched_listing_dates, 1);
  assert.equal(result.unmatched_listing_dates, 2);
  assert.equal(result.marketplace_completeness, 'partial_provider_searches');
  assert.equal(readFileSync(join(directory, 'samples.json'), 'utf8'), samples);
  const observations = gunzipSync(readFileSync(join(directory, 'product-observations.csv.gz'))).toString();
  assert.equal(observations.trimEnd().split('\r\n').length, 5);
  assert.match(observations, /conflicting_provider_products/);
  assert.match(observations, /SV08: Surging Sparks|SWSH04: Vivid Voltage/);
  const inventory = readProductCatalog(readFileSync(join(directory, 'product-coverage.csv.gz')));
  assert.equal(inventory.length, catalog.length);
  assert.equal(inventory.find(p => p.product_id === 200).observation_status, 'not_observed');
  assert.equal(inventory.find(p => p.product_id === 226434).observation_status, 'provider_label_observed');
  const coverage = JSON.parse(readFileSync(join(directory, 'coverage.json'), 'utf8'));
  assert.equal(coverage.last_capture_at, '2026-12-13T10:00:00.000Z');
  assert.ok(coverage.downloads.includes('product-observations.csv.gz'));
  const before = coverage.downloads.filter(file => file.startsWith('product') || file === 'products.csv')
    .map(file => readFileSync(join(directory, file)));
  writeProductReports(directory, catalog);
  assert.deepEqual(coverage.downloads.filter(file => file.startsWith('product') || file === 'products.csv')
    .map(file => readFileSync(join(directory, file))), before);
  writeFileSync(join(directory, 'coverage.json'), JSON.stringify({ ...coverage, sample_rows: 5 }));
  assert.throws(() => writeProductReports(directory, catalog), /reconcile/);
});

test('product exports retain retrieval provenance and select newer untimestamped observations', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ebay-products-test-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const card = 'Pikachu VMAX Vivid Voltage 188/185';
  const rows = [row(card, undefined, { displayed_price_usd: 10 }),
    row(card, undefined, { captured_at: null, retrieved_at: '2026-12-14T09:00:00.000Z', displayed_price_usd: 25 })];
  writeFileSync(join(directory, 'samples.json'), JSON.stringify([{ revision: '1'.repeat(40), rows }]));
  writeFileSync(join(directory, 'coverage.json'), JSON.stringify({ provider: 'Jsonify', sample_rows: 2,
    last_capture_at: '2026-12-13T09:00:00.000Z', freshness: 'unknown' }));
  writeProductReports(directory, catalog);
  const listings = readFileSync(join(directory, 'product-listings.csv'), 'utf8');
  assert.match(listings, /retrieved_at/);
  assert.match(listings, /,"25",/);
  assert.match(listings, /2026-12-14T09:00:00.000Z/);
  assert.doesNotMatch(listings, /,"10",/);
  assert.equal(JSON.parse(readFileSync(join(directory, 'coverage.json'))).freshness, 'unknown');
});
