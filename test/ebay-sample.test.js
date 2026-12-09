import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateSample, normalizeSample, parsePublicSample } from '../src/ebay-sample.js';

const row = {
  item_url: 'https://www.ebay.com/itm/123', sold_date: '2026-11-18',
  captured_at: '2026-11-19T09:00:00+00:00', card: 'Magikarp', grade: 'raw',
  condition: 'Pre-Owned', listing_format: 'best offer accepted',
  currency: 'USD', best_offer_accepted: true, sold_price: 400, shipping_cost: null,
  price_basis: 'asking price; accepted offer undisclosed', listing_title: 'Not archived',
};

function page(rows, overrides = {}) {
  return `<script type="application/json" data-directory-rows>${JSON.stringify({
    table: 'listings', data_access: 'sample', revision: 27,
    rows, oversized_rows: [], has_more: false, ...overrides,
  })}</script>`;
}

test('daily import keeps each sample observation but counts repeated listing/date pairs once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const old = '1'.repeat(40), newest = '2'.repeat(40);
  const updated = { ...row, captured_at: '2026-11-20T09:00:00Z' };
  const sameItemLater = { ...updated, sold_date: '2026-11-19' };
  let version = 1, fetched = 0;
  const read = endpoint => {
    if (endpoint.includes('/commits?')) return (version === 1 ? [old] : [newest,old]).map(sha => ({ sha }));
    fetched++;
    const data = endpoint.endsWith(old) ? [row] : [updated,sameItemLater];
    return { encoding: 'base64', content: Buffer.from(JSON.stringify(data)).toString('base64') };
  };
  assert.equal(updateSample(dir, read, new Date('2026-11-19T13:00:00Z')).distinct_listings, 1);
  version = 2;
  const now = new Date('2026-11-20T13:00:00Z');
  const coverage = updateSample(dir, read, now);
  assert.equal(coverage.distinct_listings, 2);
  assert.equal(coverage.sample_rows, 3);
  assert.equal(coverage.last_capture_at, '2026-11-20T09:00:00.000Z');
  assert.equal(coverage.freshness, 'fresh');
  assert.deepEqual(updateSample(dir, read, now), coverage);
  assert.deepEqual(updateSample(dir, read, new Date('2026-11-21T15:00:00Z')), coverage);
  assert.equal(fetched, 2);
  const csv = readFileSync(join(dir, 'listings.csv'), 'utf8');
  assert.match(csv, /asking price; accepted offer undisclosed/);
  assert.doesNotMatch(csv, /transaction_count|quantity|paid_price|Not archived/);
  assert.match(readFileSync(join(dir, 'daily.csv'), 'utf8'), /"2026-11-18","1"\r\n"2026-11-19","1"/);
  assert.equal(readFileSync(join(dir, 'observations.csv'), 'utf8').trim().split('\r\n').length, 4);
  const files = ['samples.json', 'observations.csv', 'listings.csv', 'daily.csv', 'coverage.json'];
  const before = files.map(file => readFileSync(join(dir, file), 'utf8'));
  for (const invalidNow of ['invalid', '2026-11-20T08:54:00Z']) {
    assert.throws(() => updateSample(dir, read, new Date(invalidNow)), /capture is invalid/);
    assert.deepEqual(files.map(file => readFileSync(join(dir, file), 'utf8')), before);
  }
});

test('upstream delays retain new historical samples, label staleness and recover with a fresh capture', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const old = '1'.repeat(40), newest = '2'.repeat(40);
  let version = 1;
  const read = endpoint => {
    if (endpoint.includes('/commits?')) return (version === 1 ? [old] : [newest, old]).map(sha => ({ sha }));
    const data = endpoint.endsWith(old) ? [row] : [{ ...row, captured_at: '2026-11-21T09:00:00Z' }];
    return { encoding: 'base64', content: Buffer.from(JSON.stringify(data)).toString('base64') };
  };
  const readPage = () => page([row]);
  const stale = updateSample(dir, read, new Date('2026-11-20T15:00:01Z'), readPage);
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.last_capture_at, '2026-11-19T09:00:00.000Z');
  assert.equal(JSON.parse(readFileSync(join(dir, 'coverage.json'), 'utf8')).freshness, 'stale');
  assert.equal(JSON.parse(readFileSync(join(dir, 'samples.json'), 'utf8')).length, 2);
  assert.match(readFileSync(join(dir, 'observations.csv'), 'utf8'), /2026-11-19T09:00:00.000Z/);
  assert.deepEqual(updateSample(dir, read, new Date('2026-11-20T16:00:00Z'), readPage), stale);
  version = 2;
  const recovered = updateSample(dir, read, new Date('2026-11-21T13:00:00Z'));
  assert.equal(recovered.freshness, 'fresh');
  assert.equal(recovered.last_capture_at, '2026-11-21T09:00:00.000Z');
  assert.equal(recovered.sample_rows, 3);
  assert.equal(recovered.distinct_listings, 1);
});

test('a frozen GitHub mirror falls back to fresh public rows with stable provenance and full history', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const sha = '1'.repeat(40);
  const read = endpoint => endpoint.includes('/commits?') ? [{ sha }] : {
    encoding: 'base64', content: Buffer.from(JSON.stringify([row])).toString('base64'),
  };
  let live = { ...row, item_url: 'https://www.ebay.com/itm/456', captured_at: '2026-11-21T09:00:00Z' };
  let pageReads = 0;
  const readPage = () => { pageReads++; return page([live]); };
  const now = new Date('2026-11-21T13:00:00Z');
  const coverage = updateSample(dir, read, now, readPage);
  assert.equal(coverage.freshness, 'fresh');
  assert.equal(coverage.last_capture_at, '2026-11-21T09:00:00.000Z');
  assert.equal(coverage.distinct_listings, 2);
  assert.equal(coverage.sample_rows, 2);
  assert.deepEqual(updateSample(dir, read, now, readPage), coverage);
  live = { ...live, captured_at: '2026-11-22T09:00:00Z', sold_date: '2026-11-21' };
  const next = updateSample(dir, read, new Date('2026-11-22T13:00:00Z'), readPage);
  assert.equal(pageReads, 3);
  assert.equal(next.sample_rows, 3);
  assert.equal(next.distinct_listings, 3);
  assert.equal(next.last_capture_at, '2026-11-22T09:00:00.000Z');
  const samples = JSON.parse(readFileSync(join(dir, 'samples.json'), 'utf8'));
  assert.equal(samples[0].revision, sha);
  assert.match(samples[1].revision, /^jsonify-page:27:[a-f0-9]{64}$/);
  const observations = readFileSync(join(dir, 'observations.csv'), 'utf8');
  assert.match(observations, /2026-11-19T09:00:00.000Z/);
  assert.match(observations, /2026-11-22T09:00:00.000Z/);
  assert.doesNotMatch(JSON.stringify(samples), /Not archived|listing_title|image_url/);
  const files = ['samples.json', 'observations.csv', 'listings.csv', 'daily.csv', 'coverage.json'];
  const before = files.map(file => readFileSync(join(dir, file), 'utf8'));
  for (const html of ['<html>Unavailable</html>', page([{ ...live, captured_at: '2026-11-23T09:00:00Z' }]),
    page([{ ...live, sold_price: '400' }])]) {
    assert.throws(() => updateSample(dir, read, new Date('2026-11-22T13:00:00Z'), () => html));
    assert.deepEqual(files.map(file => readFileSync(join(dir, file), 'utf8')), before);
  }
});

test('public page parsing rejects wrong tables, incomplete samples and ambiguous listings', () => {
  for (const html of [page([row], { table: 'summaries' }), page([row], { data_access: 'full' }),
    page([row], { has_more: true }), page([row], { oversized_rows: [1] }),
    page([row], { revision: 0 }), page([row]) + page([row])]) {
    assert.throws(() => parsePublicSample(html), /complete public listings sample/);
  }
  assert.equal(parsePublicSample(page([], { table: 'summaries' }) + page([row])).rows.length, 1);
});

test('unexpected price units, impossible dates and foreign listing links fail validation', () => {
  for (const overrides of [
    { sold_price: '400' }, { price_basis: 'unknown format' }, { currency: 'EUR' },
    { sold_date: '2026-02-31' }, { sold_date: '2026-11-20' },
    { item_url: 'https://www.ebay.com.example.org/itm/123' },
  ]) assert.throws(() => normalizeSample([{ ...row, ...overrides }]), /Unexpected public eBay sample row/);
});
