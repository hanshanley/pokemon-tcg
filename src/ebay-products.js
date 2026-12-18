import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { csv } from './store.js';

const catalogFields = ['product_id', 'category_id', 'group_id', 'set_name', 'name', 'number',
  'rarity', 'card_type', 'hp', 'pokemon', 'source_modified', 'source_build', 'url'];
const saleFields = ['item_id', 'sold_date', 'card', 'grade', 'condition', 'listing_format',
  'currency', 'displayed_price_usd', 'shipping_cost_usd', 'price_basis',
  'best_offer_accepted', 'captured_at', 'retrieved_at', 'item_url', 'revision'];
const identityFields = ['product_id', 'product_name', 'set_name', 'collector_number', 'language',
  'printing', 'finish', 'grading_company', 'grade_value', 'product_match_status', 'product_match_basis'];
const productFiles = ['product-observations.csv.gz', 'product-listings.csv', 'product-daily.csv',
  'products.csv', 'product-coverage.csv.gz'];

function parseCsv(text) {
  const rows = [];
  let row = [], value = '', quoted = false, closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { value += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else value += c;
    } else if (c === ',' || c === '\n' || c === '\r') {
      row.push(value); value = ''; closed = false;
      if (c !== ',') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        rows.push(row); row = [];
      }
    } else if (c === '"' && !value && !closed) quoted = true;
    else {
      if (closed || c === '"') throw new Error('Invalid product catalog CSV quoting.');
      value += c;
    }
  }
  if (quoted) throw new Error('Unterminated product catalog CSV field.');
  if (row.length || value || closed) rows.push([...row, value]);
  const header = rows.shift();
  if (!header || new Set(header).size !== header.length ||
      !catalogFields.every(field => header.includes(field))) {
    throw new Error('Missing product catalog columns.');
  }
  return rows.map(values => {
    if (values.length !== header.length) throw new Error('Incomplete product catalog CSV row.');
    return Object.fromEntries(header.map((field, i) => [field, values[i]]));
  });
}

export function readProductCatalog(compressed) {
  const products = parseCsv(gunzipSync(compressed, { maxOutputLength: 100_000_000 }).toString('utf8'));
  const ids = new Set(), builds = new Set();
  for (const product of products) {
    product.product_id = Number(product.product_id);
    product.category_id = Number(product.category_id);
    if (!Number.isSafeInteger(product.product_id) || product.product_id < 1 ||
        ![3, 85].includes(product.category_id) || !product.name.trim() || !product.set_name.trim() ||
        !product.source_build || ids.has(product.product_id)) {
      throw new Error('Invalid or duplicate canonical catalog product.');
    }
    ids.add(product.product_id); builds.add(product.source_build);
  }
  if (!products.length || builds.size !== 1) throw new Error('Empty or mixed-build product catalog.');
  return products;
}

function words(value) {
  return String(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function number(value) {
  return String(value).toUpperCase().replace(/\s/g, '').replace(/\d+/g, n => String(Number(n)));
}

function setWords(value) {
  return words(value.replace(/^[A-Z][A-Z\d.-]*\s*:\s*/i, '')
    .replace(/\b(?:Scarlet\s*&\s*Violet|Sword\s*&\s*Shield)\b/gi, ''));
}

export function productResolver(products) {
  const numbered = new Map(), shortNumbered = new Map(), sealed = [];
  for (const product of products) {
    const name = product.name.replace(/\(([^)]+)\)/g, (_, qualifier) =>
      /^(?:Alternate (?:Full )?Art(?: Secret)?|Secret|Full Art|(?:Special )?Illustration Rare|Ultra Rare)$/i
        .test(qualifier.trim()) ? '' : ` ${qualifier} `);
    const candidate = { ...product, search_name: words(name
      .replace(/\s*-\s*[A-Z]*\d+\s*\/\s*[A-Z]*\d+\b/gi, '')),
    search_set: setWords(product.set_name) };
    if (product.number) {
      for (const [index, value] of [[numbered, product.number], [shortNumbered, String(product.number).split('/')[0]]]) {
        const key = `${product.category_id}:${number(value)}`;
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(candidate);
      }
    } else if (/booster|trainer box|collection|deck|tin|case|bundle/i.test(product.name)) sealed.push(candidate);
  }
  return (row, language = 'English') => {
    const empty = { ...Object.fromEntries(identityFields.map(field => [field, null])),
      product_match_status: 'unmatched', product_match_basis: null };
    const category = { English: 3, Japanese: 85 }[language];
    if (!category || language === 'English' && /\b(?:japanese|jpn|japan)\b/i.test(row.card)) return empty;
    const label = row.card.split('|')[0].trim(), text = ` ${words(label)} `;
    const collector = /\b([A-Z]{0,4}\d{1,4})\s*\/\s*([A-Z]{0,4}\d{1,4})\b/i.exec(label);
    const hashes = [...label.matchAll(/#\s*([A-Z]{0,4}\d{1,4})\b/gi)];
    const gradingHash = /\b(?:PSA|BGS|CGC|SGC)\s*:?\s*(?:(?:gem|mint|mt|nm|pristine|perfect|black|label|10|[0-9](?:\.5)?)[\s:-]*){0,4}#/i;
    const shortCollector = hashes.length === 1 && !gradingHash.test(label) ? hashes[0][1] : null;
    const graded = /\b(?:PSA|BGS|CGC|SGC)\s*:?\s*(?:10|[0-9](?:\.5)?)\b/i;
    if (!collector && (/\b(?:empty|box only|sleeves?|dividers?|dice|coins?|counters?|code cards?)\b/i.test(label) ||
        !shortCollector && (hashes.length ||
        (graded.test(row.grade) || graded.test(label)) && !/\bbooster\s+pack\b/i.test(label)))) return empty;
    const candidates = collector ? numbered.get(`${category}:${number(`${collector[1]}/${collector[2]}`)}`) ?? [] :
      shortCollector ? shortNumbered.get(`${category}:${number(shortCollector)}`) ?? [] : sealed;
    let matches = candidates.filter(p => p.category_id === category &&
      p.search_name.split(' ').every(token => text.includes(` ${token} `)) && p.search_set &&
      p.search_set.split(' ').every(token => text.includes(` ${token} `)));
    const specificity = p => `${p.search_set} ${p.search_name}`.split(' ').length;
    const best = Math.max(...matches.map(specificity));
    matches = matches.filter(p => specificity(p) === best);
    if (matches.length !== 1) return { ...empty,
      product_match_status: matches.length ? 'ambiguous' : 'unmatched' };
    const product = matches[0], identityText = ` ${product.search_name} ${product.search_set} `;
    if (!collector && shortCollector && text.split(' ').some(token =>
      /^(?:box(?:es)?|packs?|decks?|tins?|lots?|bundles?|etbs?)$/.test(token) &&
      !identityText.includes(` ${token} `))) return empty;
    const grade = /^(PSA|BGS|CGC|SGC)\s+(10|[0-9](?:\.5)?)$/i.exec(row.grade.trim());
    const labelGrade = /\|\s*(PSA|BGS|CGC|SGC)\s+(10|[0-9](?:\.5)?)\s*$/i.exec(row.card);
    if (/\|\s*raw\s*$/i.test(row.card) && grade ||
        labelGrade && (!grade || labelGrade[1].toUpperCase() !== grade[1].toUpperCase() ||
        labelGrade[2] !== grade[2])) return { ...empty, product_match_status: 'conflicting_grade' };
    return { product_id: product.product_id, product_name: product.name, set_name: product.set_name,
      collector_number: product.number || null, language,
      printing: /\bunlimited\b/i.test(label) ? 'Unlimited' :
        /\b1st edition\b/i.test(label) ? '1st Edition' : null,
      finish: null,
      grading_company: grade?.[1].toUpperCase() ?? null, grade_value: grade ? Number(grade[2]) : null,
      product_match_status: 'label_matched', product_match_basis: 'provider_search_label_not_listing_verified' };
  };
}

export function writeProductReports(directory, products, catalogStatus = 'downloaded') {
  const samples = JSON.parse(readFileSync(join(directory, 'samples.json'), 'utf8'));
  const coverage = JSON.parse(readFileSync(join(directory, 'coverage.json'), 'utf8'));
  const resolveProduct = productResolver(products), labels = new Map(), identities = new Map();
  const observations = samples.flatMap(({ revision, rows }) => rows.map(row => {
    const key = JSON.stringify([row.card, row.grade]);
    if (!labels.has(key)) labels.set(key, { card: row.card, grade: row.grade, ...resolveProduct(row) });
    const observation = { ...row, revision, ...labels.get(key) };
    const listingKey = `${row.item_id}:${row.sold_date}`;
    if (!identities.has(listingKey)) identities.set(listingKey, { products: new Set(), rows: [] });
    const identity = identities.get(listingKey);
    if (observation.product_id) identity.products.add(observation.product_id);
    identity.rows.push(observation);
    return observation;
  }));
  const listings = [...identities.values()].map(identity => {
    if (identity.products.size > 1) for (const row of identity.rows) {
      for (const field of identityFields) row[field] = null;
      row.product_match_status = 'conflicting_provider_products';
    }
    return identity.rows.reduce((latest, row) =>
      (latest.captured_at ?? latest.retrieved_at) <= (row.captured_at ?? row.retrieved_at) ? row : latest);
  }).sort((a, b) => a.sold_date.localeCompare(b.sold_date) || a.item_id.localeCompare(b.item_id));
  if (coverage.provider !== 'Jsonify' || coverage.sample_rows !== observations.length ||
      !observations.length || coverage.distinct_listings !== undefined &&
      coverage.distinct_listings !== listings.length) {
    throw new Error('Retained eBay observations do not reconcile with source coverage.');
  }
  const daily = new Map(), totals = new Map(), observed = new Map();
  for (const row of listings.filter(row => row.product_id)) {
    if (!observed.has(row.product_id)) observed.set(row.product_id, { count: 0, labels: new Set() });
    const product = observed.get(row.product_id);
    product.count++; product.labels.add(row.card);
    const variant = JSON.stringify([row.product_id, row.language, row.printing, row.finish, row.grade, row.condition]);
    for (const [map, key] of [[totals, variant], [daily, `${row.sold_date}:${variant}`]]) {
      if (!map.has(key)) map.set(key, { ...row, distinct_listing_dates: 0 });
      map.get(key).distinct_listing_dates++;
    }
  }
  const inventory = [...products].sort((a, b) => a.product_id - b.product_id).map(product => ({
    ...product, observation_status: observed.has(product.product_id) ? 'provider_label_observed' : 'not_observed',
    distinct_listing_dates: observed.get(product.product_id)?.count ?? 0,
    provider_search_labels: [...(observed.get(product.product_id)?.labels ?? [])].sort().join(' / '),
  }));
  const valueFields = [...identityFields, 'grade', 'condition', 'distinct_listing_dates'];
  writeFileSync(join(directory, 'product-observations.csv.gz'), gzipSync(csv(observations, [...saleFields, ...identityFields])));
  writeFileSync(join(directory, 'product-listings.csv'), csv(listings, [...saleFields, ...identityFields]));
  writeFileSync(join(directory, 'product-daily.csv'), csv([...daily.values()], ['sold_date', ...valueFields]));
  writeFileSync(join(directory, 'products.csv'), csv([...totals.values()], valueFields));
  writeFileSync(join(directory, 'product-coverage.csv.gz'), gzipSync(csv(inventory,
    [...catalogFields, 'observation_status', 'distinct_listing_dates', 'provider_search_labels'])));
  coverage.product_coverage = {
    catalog_products: products.length, catalog_source_build: products[0].source_build,
    catalog_status: catalogStatus, observed_card_grade_labels: labels.size,
    observed_catalog_products: observed.size, products_without_observations: products.length - observed.size,
    matched_listing_dates: listings.filter(row => row.product_id).length,
    unmatched_listing_dates: listings.filter(row => !row.product_id).length,
    marketplace_completeness: 'partial_provider_searches',
    identity_basis: 'Provider card/grade labels matched to catalog set, collector number and card name; not independently verified listing identities.',
    missing_products: 'No observations means unknown sales, not zero sales or a completed product check.',
  };
  coverage.downloads = ['observations.csv', 'listings.csv', 'daily.csv', 'samples.json', ...productFiles];
  writeFileSync(join(directory, 'coverage.json'), `${JSON.stringify(coverage, null, 2)}\n`);
  return coverage.product_coverage;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = resolve('reports/ebay-sample');
  try {
    let products, status = 'downloaded';
    try {
      const response = await fetch('https://github.com/hanshanley/pokemon-tcg/releases/download/daily-volume/pokemon-product-catalog.csv.gz',
        { signal: AbortSignal.timeout(60000) });
      if (!response.ok) throw new Error(`Catalog download returned HTTP ${response.status}.`);
      products = readProductCatalog(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      const cache = join(directory, 'product-coverage.csv.gz');
      if (!existsSync(cache)) throw error;
      products = readProductCatalog(readFileSync(cache)); status = 'cached';
      console.warn(`Using the retained catalog snapshot: ${error.message}`);
    }
    console.log(JSON.stringify(writeProductReports(directory, products, status), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
