# Sales sources and access

[Overview](../README.md) · [Methodology](methodology.md)

General assessment updated **November 3, 2026**; the
[PriceCharting assessment](#pricecharting-targeted-assessment) was rechecked on
**November 18, 2026**, and the [daily feed alternatives](#daily-feed-alternatives)
on **November 20, 2026**. A price history or market-cap series is
not sales volume. Counts need an explicit unit (cards, sale records or lots);
dollars need actual paid prices, quantities, currency and fee treatment.
Different marketplaces and overlapping providers must remain separate.

## Connected sources

**SilphCo Analytics public eBay tape** was live-verified on **December 14, 2026**
and connected through [`npm run ebay:sales`](../src/ebay-sales.js). Unlike the
Jsonify panel, queries come from our full current English/Japanese product
catalog, with sets and numbered/nonnumbered products interleaved. This expands
actual acquisition; it does not establish full-catalog or marketplace coverage.
The [coverage report](../reports/ebay-sales/coverage.json) distinguishes acquired
provider cards, canonical listing-title matches, unlinked records, unmapped query
IDs and pagination backlog. All retained observations, including corrections
and records without listing URLs, are downloadable, not just coverage metadata.

The intentionally keyless REST endpoint is `/api/v3/sales?ids=<comma-separated-tcgplayer-ids>&marketplace=ebay&limit=50`.
It returns `sales.v2`, listing titles/links where available, provider sale/card
IDs, source timestamps, nullable reported USD prices and grading/printing fields.
Some eBay-labelled rows have `pricecharting:` IDs; those identities are retained
without pretending they identify independent eBay transactions. Source IDs may
combine editions/variants. A query target is not a verified product match.
No quantities, paid-price verification or source timezone are supplied.

A single `#collector` label can match a numbered product without its denominator
only when the card name, set and language identify one catalog product. Grading
hash labels, competing numbers, and packaging terms outside the card/set names
do not establish that identity; box contents remain unmatched.

The [current API contract](https://silphcoanalytics.xyz/docs/reference/api-contracts.md)
and live quota headers report 2,000 monthly public units, despite older wording
on the [terms page](https://silphcoanalytics.xyz/terms). Reads generally charge per
resolved card, not per HTTP request. A live mixed request containing two valid
and two unmapped IDs cost two units, versus four one-ID requests. Individual
unmapped-ID validation responses were nevertheless billed one unit, contradicting
the contract's free-validation wording. The collector therefore batches up to
50 catalog IDs, reserves one unit per requested ID before each call, and only
releases reservation according to an explicit `X-Quota-Cost` response header.
Missing cost headers retain the full reservation. It obeys source quota headers
and 429s, sends an identifying User-Agent, and persists a conservative 1,800-unit
monthly project ceiling across runners. Legacy charged requests remain reserved
when upgrading; legacy source cursors retain their original one-ID scopes.
It never uses runner/IP rotation to replenish the allowance. Default collection
is 50 units and at most 50 requests per day. A discovery mode reads new batches
without discarding outstanding pagination. Attribution is preserved; no CC BY
license is asserted.

Scheduled passes lower that ceiling to spread the remaining allowance over the
remaining UTC days, reserving sales capacity before metadata and retaining room
for existing backfill scopes without exhausting every future day's allowance.
The native workflow's freshness fallback also checks catalog-driven eBay sales.
After 24 hours without a successful sales read it can dispatch a paced recovery,
unless that workflow is active or was attempted within the last 24 hours.
`last_successful_sales_read_at` advances only after a validated sales page is
retained, never on a failed request or report regeneration. It measures source
access, not new sales, product resolution or marketplace completeness.
The [source probe receipts](../reports/ebay-sales/source-probes.jsonl.gz) retain
the additional December 15 validation responses: documented set and monthly
MCP tape calls also failed, and the ungrouped monthly REST tape returned HTTP 500.
Even MCP tool discovery was billed one unit, despite being metadata-only.
No failed probe is counted as a sale or a resolved product.
December 18 rechecks billed one unit for both REST bulk resolution and MCP
`resolve_cards`, despite the latter's free-resolution claim. Global REST sale
reads without IDs or a set were rejected. The public spec advertises monthly
Parquet and single-card CSV sale exports, but both require an API key; no
authenticated bulk export has been verified.
The zero-cost provider freshness response is retained too. Its eBay date spans
Pokémon and One Piece together, not a certified Pokémon-only sales cutoff.

Live date-filtered and whole-set requests returned HTTP 500, so they are not
used as a shortcut to bulk coverage. The collector reads the provider's default
public tape and preserves opaque cursors. Hidden outliers/exclusions, a changing
tape and unknown default retention prevent unlimited-history/completeness claims.
Sealed and Japanese numeric IDs tested so far were often unmapped; explicit
`unmapped_tcgplayer_id` responses are recorded and rechecked after 30 days, not
treated as zero sales or proof that the products are unsupported. Mixed successful
batches were observed silently omitting unmapped IDs, without `data.invalid`;
batch completion therefore means only that requested scope was read, not that
every product was resolved or its complete sales obtained. Alternate Japanese
provider IDs also returned HTTP 500, and public catalog lookups returned 502;
no alternate-ID matches were invented. Subsequent lexical search verified the
Japanese sales ID `SV4K-1`, distinct from the rejected catalog-image ID
`sv4k_ja-1`; that canonical ID returned actual eBay sales for Ancient Roar Pansage.
The collector now discovers Japanese query identities by native set name through
`GET /search?q=<set-name>&game=pokemon&language=ja&limit=50`, following offset
pagination for both `search.v1` and `traded-search.v1`. Live pages switched
contracts during one set search. Although the latter advertises opaque cursors,
the public wrapper ignored them and returned offset zero. The collector therefore
checks the echoed offset on every page and rejects repeated result pages instead
of following those cursors. Rejected response bodies are retained for diagnosis;
they do not advance the checkpoint or establish aliases.
Set-filtered and empty-query alternatives failed
live checks; the set-name query returned the full first page successfully.
Aliases are published only after that set's search pages finish, and require
matching language, set name and a unique native collector number. Coded sets
accept the matching provider code with or without its explicit `ja-` prefix.
Uncoded sets require a unique native set label and exactly one provider set ID
across the completed search; duplicate labels or provider sets remain ambiguous.
Ambiguous native numbers or multiple provider identities are not guessed.
All returned search rows are archived separately, including unmatched metadata.
Five identity pages per normal run share the existing request/unit limits.
Set traversal alternates newer/older native group IDs rather than exhausting
untraded new releases first. Provider price/activity fields only prioritize
acquisition; they do not prove an eBay sale. Balanced daily runs rotate
discovery/backfill/refresh priority, reserving an eligible history scope's full
unit and request allowance before metadata on backfill-priority days.
Unaffordable saved scopes remain queued but cannot push affordable backfill
behind new product reads.
Active history cursors no longer exclude their products from head refresh.
Refresh reads have separate cursors and preserve the original history scopes.
For mixed-card results, refresh continues until every card returning new facts
reaches a page containing only retained facts, or the provider exhausts the scope;
one already-known card cannot prematurely stop another card's catchup. Deferred
refresh scopes are not cloned during cooldown. `last_head_query_at` and
`products_head_queried_today` expose request coverage, not certified sale freshness.
Refresh-focused CLI runs also read already-observed provider IDs independently
of catalog aliases, alternating newer retained sale dates with never-refreshed
and older heads so recent activity is not starved by the historical backlog.
Already head-queried identities are not queried again that UTC day. An older
refresh cursor does not block the next day's head; deferred failures still do.
Their separate scopes preserve historical cursors and native
product progress, share the same quota, and never establish canonical matches.
`observed_source_heads_queried_today` counts those source-identity head checks,
including identities returned by a catalog first-page read, not complete products.
Unread failed scopes remain discovery retries rather than being cloned into head
refresh. New CLI scopes contain at most ten IDs (fewer under small budgets) so one
unbilled 5xx reservation does not consume an entire normal pass before isolation
can run. Existing opaque cursor scopes are never resized to obtain this headroom.
Recovered aliases receive acquisition priority even if an older numeric scope
is still paginating; the older cursor and exact input list remain unchanged.
Completed retained search pages are replayed without HTTP requests when joining
rules or the native catalog change. Rejected response scopes are not replayed;
incomplete scans never establish new aliases. New catalog ambiguity revokes stale
aliases while preserving source evidence, charged quota and existing sale cursors.
This is identity recovery for numbered Japanese products, not a substitute sales
dataset, verified listing classification, or sealed-product coverage.
First-page 5xx scopes can be bisected within the same request/unit ceilings;
unchanged scopes are not retried. Single-ID and already-cursored failures are
deferred six hours, and three consecutive 5xx responses stop the pass. Denials
and invalid records still stop immediately. All prior rows/cursors remain saved.
An empty successful
page remains unknown coverage. The source archive, listing counts and Jsonify
sample remain separate and must not be added to overlapping TCGplayer totals.

**TCGplayer native daily history** supplies quantities, transaction counts and
low/high actual sale prices per SKU/day. The job requests monthly one-day
buckets through ordinary storefront access. The catalog-wide queue remains
partial when collection fails; unpriced units cannot establish exact dollars.

**TCGplayer public individual sales** supplies real transaction rows for the
four retained products. The public window is five rows, not a complete feed.
The automatic archive preserves older observations but cannot recover unseen
intervening transactions.

**TCGCSV and PokeAPI** provide product/species metadata, not transaction volume.

## Alternative transaction feeds

| Source | Relevant data | Access and limitations |
| --- | --- | --- |
| [CompSniper](https://compsniper.com/docs/tcgplayer) | TCGplayer product IDs, transaction prices, quantities, shipping and timestamps. | Key required; at most 250 recent rows per product. Date filters apply after that cap. No authenticated response verified; retention/public-export rights must be established. |
| [The Card API](https://www.thecardapi.com/docs) | Cross-market individual records; cursor pagination and `indexed_after` for bulk incremental sync. Public TCGplayer search was verified on November 1. | Public results omit quantities and price-confirmation/currency fields. [Terms](https://www.thecardapi.com/terms) prohibit free-tier persistence and standalone raw redistribution without an agreement. No playground archive was created. |
| [TCG API](https://tcgapi.dev/use-cases/ebay-sold-prices/) | eBay sold listings with dates, prices, grade/condition and original listing links through `include=ebay_sales`. Bulk prices cover up to 500 cards per request. | API key required for transactions. Bulk summaries are rolling 30-day medians/counts, not daily dollars; do not multiply a median by the count. Quantities and exact timestamps need live validation. |
| [Hobby Card Index](https://hobbycardindex.com/developers) | Recent sold sales across eBay and other platforms; date, price, grade and listing links. | Paid authenticated API. Its bulk files are price files, not a demonstrated bulk transaction feed. Commercial display/public archives require appropriate rights; no key connected. |
| [PokeTrace](https://poketrace.com/docs/listings) | eBay sold comps with title, date, price, grade and listing context; documented English, French and German print sales. | Listing access is plan-dependent. Its [standard terms](https://poketrace.com/terms) do not authorize public bulk redistribution; no raw feed connected. |
| [TCGAPIs](https://tcgapis.com/tcgplayer-api) | Recent individual TCGplayer sales. | Key and credits or a monthly plan; up to 100 recent records. `/full` is a three-day SKU-bucket archive, not individual transactions or exact daily totals. |
| [SoldComps](https://sold-comps.com/docs) | TCGplayer individual sales by product and public filters. | Its own docs explicitly cap the endpoint at five recent rows on every plan. This does not solve the public-window problem. |
| [PriceCharting](https://www.pricecharting.com/game/pokemon-base-set/charizard-4) | Dated sold-listing comparisons by marketplace/grade, current valuations and yearly volume. | Displayed rows lack explicit quantities and intraday timestamps. The Prices API/CSV do not supply historical sales. See the [targeted assessment](#pricecharting-targeted-assessment) for mapping, coverage and publication limits. |

The documented no-key [TCG API coverage endpoint](https://api.tcgapi.dev/v1/ebay/coverage)
was live-verified on November 3: it reported eBay coverage for 25,005 English
and 23,734 Japanese Pokemon cards, with newest reads dated November 3. Those
are **covered-card counts, not sales counts**. Only coverage metadata was
retrieved; authenticated transaction access is not connected.

### Public auction dataset

[Chase Society's Fanatics payment tracker](https://chasesociety.com/data/fanatics-record-watch)
publishes a downloadable CSV of Pokemon auction lots of $40,000 and up, with
payment/erasure flags and observation history. The page identifies 1,385 lots
as of November 2, 2026; prices include a 20% buyer's premium.

This is a genuine alternative dataset, but it is a high-value auction subset,
not TCGplayer or all Pokemon sales. An auction close is not necessarily a
settled transaction: the page documents unpaid, erased and cancelled lots,
including conflicting payment/page states. Lot counts must not be relabeled
as quantities of individual cards.

The direct public Fanatics item endpoint returned HTTP 403 during this check;
the CSV download returned HTTP 429. Requests stopped, without retries or
bypasses. No auction rows were imported or mirrored. The download and source
page remain useful leads, not a connected live feed.

## PriceCharting targeted assessment

Reviewed **November 18, 2026**, using the
[requested Charizard page](https://www.pricecharting.com/game/pokemon-base-set/charizard-4)
and official documentation/changelogs. No PriceCharting collector, subscription
or public data mirror has been enabled.

### How their prices are produced

Their [methodology](https://www.pricecharting.com/page/methodology) describes
combining completed sales into valuations using recency, averages, medians and
outlier handling. They classify listings by their descriptions, remove unsuitable
records automatically, and accept user flags for manual review. This describes
filtered comparable sales; it does not establish coverage of every transaction.

They [added TCGplayer sales on December 8, 2025](https://blog.pricecharting.com/2025/12/tcgplayer-sales-data-has-been-added.html).
The eBay/TCGplayer display filter does not change the blended valuation.
Their [November 19, 2025 update](https://blog.pricecharting.com/2025/11/best-offer-prices-shown.html)
says accepted offers and crossed-out asking prices are displayed separately;
an adapter must distinguish them rather than extract an arbitrary dollar value.
The reviewed page also contains Fanatics-labelled records.
The exact upstream acquisition interfaces are not established by these sources.

### What the example actually establishes

The page maps **PriceCharting 630417** to **TCGplayer 42382**, giving a verified
starting join to our catalog. Its initial view labels 60 ungraded sold listings
and 30 in each of several graded tabs. Rows expose a sale date, title, source
and price, with eBay listing links where present. These counts describe the
displayed snapshot, not demonstrated complete historical pagination.
TCGplayer rows link to a product, not an individual order.

The displayed table does not supply explicit unit quantities or intraday sale
times. Raw and graded records must stay distinct; a broad displayed grade
bucket must not be treated as an exact grading-company/grade identity.
The page identifies its price chart as month-end valuations. Neither that
chart nor labels such as sales per week establish actual daily units or dollars.

### Supported downloads versus daily sales

The [Prices API documentation](https://www.pricecharting.com/api-documentation)
limits the price API/CSV to current valuations, not historical prices or sales.
`sales-volume` means yearly units, not daily transactions.
`tcg-id` can support additional catalog joins. The downloadable guide refreshes
daily; a daily file refresh does not turn its yearly counter into daily volume.
Counter differences and valuation multiplied by volume are not realized sales.

An [older retailer announcement](https://blog.pricecharting.com/2021/10/pricecharting-has-premium-features-for.html)
describes historical volume charts combining conditions. Their current daily
granularity, export availability and completeness were not verified.
The Marketplace API's own offers are also distinct from an external
eBay/TCGplayer sales-history feed.

The API documentation permits caching while subscribed but specifies internal
use, subscription-end deletion and written commercial permission for sharing.
Their [current terms](https://www.pricecharting.com/page/terms-of-service)
separately allow attributed price references, but require express permission
for third-party-accessible software. An attributed citation is not evidence
that our full CSV/SQLite redistribution is authorized.

### Integration path

Request a dated sales export/feed and explicit retention/publication terms,
including grade coverage, source identifiers, quantities, accepted-offer
semantics, corrections and pagination limits. Confirm whether the historical
volume feature can supply genuine daily counts rather than assuming it can.
Do not purchase the standard price subscription as a substitute for that feed.

If access is established, start with the verified Charizard mapping and store
comparables separately: provider, underlying marketplace, listing identity,
source sale date, capture time, grade, currency, reported amount and nullable
quantity. Deduplicate carefully: a listing ID is not necessarily a transaction
ID. Unknown quantities stay unknown, and listing counts stay separate from
units sold. Map validated products to existing set/Pokemon dimensions, then
expand only after testing backfill, corrections and full-source coverage.

The useful incremental target is eBay/graded-card coverage. PriceCharting's
TCGplayer observations must not be added to our overlapping native aggregates;
keep every marketplace/provider series separate until overlap can be resolved.
An authorized partial comp archive could still be useful, but would need its
own coverage flags rather than an all-sales claim.

## Daily feed alternatives

Native collection can be interrupted by source denials, but is not permanently
disabled by them. On November 20, a fresh GitHub-hosted runner verified the
unchanged daily-history transport with HTTP 200 and 270 daily SKU buckets for
product `85874`, while requests from the local environment returned HTTP 403.
An unset workflow variable must not turn a runner-specific failure into a
permanent collection lockout. TCGplayer's
[developer portal](https://docs.tcgplayer.com/docs/getting-started) says it is
not granting new API access, and its
[site terms](https://help.tcgplayer.com/hc/en-us/articles/205004918-Terms-of-Service)
require express permission for scraping. For a separate eBay series,
the [official sold-history API](https://developer.ebay.com/develop/get-started/get-started-on-a-buying-application)
is limited release, and the [API license](https://developer.ebay.com/develop/api-license-agreement)
requires written permission for uses that enable derivation of category
average selling prices or gross merchandise sold. Neither is an open
catalog-wide feed for this archive.

- **Closest documented match: [TCG API](https://tcgapi.dev/api/cards/).**
  Its history has per-day, per-printing sale volume and average sale price;
  [refreshes](https://tcgapi.dev/api/prices/#update-frequency) are daily for
  both Pokemon categories, with sales sometimes arriving one to three days
  later. Its [public Charizard ex example](https://tcgapi.dev/) (TCGplayer product `509980`) reports
  Holofoil `sales_volume=6` on October 20. The hash-verified public checkpoint
  independently has six units **and** six transactions that date, so this
  comparison verifies neither the field's count definition nor coverage.
  Published history coverage is for cards priced at $1 or more; explicit
  SKU-level units, transaction counts and actual price bounds were not
  established. Standard plans [prohibit bulk redistribution](https://tcgapi.dev/legal/licensing/).
  The provider states it is not partnered with TCGplayer. Ask its enterprise
  contact about an authorized custom daily export with public download rights
  before buying a plan or wiring a feed.
- **Transaction feed lead: [The Card API](https://www.thecardapi.com/docs).**
  Its [status table](https://www.thecardapi.com/status) showed 53.1K
  TCGplayer records on November 16, across categories, not a Pokemon count.
  The documented response does not specify quantity. Cursor pagination and
  indexed timestamps help sync its recorded sales but do not prove marketplace
  completeness. Free access prohibits persistence; public raw downloads
  require a [written agreement](https://www.thecardapi.com/terms).
- **Licensable daily sample: [PokeInvest](https://www.pokeinvest.io/data-licensing).**
  It offers sample files, bulk daily delivery and custom redistribution
  terms for recorded comps from TCGplayer and other marketplaces. The
  [standard sales endpoint](https://www.pokeinvest.io/data-api) is capped at
  500 recent observations per card, and the source excludes some listings.
  This may support a new, separately labeled series; it is not evidence of
  full TCGplayer coverage.
- **Documented bulk endpoint: [Pokémon Price Tracker](https://www.pokemonpricetracker.com/api-reference).**
  Its daily graded-sales CSV is a snapshot of grade summaries: lifetime
  counts and seven-day averages, not dated sale rows. The card API can
  return dated eBay and Fanatics graded listings, but its standard
  [license](https://www.pokemonpricetracker.com/licensing) prohibits public
  bulk exports. Its TCGplayer series contains valuations, not sales.

**Open-data check:** UltraBall provides [CC BY 4.0 research exports](https://ultraball.com/research/media).
The downloaded record-sales CSV had 251 dated high-value records; its daily-
refreshed most-traded CSV had 100 cards with rolling 30- and 90-day counts, not
new sale totals per day. UltraBall offers custom cuts of its English-language
eBay data, worth pursuing as a separate series. Do not schedule downloads
without confirming the automation exception under its [site terms](https://ultraball.com/terms).
[CardTrack's attributed species study](https://cardtrack.com/data/sales-by-pokemon)
is a monthly multi-marketplace report, not a daily sale feed.
[Jsonify's CC BY sample](https://www.jsonify.com/datasets/ebay-us-pok-mon-sold-listings-9c1de2dcf5cc)
is refreshed daily and initially described 20 English eBay card/grade searches.
The [separate eBay archive](../reports/ebay-sample/coverage.json) collects the
public GitHub sample, falling back to the structured public sample on the
live Jsonify page when the GitHub mirror is delayed or the sample attachment is
removed. A missing attachment is skipped only after its commit confirms that
the exact sample file was deleted; retained observations are preserved.
It does not collect from the eBay site or the full commercial dataset.
Live-page observations identify
the provider revision and a SHA-256 hash of the retained factual rows.
Repeated listing/date pairs are counted once. Best Offers may show asking
prices, so no daily revenue is reported.
Revision 34 omitted source capture timestamps and row keys. Untimestamped rows
retain a separate retrieval time and leave `captured_at` null; source freshness
is explicitly unknown. Unkeyed pagination still verifies the revision, complete
row count and distinct cursors. Repeated facts are preserved; without source row
keys they do not prove a pagination loop or distinct transactions. The coverage
manifest states whether row keys were provided. Retrieval times are excluded
from publication hashes and factual deduplication.
The provider's explicit `data-output-publication` time is retained separately
as `last_publication_at`. Health checks can validate that publication's 30-hour
recency while warning that row capture freshness remains unknown. Retrieval
times and regenerated reports never satisfy that check.

**Sample needed from a provider, not the project owner:** Request the latest
closed source day. An overlapping day from November 11–17, 2026 would support
a comparison with the saved benchmark, but backfill is not required.
Ask for English and Japanese singles and sealed products, stable product and
SKU IDs (or transaction IDs), separate units and transactions, sale value or
observed sale-price bounds, currency, timezone, explicit empties versus missing
coverage, a daily coverage manifest, and correction/backfill behavior.
Use Grass Energy (`85874`, EX Ruby and Sapphire) on November 17 as a
comparison row: the hash-verified product-day export reports 20 units,
two transactions, and $6.30 in item sales. This distinguishes units from
transactions and checks coverage of cheap items. Confirm permission to retain
and offer complete public CSV/SQLite downloads, including what happens if
the agreement ends. A different marketplace or a restricted panel must
stay a separate series.

## Aggregate-only alternatives

[TCGCharts](https://tcgcharts.com/developers) documents daily prices/counts and
30-day dollar volume, but explicitly excludes individual sales from its API.
It requires licensed access; it cannot replace the requested transaction archive.

[PkmnPrices](https://www.pkmnprices.com/docs/price-history) documents daily eBay
comp counts, priced-comp counts and medians. These exclude TCGplayer/Cardmarket;
accepted Best Offers are excluded from priced counts because the paid amount is
not disclosed. A median is not a realized daily dollar total.

[CardIndex's weekly market report](https://www.cardindex.co/blog/weekly-market-report)
publishes daily count/dollar aggregates, but not a verified complete individual
bulk feed. Its [terms](https://www.cardindex.co/terms) require written consent
for automated collection. Its figures must not be merged into TCGplayer totals.

## Connection requirements

No subscription was purchased and no paid alternative is enabled. Before
connecting one, validate an authenticated live response, product identifiers,
price/quantity semantics, date precision, delayed updates, history limits,
stable-ID or multiplicity deduplication, and the request budget. Confirm
persistence and public CSV/SQLite redistribution rights separately from
permission to display derived charts.

Missing quantities, unknown accepted offers, unconfirmed payments and truncated
windows must stay explicit; they cannot be silently converted into exact revenue.
