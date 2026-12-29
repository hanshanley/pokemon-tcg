import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { collectSales } from '../src/ebay-sales.js';
import { reconcileQueryIdentities } from '../src/ebay-identities.js';

const now = new Date('2026-12-14T14:00:00Z');
const products = [
  { product_id: 11, category_id: 85, group_id: 7, name: 'Pansage', set_name: 'SV4K: Ancient Roar', number: '001/066' },
  { product_id: 12, category_id: 85, group_id: 7, name: 'Ralts', set_name: 'SV4K: Ancient Roar', number: '002/066' },
];
const identities = [1, 2].map(n => ({ tcg_card_id: `SV4K-${n}`, card_number: String(n),
  set_id: 'sv4k', set_name: 'Ancient Roar', language: 'ja', name_en: null }));
const search = (params, rows = identities, has_more = false) => ({ status: 200, quotaCost: 1,
  payload: { contract: 'search.v1', request: params, data: { results: rows, pagination: {
    offset: Number(params.offset), limit: 50, next_cursor: null, has_more,
  } } } });
const sale = { sale_id: 'ebay:123:1', tcg_card_id: 'SV4K-1', sold_at: '2026-12-12T00:00:00',
  price_usd: 2, marketplace: 'ebay', grade_key: 'raw:near_mint', finish: null,
  edition: null, language: 'ja', excluded: false, is_outlier: false,
  title: 'Pansage Ancient Roar 001/066 Japanese', url: 'https://www.ebay.com/itm/123' };
const sales = (rows = [sale], cursor = null) => ({ status: 200, payload: { contract: 'sales.v2',
  generated_at: now.toISOString(), data: { rows, next_cursor: cursor } } });
const options = { now, wait: async () => {}, mode: 'discover', maxRequests: 5, maxUnits: 10 };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ebay-identities-'));
  t.after(() => rmSync(dir, { recursive: true })); return dir;
}

test('a six-unit scheduled pass can recover from a failed sales request after identity discovery', async t => {
  const dir = fixture(t);
  const catalog = Array.from({ length: 6 }, (_, i) => ({
    ...products[0], group_id: i + 1, product_id: i + 100, set_name: `Set ${i}`,
  }));
  const calls = [];
  const result = await collectSales(dir, catalog, {
    ...options, mode: 'balanced', preserveDailyBudget: true, maxUnits: 6, maxRequests: 6,
    identityRequests: 5, batchSize: 10, readIdentities: async params => search(params, []),
    read: async params => {
      calls.push(params.ids);
      return calls.length === 1 ? { status: 500 } : sales([]);
    },
  });
  assert.equal(result.monthly_reserved_units, 6);
  assert.equal(result.monthly_requests, 6);
  assert.equal(result.source_errors_in_last_run, 1);
  assert.equal(new Set(calls).size, 3);
  const state = JSON.parse(readFileSync(join(dir, 'state.json')));
  const [failed] = Object.values(state.batches);
  assert.deepEqual(failed.query_ids, [calls[0]]);
  assert.ok(failed.retry_after);
});

test('set-wide identities recover Japanese queries without treating query targets as listing matches', async t => {
  const dir = fixture(t);
  const result = await collectSales(dir, products, { ...options, identityRequests: 1,
    readIdentities: async params => { assert.equal(params.q, 'Ancient Roar'); return search(params); },
    read: async params => { assert.equal(params.ids, 'SV4K-1,SV4K-2'); return sales([{ ...sale, title: 'Pansage' }]); },
  });
  assert.equal(result.verified_query_aliases, 2);
  assert.equal(result.query_aliases_with_retained_rows, 1);
  assert.equal(result.observations, 1);
  assert.equal(result.matched_catalog_products, 0);
  assert.equal(result.monthly_reserved_units, 3);
  const pages = gunzipSync(readFileSync(join(dir, 'identity-observations.jsonl.gz'))).toString().trim().split('\n');
  assert.equal(JSON.parse(pages[0]).rows.length, 2);
});

test('ambiguous native collector numbers never become acquisition aliases', async t => {
  const duplicate = products.map(p => ({ ...p, number: '001/066' }));
  const result = await collectSales(fixture(t), duplicate, { ...options, identityRequests: 1,
    readIdentities: async params => search(params),
    read: async params => { assert.equal(params.ids, '11,12'); return sales([]); },
  });
  assert.equal(result.verified_query_aliases, 0);
});

test('identity pagination resumes before publishing aliases and every metadata row remains downloadable', async t => {
  const dir = fixture(t);
  let result = await collectSales(dir, products, { ...options, maxRequests: 1, identityRequests: 1,
    readIdentities: async params => search(params, identities, true),
    read: async () => { throw Error('identity request consumed this run budget'); },
  });
  assert.equal(result.verified_query_aliases, 0);
  result = await collectSales(dir, products, { ...options, identityRequests: 1,
    readIdentities: async params => { assert.equal(params.offset, '50'); return search(params, []); },
    read: async params => { assert.equal(params.ids, 'SV4K-1,SV4K-2'); return sales(); },
  });
  assert.equal(result.verified_query_aliases, 2);
  assert.equal(result.observations, 1);
  assert.equal(gunzipSync(readFileSync(join(dir, 'identity-observations.jsonl.gz'))).toString().trim().split('\n').length, 2);
});

test('new aliases do not rewrite active cursor scopes, but replace rejected numeric IDs afterward', async t => {
  const dir = fixture(t);
  await collectSales(dir, products, { ...options, maxRequests: 1, read: async () => sales([], 'older') });
  const scopes = [];
  const recovered = await collectSales(dir, products, { ...options, mode: 'balanced', identityRequests: 1,
    readIdentities: async params => search(params), read: async params => {
      scopes.push(params.ids);
      if (params.ids === '11,12') { assert.equal(params.cursor, 'older'); return sales([]); }
      assert.equal(params.ids, 'SV4K-1,SV4K-2'); assert.equal(params.cursor, null); return sales();
    },
  });
  assert.deepEqual(scopes, ['SV4K-1,SV4K-2', '11,12']);
  assert.equal(recovered.observations, 1);
  const result = await collectSales(dir, products, { ...options, mode: 'balanced', now: new Date('2026-12-15T14:00:00Z'), read: async params => {
    assert.equal(params.ids, 'SV4K-1,SV4K-2'); assert.equal(params.cursor, null); return sales();
  } });
  assert.equal(result.observations, 1);
  assert.equal(result.matched_catalog_products, 1);
});

test('identity outages leave sales working, but access denials never fall through to another request', async t => {
  const result = await collectSales(fixture(t), products, { ...options, identityRequests: 1,
    readIdentities: async () => ({ status: 503 }), read: async () => sales(),
  });
  assert.equal(result.observations, 1);
  assert.equal(result.identity_discovery_error.status, 503);
  await assert.rejects(collectSales(fixture(t), products, { ...options, identityRequests: 1,
    readIdentities: async () => ({ status: 403 }), read: async () => { throw Error('must not fetch sales'); },
  }), /HTTP 403/);
});

test('newly recovered aliases are not also queued as redundant daily refreshes', async t => {
  const dir = fixture(t);
  await collectSales(dir, products, { ...options, read: async () => sales([]) });
  let calls = 0;
  await collectSales(dir, products, { ...options, now: new Date('2026-12-15T14:00:00Z'), mode: 'balanced', identityRequests: 1,
    readIdentities: async params => search(params), read: async params => {
      calls++; assert.equal(params.ids, 'SV4K-1,SV4K-2'); return sales();
    },
  });
  assert.equal(calls, 1);
});

test('mixed identity contracts retain offset scope when the public wrapper ignores advertised cursors', async t => {
  const dir = fixture(t);
  let pages = 0;
  const result = await collectSales(dir, products, { ...options, identityRequests: 3,
    readIdentities: async params => {
      pages++; assert.equal(params.game, 'pokemon');
      if (pages === 1) return search(params, identities.slice(0, 1), true);
      if (pages === 2) assert.equal(params.offset, '50');
      else { assert.equal(params.offset, '100'); assert.equal(params.cursor, undefined); return search(params, [], false); }
      return { status: 200, quotaCost: 1, payload: { contract: 'traded-search.v1', ok: true,
        request: { ...params, limit: 50, offset: Number(params.offset ?? 0) }, data: {
          results: pages === 2 ? identities.slice(1) : [],
          paging: { limit: 50, has_more: pages === 2, next_cursor: pages === 2 ? 'opaque-search-cursor' : null },
        } } };
    },
    read: async params => { assert.equal(params.ids, 'SV4K-1,SV4K-2'); return sales(); },
  });
  assert.equal(pages, 3);
  assert.equal(result.verified_query_aliases, 2);
  assert.equal(result.monthly_reserved_units, 5);
  const retained = gunzipSync(readFileSync(join(dir, 'identity-observations.jsonl.gz'))).toString().trim().split('\n').map(JSON.parse);
  assert.equal(retained.reduce((sum, page) => sum + page.rows.length, 0), 2);
  assert.equal(retained[2].query.offset, '100');
});

test('ignored offsets retain rejected metadata without publishing incomplete identities', async t => {
  const dir = fixture(t);
  let pages = 0;
  const result = await collectSales(dir, products, { ...options, identityRequests: 2,
    readIdentities: async params => ++pages === 1 ? search(params, identities.slice(0, 1), true) :
      search({ ...params, offset: '0' }, identities.slice(1)),
    read: async params => { assert.equal(params.ids, '11,12'); return sales([]); },
  });
  assert.equal(result.verified_query_aliases, 0);
  assert.match(result.identity_discovery_error.message, /Invalid or changed/);
  const retained = gunzipSync(readFileSync(join(dir, 'identity-observations.jsonl.gz'))).toString().trim().split('\n').map(JSON.parse);
  assert.equal(retained[1].query.offset, '50');
  assert.equal(retained[1].response.request.offset, '0');
  assert.equal(retained[1].rows[0].tcg_card_id, 'SV4K-2');
});

test('set traversal alternates old/new groups and prioritizes activity hints without inventing sales', async t => {
  const dir = fixture(t), catalog = [
    products[0], { ...products[0], product_id: 21, group_id: 8, set_name: 'MID: Middle Set' },
    { ...products[1], product_id: 31, group_id: 9, set_name: 'NEW: New Set' },
  ];
  const queries = [], scopes = [];
  const result = await collectSales(dir, catalog, { ...options, identityRequests: 2,
    readIdentities: async params => {
      queries.push(params.q);
      return search(params, params.q === 'New Set' ? [{ ...identities[1], tcg_card_id: 'NEW-2', set_id: 'new', set_name: 'New Set' }] :
        [{ ...identities[0], price: 2 }]);
    },
    read: async params => { scopes.push(params.ids); return sales([]); },
  });
  assert.deepEqual(queries, ['New Set', 'Ancient Roar']);
  assert.deepEqual(scopes, ['SV4K-1,NEW-2', '21']);
  assert.equal(result.verified_query_aliases, 2);
  assert.equal(result.observations, 0);
});

test('metadata-only aliases cannot crowd out unaliased sealed products', async t => {
  const catalog = Array.from({ length: 4 }, (_, i) => ({ ...products[0],
    product_id: 11 + i, number: `00${i + 1}/066` }));
  catalog.push({ product_id: 100, category_id: 3, group_id: 10,
    name: 'Some Set Booster Box', set_name: 'Some Set', number: '' });
  const scopes = [];
  await collectSales(fixture(t), catalog, { ...options, batchSize: 1,
    maxRequests: 3, identityRequests: 1,
    readIdentities: async params => search(params, Array.from({ length: 4 }, (_, i) => ({
      ...identities[0], tcg_card_id: `SV4K-${i + 1}`, card_number: String(i + 1), price: 1,
    }))),
    read: async params => { scopes.push(params.ids); return sales([]); },
  });
  assert.deepEqual(scopes, ['SV4K-1', '100']);
});

test('lost identity provenance stops acquisition rather than silently reusing unbacked aliases', async t => {
  const dir = fixture(t);
  await collectSales(dir, products, { ...options, identityRequests: 1,
    readIdentities: async params => search(params), read: async () => sales(),
  });
  rmSync(join(dir, 'identity-observations.jsonl.gz'));
  for (const identityRequests of [0, 1]) {
    await assert.rejects(collectSales(dir, products, { ...options, identityRequests,
      read: async () => { throw Error('sales must not run after provenance loss'); },
    }), /Missing saved identity observations/);
  }
});

test('uncoded Japanese sets and provider language-prefixed set IDs remain eligible for acquisition', async t => {
  for (const [nativeSet, providerSet, providerName] of [
    ['Expansion Pack', 'ja-base', 'Expansion Pack'],
    ['HSZ: National Beginning Set', 'ja-hsz', 'National Beginning Set'],
    ['SV-P: Promotional Cards', 'ja-sv-p', 'Promotional Cards'],
  ]) {
    const catalog = [{ ...products[0], set_name: nativeSet }];
    const result = await collectSales(fixture(t), catalog, { ...options, identityRequests: 1,
      readIdentities: async params => { assert.equal(params.q, providerName); return search(params,
        [{ ...identities[0], set_id: providerSet, set_name: providerName }]); },
      read: async params => { assert.equal(params.ids, 'SV4K-1'); return sales([]); },
    });
    assert.equal(result.verified_query_aliases, 1);
  }
});

test('uncoded sets require unique native labels and a single provider set across the completed search', async t => {
  const catalog = products.map(p => ({ ...p, set_name: 'Expansion Pack' }));
  for (const native of [catalog, [catalog[0], { ...catalog[1], group_id: 8 }]]) {
    const result = await collectSales(fixture(t), native, { ...options, identityRequests: 2,
      readIdentities: async params => search(params, identities.map((row, i) => ({ ...row,
        set_name: 'Expansion Pack', set_id: `ja-printing-${i}` }))),
      read: async params => { assert.deepEqual(params.ids.split(',').sort(), ['11', '12']); return sales([]); },
    });
    assert.equal(result.verified_query_aliases, 0);
  }
});

test('completed identity evidence is replayable without requests and new catalog ambiguity revokes stale aliases', async t => {
  const dir = fixture(t);
  await collectSales(dir, products, { ...options, identityRequests: 1,
    readIdentities: async params => search(params), read: async () => sales(),
  });
  const statePath = join(dir, 'state.json'), state = JSON.parse(readFileSync(statePath));
  const prefix = readFileSync(join(dir, 'identity-observations.jsonl.gz'));
  const counters = [state.monthly_requests, state.monthly_units];
  state.query_ids = {}; delete state.identity_discovery.matching_version;
  reconcileQueryIdentities(dir, products, state);
  assert.equal(Object.keys(state.query_ids).length, 2);
  reconcileQueryIdentities(dir, [...products, { ...products[0], product_id: 13 }], state);
  assert.equal(state.query_ids[11], undefined);
  assert.equal(state.query_ids[13], undefined);
  assert.equal(state.query_ids[12].id, 'SV4K-2');
  assert.deepEqual([state.monthly_requests, state.monthly_units], counters);
  assert.deepEqual(readFileSync(join(dir, 'identity-observations.jsonl.gz')), prefix);
});
