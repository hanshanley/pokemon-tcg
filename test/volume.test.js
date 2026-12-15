import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { Store, volumeSource } from '../src/store.js';
import { monthHistory, saveMonthHistory, syncVolume, historyFetcher } from '../src/volume.js';

function setup(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const insert = store.db.prepare(`INSERT INTO catalog_products VALUES
    (?,3,604,'Fixture set',?,'','','','',?,'','build',1)`);
  insert.run(1, 'Charizard', '["Charizard"]');
  insert.run(2, 'Trainer', '[]');
  insert.run(3, 'Charizard sealed collection', '["Charizard"]');
  return store;
}

function history({ sku = 101, condition = 'Near Mint', quantity = 3, transactions = 2 } = {}) {
  return { count: 1, result: [{
    skuId: String(sku), condition, variant: 'Holofoil', language: 'English',
    totalQuantitySold: '999', totalTransactionCount: '999',
    buckets: Array.from({ length: 30 }, (_, index) => ({
      bucketStartDate: new Date(Date.UTC(2026, 9, 31 - index)).toISOString().slice(0, 10),
      quantitySold: String(index === 0 ? quantity : 0),
      transactionCount: String(index === 0 ? transactions : 0),
      marketPrice: '123.45',
    })),
  }] };
}

test('real browser CORS failures preserve denial, rate-limit and service-error statuses without reading blocked bodies', async t => {
  let status = 200, allow = false, disconnect = false, browser;
  const origin = createServer((request,response) => {
    response.writeHead(200,{ 'Content-Type': 'text/html' });
    response.end('<!doctype html><title>History transport fixture</title>');
  });
  const api = createServer((request,response) => {
    if (disconnect) return request.socket.destroy();
    response.writeHead(status,{ 'Content-Type': 'application/json',
      ...(allow ? { 'Access-Control-Allow-Origin': '*' } : {}) });
    response.end(JSON.stringify({ count: 0 }));
  });
  t.after(async () => {
    if (browser) await browser.close();
    await Promise.all([origin,api].map(server => new Promise(resolve => server.close(resolve))));
  });
  await Promise.all([origin,api].map(server =>
    new Promise(resolve => server.listen(0,'127.0.0.1',resolve))));
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${origin.address().port}`);
  const fetchHistory = await historyFetcher(page,id => `http://127.0.0.1:${api.address().port}/${id}`);
  for (const code of [401,403,429,503]) {
    status = code;
    assert.deepEqual(await fetchHistory(code),{ status: code, body: null });
  }
  status = 200;
  await assert.rejects(fetchHistory(200),error => error.status == null && /fetch/i.test(error.message));
  disconnect = true;
  await assert.rejects(fetchHistory(201),error => error.status == null);
  disconnect = false;
  allow = true;
  assert.deepEqual(await fetchHistory(202),{ status: 200, body: { count: 0 } });
});

test('daily normalization rejects coarse, duplicated and invalid buckets without inventing missing units', () => {
  const valid = history();
  assert.equal(monthHistory(valid).reduce((sum, row) => sum + row.quantity, 0), 3);
  assert.deepEqual(monthHistory({ count: 0 }), []);
  assert.deepEqual(monthHistory({ count: 0, result: null }), []);
  for (const mutate of [
    p => { p.result[0].buckets[1].bucketStartDate = '2026-10-28'; },
    p => { p.result[0].buckets[1].bucketStartDate = '2026-10-31'; },
    p => { p.result[0].buckets[0].bucketStartDate = '2026-02-30'; },
    p => { p.result[0].buckets[0].quantitySold = null; },
    p => { p.result[0].buckets[0].transactionCount = -1; },
    p => { p.result[0].buckets.pop(); },
    p => { p.result[0].language = ''; },
    p => { p.count = 2; p.result.push(structuredClone(p.result[0])); },
  ]) {
    const payload = structuredClone(valid);
    mutate(payload);
    assert.throws(() => monthHistory(payload));
  }
  assert.throws(() => monthHistory({ count: 0, result: [{}] }));
});

test('overlapping daily imports replace corrected counts atomically and preserve transaction separation', t => {
  const store = setup(t), first = '2026-10-31T12:00:00.000Z', later = '2026-10-31T13:00:00.000Z';
  saveMonthHistory(store, 1, history(), first);
  saveMonthHistory(store, 1, history(), later);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM daily_volume').get().n, 30);
  assert.equal(store.metrics().total.units, 3);
  saveMonthHistory(store, 1, history({ quantity: 6, transactions: 4 }), later);
  assert.deepEqual(store.metrics().total, { sale_records: 4, units: 6, sales_usd: null });
  assert.equal(store.db.prepare('SELECT first_seen FROM daily_volume LIMIT 1').get().first_seen, first);
  const invalid = history({ quantity: 99 });
  invalid.result[0].buckets[10].quantitySold = 'bad';
  assert.throws(() => saveMonthHistory(store, 1, invalid));
  assert.equal(store.metrics().total.units, 6);
  assert.throws(() => saveMonthHistory(store, 999, history()));
  saveMonthHistory(store, 1, history({ quantity: 0, transactions: 0 }), later);
  assert.equal(store.metrics().total.units, 0);
  assert.equal(store.metrics().daily.length, 30);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM bulk_sales').get().n, 0);
});

test('daily SQL filters and species reports sum native transaction counts, never bucket counts or market-price revenue', t => {
  const store = setup(t);
  saveMonthHistory(store, 1, history());
  saveMonthHistory(store, 2, history({ sku: 102, quantity: 5, transactions: 4 }));
  saveMonthHistory(store, 3, history({ sku: 103, condition: 'Unopened', quantity: 7, transactions: 6 }));
  store.addProduct({ url: 'https://www.tcgplayer.com/product/1',
    name: 'Charizard', kind: 'single', pokemon: ['Charizard'] });
  store.record({ id: 1 }, { sales: [{ orderDate: '2026-10-31T12:00:00Z', quantity: 100, purchasePrice: 10 }] });
  const metrics = store.metrics();
  assert.equal(metrics.sales_source, volumeSource);
  assert.equal(metrics.data_kind, 'daily-buckets');
  assert.deepEqual(metrics.total, { sale_records: 12, units: 15, sales_usd: null });
  assert.deepEqual(metrics.pokemon, [{ name: 'Charizard', sale_records: 2, units: 3, sales_usd: null }]);
  assert.equal(store.metrics({ kind: 'sealed' }).total.units, 7);
  assert.equal(store.metrics({ source: 'snapshot' }).total.units, 100);
  assert.equal(store.metrics({ from: '2026-10-30', to: '2026-10-30' }).total.units, 0);
  assert.equal(store.dailyRows({ from: '2026-10-31', to: '2026-10-31' })[0].products_with_history, 3);
  assert.equal(store.pokemonDailyRows({ from: '2026-10-31', to: '2026-10-31' })[0].date_source, '2026-10-31');
  assert.equal([...store.volumeRows({ kind: 'sealed' })].length, 30);
  assert.throws(() => store.saleRows(), /no individual transactions/);
  assert.throws(() => store.volumeRows({ source: 'snapshot' }), /requires/);
  assert.match(metrics.timezone, /not published/);
});

test('all-catalog jobs resume from committed products, retry failures and do not equate empty histories with zero', async t => {
  const store = setup(t), calls = [];
  let fail = true;
  const options = { now: () => new Date('2026-10-31T12:00:00Z'), pause: async () => {}, log: () => {},
    fetchHistory: async id => {
      calls.push(id);
      if (id === 2) return fail ? { status: 500 } : { status: 200, body: { count: 0 } };
      return { status: 200, body: history({ sku: id, condition: id === 3 ? 'Unopened' : 'Near Mint' }) };
    } };
  const paused = await syncVolume(store, { ...options, limit: 2 });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.products_expected, 3);
  assert.equal(paused.products_checked, 2);
  assert.equal(paused.products_failed, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM daily_volume WHERE product_id=2').get().n, 0);
  fail = false;
  const complete = await syncVolume(store, options);
  assert.deepEqual(calls, [1, 2, 2, 3]);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.products_with_history, 2);
  assert.equal(complete.products_without_history, 1);
  assert.equal(complete.products_failed, 0);
  await syncVolume(store, options);
  assert.equal(calls.length, 4);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM daily_volume').get().n, 60);
});

test('rate-limited or denied access stops the sweep rather than requesting every product or fabricating zeroes', async t => {
  const store = setup(t);
  let calls = 0;
  await assert.rejects(syncVolume(store, { pause: async () => {}, log: () => {},
    fetchHistory: async () => { calls++; return { status: 429 }; } }), /unavailable data/);
  assert.equal(calls, 1);
  const state = store.db.prepare('SELECT * FROM volume_runs').get();
  assert.equal(state.status, 'failed');
  assert.equal(state.products_checked, 1);
  assert.equal(state.products_with_history, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM daily_volume').get().n, 0);
});

test('same-day resume refreshes cached windows ending before the queue date without replaying current products', async t => {
  const store = setup(t), calls = [];
  let cached = true;
  const options = { now: () => new Date(`2026-10-31T${cached ? '12' : '13'}:00:00Z`),
    pause: async () => {}, log: () => {}, fetchHistory: async id => {
      calls.push(id);
      if (id === 2) return { status: 200, body: { count: 0 } };
      const body = history({ sku: id });
      if (cached && id === 1) for (const bucket of body.result[0].buckets) {
        bucket.bucketStartDate = new Date(Date.parse(bucket.bucketStartDate) - 86400000).toISOString().slice(0,10);
      }
      return { status: 200, body };
    } };
  await syncVolume(store, options);
  cached = false;
  const state = await syncVolume(store, options);
  assert.deepEqual(calls, [1, 2, 3, 1]);
  assert.equal(state.status, 'complete');
  assert.equal(store.db.prepare(`SELECT fetched_at FROM volume_jobs WHERE product_id=1`).get().fetched_at,
    '2026-10-31T13:00:00.000Z');
  assert.equal(store.db.prepare(`SELECT count(*) AS n FROM daily_volume WHERE product_id=1`).get().n, 31);
});

test('an explicit queue date rejects malformed and future days before making history requests', async t => {
  const store = setup(t);
  for (const queueDate of ['2026-02-30','2026-11-19','not-a-date']) {
    await assert.rejects(syncVolume(store,{
      queueDate, now: () => new Date('2026-11-18T00:00:01Z'),
      fetchHistory: async () => { throw new Error('Must not fetch for an invalid queue date'); },
    }),/valid queue date/);
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM volume_jobs').get().n,0);
});

test('a new queue reuses intact native reads captured today while finishing an older queue', async t => {
  const store = setup(t), captured = '2026-10-31T12:00:00.000Z';
  await syncVolume(store, { queueDate: '2026-10-30', now: () => new Date(captured),
    pause: async () => {}, log: () => {}, fetchHistory: async id => ({ status: 200,
      body: id === 2 ? { count: 0 } : history({ sku: id, condition: id === 3 ? 'Unopened' : 'Near Mint' }) }) });
  const state = await syncVolume(store, { now: () => new Date('2026-10-31T13:00:00Z'),
    fetchHistory: async () => { throw Error('Fresh saved history must not be fetched again'); }, log: () => {} });
  assert.equal(state.status, 'complete');
  assert.equal(state.products_with_history, 2);
  assert.equal(state.products_without_history, 1);
  assert.equal(state.products_failed, 0);
  const jobs = store.db.prepare('SELECT fetched_at,attempts FROM volume_jobs WHERE date_utc=?')
    .all('2026-10-31');
  assert.ok(jobs.every(job => job.fetched_at === captured && job.attempts === 0));
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM daily_volume').get().n, 60);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM volume_jobs WHERE date_utc=? AND attempts=1')
    .get('2026-10-30').n, 3);
});

test('history reuse rejects incomplete prices and windows that do not cover the new queue date', async t => {
  const store = setup(t), calls = [];
  await syncVolume(store, { queueDate: '2026-10-30', now: () => new Date('2026-10-31T12:00:00Z'),
    pause: async () => {}, log: () => {}, fetchHistory: async id => {
      const body = history({ sku: id });
      if (id === 1) for (const bucket of body.result[0].buckets) {
        bucket.bucketStartDate = new Date(Date.parse(bucket.bucketStartDate) - 86400000).toISOString().slice(0, 10);
      }
      return { status: 200, body: id === 2 ? { count: 0 } : body };
    } });
  store.db.prepare('DELETE FROM daily_sale_prices WHERE product_id=3 AND date_source=?').run('2026-10-31');
  const state = await syncVolume(store, { now: () => new Date('2026-10-31T13:00:00Z'),
    pause: async () => {}, log: () => {}, fetchHistory: async id => {
      calls.push(id); return { status: 200, body: history({ sku: id }) };
    } });
  assert.deepEqual(calls, [1, 3]);
  assert.equal(state.status, 'complete');
  assert.equal(store.db.prepare('SELECT fetched_at FROM volume_jobs WHERE date_utc=? AND product_id=2')
    .get('2026-10-31').fetched_at, '2026-10-31T12:00:00.000Z');
});

test('history reuse never borrows closed exports, stale or future checks, or failed jobs', async t => {
  for (const exported of [false, true]) await t.test(exported ? 'closed export' : 'invalid native provenance', async t => {
    const store = setup(t), calls = [];
    await syncVolume(store, { queueDate: '2026-10-30', now: () => new Date('2026-10-31T12:00:00Z'),
      pause: async () => {}, log: () => {}, fetchHistory: async id => ({ status: 200,
        body: id === 2 ? { count: 0 } : history({ sku: id }) }) });
    if (exported) store.db.exec("INSERT INTO volume_export_days VALUES ('2026-10-30','2026-10-29')");
    else {
      for (const [id, stamp] of [[1, '2026-10-30T12:00:00.000Z'], [3, '2026-10-31T14:00:00.000Z']]) {
        store.db.prepare('UPDATE volume_jobs SET fetched_at=? WHERE product_id=?').run(stamp, id);
        store.db.prepare('UPDATE price_checks SET checked_at=? WHERE product_id=?').run(stamp, id);
        store.db.prepare('UPDATE daily_volume SET last_seen=? WHERE product_id=?').run(stamp, id);
        store.db.prepare('UPDATE daily_sale_prices SET observed_at=? WHERE product_id=?').run(stamp, id);
      }
      store.db.exec("UPDATE volume_jobs SET status='failed' WHERE product_id=2");
    }
    const state = await syncVolume(store, { now: () => new Date('2026-10-31T13:00:00Z'),
      pause: async () => {}, log: () => {}, fetchHistory: async id => {
        calls.push(id); return { status: 200, body: id === 2 ? { count: 0 } : history({ sku: id }) };
      } });
    assert.deepEqual(calls, [1, 2, 3]);
    assert.equal(state.status, 'complete');
  });
});

test('same-day catalog changes queue new products and exclude retired jobs without deleting sales history', async t => {
  const store = setup(t), calls = [];
  const options = { now: () => new Date('2026-10-31T12:00:00Z'), pause: async () => {}, log: () => {},
    fetchHistory: async id => {
      calls.push(id);
      return id === 2 ? { status: 500 } : id === 4 ? { status: 200, body: { count: 0 } }
        : { status: 200, body: history({ sku: id }) };
    } };
  await syncVolume(store,{ ...options, limit: 2 });
  store.db.exec(`UPDATE catalog_products SET is_current=0 WHERE product_id IN (1,2);
    INSERT INTO catalog_products VALUES
    (4,3,604,'Set','Bulbasaur','','','','','["Bulbasaur"]','','new-build',1)`);
  const state = await syncVolume(store,options);
  assert.deepEqual(calls,[1,2,3,4]);
  assert.equal(state.status,'complete');
  assert.equal(state.products_expected,2);
  assert.equal(state.products_checked,2);
  assert.equal(state.products_with_history,1);
  assert.equal(state.products_without_history,1);
  assert.equal(state.products_failed,0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM daily_volume WHERE product_id=1').get().n,30);
  assert.equal(store.db.prepare('SELECT status FROM volume_jobs WHERE product_id=2').get().status,'failed');
});

test('existing raw daily history migrates into product/day rollups without losing counts or zero days', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pokemon-volume-migration-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'sales.sqlite'), original = new Store(path);
  try {
    original.db.prepare(`INSERT INTO catalog_products VALUES
      (1,3,604,'Fixture set','Charizard','','','','','["Charizard"]','','build',1)`).run();
    saveMonthHistory(original, 1, history());
    original.db.exec('DROP VIEW reported_product_volume; DROP TABLE volume_product_days');
  } finally { original.close(); }
  const migrated = new Store(path);
  try {
    assert.deepEqual(migrated.metrics().total, { sale_records: 2, units: 3, sales_usd: null });
    assert.equal(migrated.dailyRows().length, 30);
    assert.equal([...migrated.volumeRows()].length, 30);
    saveMonthHistory(migrated, 1, history({ quantity: 8, transactions: 5 }));
    assert.equal(migrated.metrics().total.units, 8);
    assert.equal(migrated.pokemonDailyRows({ from: '2026-10-31', to: '2026-10-31' })[0].units, 8);
  } finally { migrated.close(); }
});

test('actual sale-price ranges bound dollars, preserve corrections, and never substitute market prices', t => {
  const store = setup(t), payload = history();
  const bucket = payload.result[0].buckets[0];
  Object.assign(bucket, { lowSalePrice: '2.00', highSalePrice: '4.00',
    lowSalePriceWithShipping: '2.29', highSalePriceWithShipping: '4.99' });
  saveMonthHistory(store,1,payload);
  let totals = store.saleValueRows()[0];
  assert.equal(totals.priced_units,3);
  assert.equal(totals.sales_lower_usd,6);
  assert.equal(totals.sales_upper_usd,12);
  assert.equal(totals.sales_usd,null);
  assert.equal(store.saleValueRows({},'pokemon').at(-1).priced_sales_upper_usd,12);
  assert.equal([...store.volumeRows()].at(-1).low_sale_price_with_shipping_usd,2.29);
  Object.assign(bucket,{ lowSalePrice: '0.29', highSalePrice: '0.29' });
  saveMonthHistory(store,1,payload);
  assert.equal(store.saleValueRows()[0].sales_usd,0.87);
  for (const values of [{lowSalePrice:'bad'}, {lowSalePrice:'1.333'},
    {lowSalePrice:'5',highSalePrice:'4'}]) {
    const invalid = structuredClone(payload);
    Object.assign(invalid.result[0].buckets[0],values);
    assert.throws(()=>saveMonthHistory(store,1,invalid));
    assert.equal(store.saleValueRows()[0].sales_usd,0.87);
  }
  saveMonthHistory(store,2,history({ sku:102,quantity:5 }));
  totals = store.saleValueRows()[0];
  assert.equal(totals.unpriced_units,5);
  assert.equal(totals.priced_sales_lower_usd,0.87);
  assert.equal(totals.sales_lower_usd,null);
  assert.equal(totals.sales_usd,null);
  delete bucket.lowSalePrice;
  delete bucket.highSalePrice;
  saveMonthHistory(store,1,payload);
  assert.equal(store.saleValueRows()[0].priced_units,0);
  assert.equal(store.saleValueRows()[0].unpriced_units,8);
  assert.equal(store.saleValueRows({ from:'2026-09-01',to:'2026-09-01' })[0].sales_usd,null);
});

test('daily product, Pokemon and set values preserve counts, distinct set IDs, price gaps and corrections', t => {
  const store = setup(t), date = '2026-10-31';
  const insert = store.db.prepare(`INSERT INTO catalog_products VALUES
    (?,?,?,'Fixture set',?,'','','','',?,'','build',1)`);
  insert.run(4, 85, 604, 'Charizard & Mewtwo', '["Charizard","Mewtwo"]');
  insert.run(5, 3, 605, 'Squirtle', '["Squirtle"]');
  insert.run(6, 3, 606, 'No history', '[]');
  const priced = history();
  Object.assign(priced.result[0].buckets[0], { lowSalePrice: '2', highSalePrice: '4' });
  saveMonthHistory(store, 1, priced);
  const extraSku = history({ sku: 106, quantity: 1, transactions: 1 });
  Object.assign(extraSku.result[0].buckets[0], { lowSalePrice: '0.29', highSalePrice: '0.29' });
  saveMonthHistory(store, 1, extraSku);
  saveMonthHistory(store, 2, history({ sku: 102, quantity: 5, transactions: 4 }));
  saveMonthHistory(store, 3, history({ sku: 103, condition: 'Unopened', quantity: 7, transactions: 6 }));
  const multi = history({ sku: 104, quantity: 2, transactions: 1 });
  Object.assign(multi.result[0].buckets[0], { lowSalePrice: '1.25', highSalePrice: '1.25' });
  saveMonthHistory(store, 4, multi);
  const missingPrice = history({ sku: 105, quantity: 4, transactions: 3 });
  missingPrice.result[0].buckets[0].lowSalePrice = '9';
  saveMonthHistory(store, 5, missingPrice);
  const filters = { source: volumeSource, from: date, to: date };
  const products = [...store.saleValueRows(filters, 'product-daily', true)];
  assert.deepEqual(products.map(row => row.product_id), [1, 2, 3, 4, 5]);
  assert.equal(products[0].units, 4);
  assert.equal(products[0].sale_records, 3);
  assert.equal(products[0].sales_lower_usd, 6.29);
  assert.equal(products[0].sales_upper_usd, 12.29);
  assert.equal(products[0].sales_usd, null);
  assert.equal(products[3].sales_usd, 2.5);
  assert.equal(products[4].unpriced_units, 4);
  assert.equal(products[4].sales_lower_usd, null);
  const sets = store.saleValueRows(filters, 'set-daily');
  assert.deepEqual(sets.map(row => [row.category_id, row.group_id]), [[3, 604], [3, 605], [85, 604]]);
  assert.equal(sets[0].units, 16);
  assert.equal(sets[0].unpriced_units, 12);
  assert.equal(sets[0].sales_usd, null);
  const reconcile = rows => {
    const total = store.saleValueRows(filters, 'daily')[0];
    for (const field of ['sale_records', 'units', 'priced_units', 'unpriced_units',
      'priced_sales_lower_usd', 'priced_sales_upper_usd']) {
      assert.equal(rows.reduce((sum, row) => sum + Math.round(row[field] * 100), 0),
        Math.round(total[field] * 100), field);
    }
  };
  reconcile(products);
  reconcile(sets);
  const pokemon = store.saleValueRows(filters, 'pokemon');
  const charizard = pokemon.find(row => row.pokemon_key === 'charizard');
  assert.equal(charizard.units, 6);
  assert.equal(charizard.sale_records, 4);
  assert.equal(charizard.sales_lower_usd, 8.79);
  assert.equal(pokemon.find(row => row.pokemon_key === 'mewtwo').sales_usd, 2.5);
  assert.equal(pokemon.reduce((sum, row) => sum + row.units, 0), 12);
  assert.equal(store.saleValueRows({ ...filters, kind: 'single' })[0].units, 15);
  assert.deepEqual(store.saleValueRows({ ...filters, kind: 'sealed' }, 'product-daily')
    .map(row => row.product_id), [3]);
  assert.deepEqual(store.saleValueRows({ ...filters, kind: 'sealed' }, 'pokemon'), []);
  assert.equal(store.saleValueRows({}, 'product-daily').length, 150);
  assert.equal(store.saleValueRows({}, 'set-daily').length, 90);
  assert.deepEqual(store.saleValueRows({ from: '2026-11-01' }, 'set-daily'), []);
  const zero = store.saleValueRows({ from: '2026-10-30', to: '2026-10-30' }, 'set-daily');
  assert.ok(zero.every(row => row.units === 0 && row.sale_records === 0 && row.sales_usd === 0));
  Object.assign(multi.result[0].buckets[0], { quantitySold: '0', transactionCount: '0' });
  saveMonthHistory(store, 4, multi);
  reconcile(store.saleValueRows(filters, 'product-daily'));
  reconcile(store.saleValueRows(filters, 'set-daily'));
  assert.equal(store.saleValueRows(filters, 'set-daily').at(-1).sales_usd, 0);
  assert.equal(store.saleValueRows(filters, 'pokemon')
    .find(row => row.pokemon_key === 'mewtwo').units, 0);
});

test('legacy successful jobs are backfilled for prices once without reopening priced jobs', async t => {
  const store = setup(t), calls = [];
  const options = {now:()=>new Date('2026-10-31T12:00:00Z'),pause:async()=>{},log:()=>{},
    fetchHistory:async id=>{
      calls.push(id);
      return {status:200,body:id===2?{count:0}:history({sku:id})};
    }};
  await syncVolume(store,options);
  store.db.prepare('DELETE FROM price_checks WHERE product_id=1').run();
  await syncVolume(store,options);
  assert.deepEqual(calls,[1,2,3,1]);
  await syncVolume(store,options);
  assert.equal(calls.length,4);
});
