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

test('a deleted mirror attachment falls back to the public page and preserves retained history', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const old = '1'.repeat(40), removed = '2'.repeat(40);
  const now = new Date('2026-11-19T13:00:00Z');
  let deleted = false, pageReads = 0;
  const read = endpoint => {
    if (endpoint.includes('/commits?')) return (deleted ? [removed, old] : [old]).map(sha => ({ sha }));
    if (endpoint.endsWith(`/commits/${removed}`)) return { files: [{
      filename: 'datasets/ebay-us-pok-mon-sold-listings-9c1de2dcf5cc/outputs/77b8757ad9a2/listings-8a836f245cd6/sample.json',
      status: 'removed',
    }] };
    if (endpoint.endsWith(removed)) throw Object.assign(new Error('Not Found'), { httpStatus: 404 });
    return { encoding: 'base64', content: Buffer.from(JSON.stringify([row])).toString('base64') };
  };
  updateSample(dir, read, now);
  deleted = true;
  const readPage = () => {
    pageReads++;
    return page([{ ...row, item_url: 'https://www.ebay.com/itm/456' }]);
  };
  const coverage = updateSample(dir, read, now, readPage);
  assert.equal(pageReads, 1); // Even a fresh mirror capture must not hide the deletion.
  assert.equal(coverage.sample_rows, 2);
  assert.equal(coverage.distinct_listings, 2);
  assert.deepEqual(updateSample(dir, read, now, readPage), coverage);
  const samples = JSON.parse(readFileSync(join(dir, 'samples.json')));
  assert.equal(samples[0].revision, old);
  assert.equal(samples[0].rows[0].item_id, '123');
  assert.equal(samples.some(sample => sample.revision === removed), false);
  assert.match(samples[1].revision, /^jsonify-page:/);

  const files = ['samples.json', 'observations.csv', 'listings.csv', 'daily.csv', 'coverage.json'];
  const before = files.map(file => readFileSync(join(dir, file), 'utf8'));
  assert.throws(() => updateSample(dir, read, now, () => '<html>Unavailable</html>'), /complete public listings sample/);
  assert.deepEqual(files.map(file => readFileSync(join(dir, file), 'utf8')), before);
});

test('mirror errors are fatal unless a 404 is confirmed as removal of the exact attachment', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const old = '1'.repeat(40), newest = '2'.repeat(40);
  const now = new Date('2026-11-19T13:00:00Z');
  const attachment = { encoding: 'base64', content: Buffer.from(JSON.stringify([row])).toString('base64') };
  updateSample(dir, endpoint => endpoint.includes('/commits?') ? [{ sha: old }] : attachment, now);
  const files = ['samples.json', 'observations.csv', 'listings.csv', 'daily.csv', 'coverage.json'];
  const before = files.map(file => readFileSync(join(dir, file), 'utf8'));
  const filename = 'datasets/ebay-us-pok-mon-sold-listings-9c1de2dcf5cc/outputs/77b8757ad9a2/listings-8a836f245cd6/sample.json';
  for (const httpStatus of [undefined, 401, 403, 404, 429, 500]) {
    for (const files of [undefined, [], [{ filename, status: 'modified' }],
      [{ filename: 'other/sample.json', status: 'removed' }]]) {
      const failure = Object.assign(new Error('Mirror request failed'), { httpStatus });
      assert.throws(() => updateSample(dir, endpoint => {
        if (endpoint.includes('/commits?')) return [{ sha: newest }, { sha: old }];
        if (endpoint.endsWith(`/commits/${newest}`)) {
          assert.equal(httpStatus, 404);
          return { files };
        }
        throw failure;
      }, now, () => { assert.fail('Unverified mirror failure must not use the public page'); }),
      error => error === failure);
    }
  }
  assert.deepEqual(files.map(file => readFileSync(join(dir, file), 'utf8')), before);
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

test('public browsing follows every cursor from one revision and verifies the entire row count', () => {
  const first = { ...row, row_key: 'first' };
  const second = { ...row, row_key: 'second', item_url: 'https://www.ebay.com/itm/456' };
  const initial = page([first], { data_access: 'browse', row_count: 2,
    has_more: true, next_cursor: 'next' });
  const requests = [];
  const parsed = parsePublicSample(initial, (cursor, revision) => {
    requests.push({ cursor, revision });
    return { table: 'listings', data_access: 'browse', revision: 27,
      rows: [second], has_more: false, oversized_rows: [] };
  });
  assert.deepEqual(requests, [{ cursor: 'next', revision: 27 }]);
  assert.deepEqual(parsed.rows, normalizeSample([first, second]));
  assert.equal(parsed.scope, 'public-browse');
  assert.equal(parsed.source_rows, 2);
  assert.match(parsed.revision, /^jsonify-page:27:[a-f0-9]{64}$/);
});

test('unkeyed browse pages preserve unknown capture times and cache independently of retrieval time', () => {
  const { captured_at, ...uncaptured } = row;
  const now = new Date('2026-11-21T13:00:00Z');
  const initial = page([uncaptured], { data_access: 'browse', row_count: 2, has_more: true, next_cursor: 'next' });
  const parsed = parsePublicSample(initial, () => ({ table: 'listings', data_access: 'browse', revision: 27,
    rows: [{ ...uncaptured, item_url: 'https://www.ebay.com/itm/456' }], has_more: false, oversized_rows: [] }), [], undefined, now);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.capture_timestamps_complete, false);
  assert.equal(parsed.rows[0].captured_at, null);
  assert.equal(parsed.rows[0].retrieved_at, now.toISOString());
  assert.equal(parsePublicSample(initial, () => { throw new Error('Cached publication was refetched'); },
    [parsed], undefined, new Date('2026-11-22T13:00:00Z')), parsed);
  const repeatedFacts = parsePublicSample(initial, () => ({ table: 'listings', data_access: 'browse', revision: 27,
    rows: [uncaptured], has_more: false, oversized_rows: [] }), [], undefined, now);
  assert.equal(repeatedFacts.rows.length, 2);
  assert.equal(repeatedFacts.row_keys_provided, false);
  assert.throws(() => parsePublicSample(page([uncaptured], { data_access: 'browse', row_count: 3,
    has_more: true, next_cursor: 'next' }), () => ({ table: 'listings', data_access: 'browse', revision: 27,
    rows: [uncaptured], has_more: true, next_cursor: 'next', oversized_rows: [] }), [], undefined, now), /cursor/);
  const distinctSourceRows = parsePublicSample(initial, () => ({ table: 'listings', data_access: 'browse', revision: 27,
    rows: [{ ...uncaptured, listing_title: 'Different source listing label' }], has_more: false,
    oversized_rows: [] }), [], undefined, now);
  assert.equal(distinctSourceRows.rows.length, 2);
  assert.equal(distinctSourceRows.rows[1].listing_title, undefined);
  assert.throws(() => normalizeSample([uncaptured]));
  assert.throws(() => normalizeSample([{ ...uncaptured, sold_date: '2026-11-22' }], now));
});

test('untimestamped publications retain older captures without claiming retrieval is source freshness', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const { captured_at, ...uncaptured } = row, sha = '1'.repeat(40);
  const read = endpoint => endpoint.includes('/commits?') ? [{ sha }] : {
    encoding: 'base64', content: Buffer.from(JSON.stringify([row])).toString('base64'),
  };
  let revision = 27;
  let published = '2026-11-21T09:00:00Z';
  const readPage = () => `<dd data-output-publication><time datetime="${published}">Published</time></dd>` +
    page([uncaptured], { data_access: 'browse', row_count: 1, revision });
  let c = updateSample(dir, read, new Date('2026-11-21T13:00:00Z'), readPage);
  assert.equal(c.freshness, 'unknown');
  assert.equal(c.last_capture_at, '2026-11-19T09:00:00.000Z');
  assert.equal(c.sample_rows, 2);
  assert.equal(c.last_publication_at, '2026-11-21T09:00:00.000Z');
  published = '2026-11-22T09:00:00Z';
  c = updateSample(dir, read, new Date('2026-11-22T13:00:00Z'), readPage);
  assert.equal(c.sample_rows, 2);
  assert.equal(c.last_publication_at, '2026-11-22T09:00:00.000Z');
  revision++;
  c = updateSample(dir, read, new Date('2026-11-22T13:00:00Z'), readPage);
  assert.equal(c.sample_rows, 2);
  assert.equal(c.freshness, 'unknown');
  assert.equal(c.last_capture_at, '2026-11-19T09:00:00.000Z');
  assert.match(readFileSync(join(dir, 'observations.csv'), 'utf8'), /retrieved_at/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'samples.json')))[1].rows[0].captured_at, null);
  published = '2026-11-23T09:00:00Z';
  assert.throws(() => updateSample(dir, read, new Date('2026-11-22T13:00:00Z'), readPage), /publication time/);
});

test('a source with no capture timestamps can retain factual rows with explicitly unknown freshness', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const { captured_at, ...uncaptured } = row, sha = '1'.repeat(40);
  const read = endpoint => endpoint.includes('/commits?') ? [{ sha }] : {
    encoding: 'base64', content: Buffer.from(JSON.stringify([uncaptured])).toString('base64'),
  };
  const c = updateSample(dir, read, new Date('2026-11-21T13:00:00Z'),
    () => page([uncaptured], { data_access: 'browse', row_count: 1 }));
  assert.equal(c.last_capture_at, null);
  assert.equal(c.freshness, 'unknown');
  assert.equal(c.sample_rows, 1);
});

test('public browsing rejects missing rows, repeated keys or cursors and changed publications', () => {
  const first = { ...row, row_key: 'first' };
  const second = { ...row, row_key: 'second' };
  const initial = page([first], { data_access: 'browse', row_count: 3,
    has_more: true, next_cursor: 'next' });
  const next = { table: 'listings', data_access: 'browse', revision: 27,
    rows: [second], has_more: false, oversized_rows: [] };
  for (const overrides of [
    {}, { revision: 28 }, { data_access: 'sample' }, { table: 'summaries' },
    { oversized_rows: [1] }, { row_count: 4 }, { rows: [first] },
    { rows: [{ ...second, row_key: undefined }] },
    { has_more: true, next_cursor: 'next' }, { has_more: true, next_cursor: null },
  ]) assert.throws(() => parsePublicSample(initial, () => ({ ...next, ...overrides })));
  for (const overrides of [{ row_count: 0 }, { row_count: 100001 }, { row_count: 1.5 },
    { row_count: undefined }, { has_more: false }, { next_cursor: null }]) {
    assert.throws(() => parsePublicSample(page([first], { data_access: 'browse', row_count: 3,
      has_more: true, next_cursor: 'next', ...overrides }), () => {
      throw new Error('Unexpected request');
    }));
  }
});

test('public page retries are bounded, back off on gateway errors and never retry denials', () => {
  const first = { ...row, row_key: 'first' };
  const initial = page([first], { data_access: 'browse', row_count: 2,
    has_more: true, next_cursor: 'next' });
  const next = { table: 'listings', data_access: 'browse', revision: 27,
    rows: [{ ...row, row_key: 'second' }], has_more: false, oversized_rows: [] };
  for (const httpStatus of [502, 503, 504]) {
    let attempts = 0;
    const waits = [];
    assert.equal(parsePublicSample(initial, () => {
      if (++attempts < 3) throw Object.assign(new Error('Temporary gateway error'), { httpStatus });
      return next;
    }, [], ms => waits.push(ms)).rows.length, 2);
    assert.equal(attempts, 3);
    assert.deepEqual(waits, [2000, 4000]);
  }
  for (const httpStatus of [undefined, 400, 401, 403, 404, 409, 429, 500, 503]) {
    let attempts = 0;
    assert.throws(() => parsePublicSample(initial, () => {
      attempts++;
      throw Object.assign(new Error('Unavailable'), { httpStatus });
    }, [], () => {}), /Unavailable/);
    assert.equal(attempts, httpStatus === 503 ? 3 : 1);
  }
  let attempts = 0, records = 1;
  assert.throws(() => parsePublicSample(page([first], { data_access: 'browse', row_count: 2000,
    has_more: true, next_cursor: 'next' }), () => {
    if (++attempts < 3) throw Object.assign(new Error('Temporary gateway error'), { httpStatus: 503 });
    return { ...next, rows: [{ ...row, row_key: String(++records) }],
      has_more: true, next_cursor: String(records) };
  }, [], () => {}), /request limit/);
  assert.equal(attempts, 1999);
});

test('complete public publications retain new facts and multiplicity without duplicating all prior history', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const sha = '1'.repeat(40);
  const read = endpoint => endpoint.includes('/commits?') ? [{ sha }] : {
    encoding: 'base64', content: Buffer.from(JSON.stringify([row])).toString('base64'),
  };
  const first = { ...row, row_key: 'first' };
  const second = { ...row, row_key: 'second', item_url: 'https://www.ebay.com/itm/456',
    captured_at: '2026-11-21T09:00:00Z' };
  const third = { ...second, row_key: 'third' };
  let revision = 27, reads = 0;
  const readPage = () => page([first], { data_access: 'browse', row_count: revision === 27 ? 2 : 3,
    revision, has_more: true, next_cursor: 'next' });
  const readRows = () => {
    reads++;
    return { table: 'listings', data_access: 'browse', revision,
      rows: revision === 27 ? [second] : [second, third], has_more: false, oversized_rows: [] };
  };
  const now = new Date('2026-11-21T13:00:00Z');
  const firstCoverage = updateSample(dir, read, now, readPage, readRows);
  assert.equal(firstCoverage.sample_rows, 2);
  assert.equal(firstCoverage.freshness, 'fresh');
  assert.deepEqual(firstCoverage.last_complete_publication, { revision: 27, rows: 2, row_keys_provided: true });
  assert.deepEqual(updateSample(dir, read, now, readPage, readRows), firstCoverage);
  assert.equal(reads, 1);
  revision = 28;
  const nextCoverage = updateSample(dir, read, now, readPage, readRows);
  assert.equal(nextCoverage.sample_rows, 3);
  assert.equal(nextCoverage.distinct_listings, 2);
  assert.deepEqual(nextCoverage.last_complete_publication, { revision: 28, rows: 3, row_keys_provided: true });
  const retained = JSON.parse(readFileSync(join(dir, 'samples.json'), 'utf8'));
  assert.equal(retained[0].revision, sha);
  assert.deepEqual(retained.map(sample => sample.rows.length), [1, 1, 1]);
  first.sold_price = 401;
  assert.equal(updateSample(dir, read, now, readPage, readRows).sample_rows, 4);
  assert.equal(reads, 3);
  const files = ['samples.json', 'observations.csv', 'listings.csv', 'daily.csv', 'coverage.json'];
  const before = files.map(file => readFileSync(join(dir, file), 'utf8'));
  revision = 29;
  assert.throws(() => updateSample(dir, read, now, readPage, () => ({
    table: 'listings', data_access: 'browse', revision: 30,
    rows: [second, third], has_more: false, oversized_rows: [],
  })), /publication changed/);
  assert.deepEqual(files.map(file => readFileSync(join(dir, file), 'utf8')), before);
});

test('a recovered mirror never downgrades established full browsing back to its small sample', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const old = '1'.repeat(40), newest = '2'.repeat(40);
  let recovered = false, pageReads = 0;
  const first = { ...row, row_key: 'first' };
  const second = { ...row, row_key: 'second', item_url: 'https://www.ebay.com/itm/456',
    captured_at: '2026-11-22T09:00:00Z' };
  const third = { ...second, row_key: 'third', item_url: 'https://www.ebay.com/itm/789' };
  const read = endpoint => endpoint.includes('/commits?') ?
    (recovered ? [newest, old] : [old]).map(sha => ({ sha })) : {
      encoding: 'base64', content: Buffer.from(JSON.stringify(endpoint.endsWith(old) ? [first] : [second])).toString('base64'),
    };
  const readPage = () => {
    pageReads++;
    return page(recovered ? [first, second, third] : [first], { data_access: 'browse',
      row_count: recovered ? 3 : 1, revision: recovered ? 28 : 27 });
  };
  updateSample(dir, read, new Date('2026-11-21T13:00:00Z'), readPage);
  recovered = true;
  const coverage = updateSample(dir, read, new Date('2026-11-22T13:00:00Z'), readPage);
  assert.equal(pageReads, 2);
  assert.equal(coverage.sample_rows, 3);
  assert.equal(coverage.distinct_listings, 3);
  assert.deepEqual(coverage.last_complete_publication, { revision: 28, rows: 3, row_keys_provided: true });
});

test('unexpected price units, impossible dates and foreign listing links fail validation', () => {
  for (const overrides of [
    { sold_price: '400' }, { price_basis: 'unknown format' }, { currency: 'EUR' },
    { sold_date: '2026-02-31' }, { sold_date: '2026-11-20' },
    { item_url: 'https://www.ebay.com.example.org/itm/123' },
  ]) assert.throws(() => normalizeSample([{ ...row, ...overrides }]), /Unexpected public eBay sample row/);
});
