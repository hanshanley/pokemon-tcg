<div align="center">
  <h1>Pokemon Card Sales</h1>
  <p>
    <a href="#observed-sales-volume">Overview</a> ·
    <a href="#daily-pokemon-leaderboard">Leaderboard</a> ·
    <a href="#explore-the-data">Data</a> ·
    <a href="docs/methodology.md">Methodology</a> ·
    <a href="#setup">Setup</a>
  </p>
</div>

---

## Observed sales volume

Daily Pokemon card sales on TCGplayer: quantities sold, transaction counts,
item-dollar volume and Pokemon popularity, including singles and sealed products.
The catalog covers English and Japanese products; **sales coverage is still
partial, not a certified total for the whole marketplace**.

<p align="center">
  <img src="reports/latest/sales-value.png" width="1200" alt="Daily Pokemon sales value: range-midpoint line and shaded low-high bounds on verified catalog sweep dates">
</p>

The line joins daily range midpoints; shading shows item-value bounds from actual
low/high SKU sale prices, **not exact revenue or a confidence interval**. The
midpoint is a visual summary of the bounds, not a revenue estimate. Only closed dates with
verified catalog sweeps and complete price coverage are plotted. Missing and
partial days are left out, not treated as zero.

Download the [PNG](reports/latest/sales-value.png), [exact chart data](reports/latest/sales-value.csv),
or [caption, alt text and source hashes](reports/latest/sales-value.json).
The [quantity overview](reports/latest/volume.svg) includes a recent-day table.
The [complete daily trading CSV](reports/latest/daily-trading.csv) lists **units
bought/sold, transaction counts and item-dollar value** for every retained date.
A sale and its matching purchase are one trade, not two volumes; a sealed
product counts as one unit, not the number of cards inside.

### Historical archive

The chart's date range does not limit the archive. Every retained source date is
kept in SQLite, public checkpoints and the complete CSV downloads, including
older dates without verified sweep or price coverage. New rolling-window
collections update overlapping observations without dropping older ones;
historical backfills have no chart-date cutoff.

As audited on **November 19, 2026**, retained daily observations begin on
**October 2, 2026**; the main chart begins on **October 6**, when verified sweep
and complete price coverage first coincide. The connected collector reads the
source's rolling 30-day daily history; no unlimited historical feed is connected.
Earlier daily quantities
or dollars cannot be reconstructed from market-price charts or coarser buckets.
No earlier observations were found in the 86 published coverage snapshots audited.
The project keeps accumulating history rather than trimming the archive to 30 days.

Separately, the individual-sale archive retains actual timestamps, quantities
and unit prices for four products. Its captured dollar totals are exact for
those retained rows, but five-row public windows can miss intervening sales.
The two datasets are never added together.

## Daily Pokemon leaderboard

<!-- BEGIN POKEMON LEADERBOARD -->

**2026-12-14** (TCGplayer source date; verified catalog sweep) · ranked by reported units sold.

| Rank | Pokemon | Units sold | Reported transactions |
| ---: | --- | ---: | ---: |
| 1 | Pikachu | 14,234 | 6,314 |
| 2 | Eevee | 1,281 | 823 |
| 3 | Gengar | 1,222 | 634 |
| 4 | Mewtwo | 1,137 | 782 |
| 5 | Meowth | 1,034 | 669 |
| 6 | Charizard | 1,018 | 717 |
| 7 | Mew | 865 | 585 |
| 8 | Mimikyu | 814 | 408 |
| 9 | Exeggutor | 723 | 267 |
| 10 | Greninja | 714 | 464 |

<!-- END POKEMON LEADERBOARD -->

Updates with the daily sales reports, using the latest date backed by a verified
catalog sweep. Counts can still be revised and are not marketplace totals.
Tag-team cards count toward each tagged Pokemon, so rows are not additive.
[Download all Pokemon and dates](reports/latest/pokemon-daily.csv).

## Catalog-driven eBay sales archive

The [daily catalog-driven collector](.github/workflows/ebay-sales.yml) reads
[SilphCo Analytics's public API](https://silphcoanalytics.xyz/docs/api/getting-started),
without an API key or a fixed popular-card list. It queues the full current
English/Japanese catalog, including new products, sealed products, trainers and
energies, interleaving sets and product categories. **Queued is not collected:**
the provider does not support every catalog ID, and its public allowance cannot
cover the entire catalog daily. The [coverage report](reports/ebay-sales/coverage.json)
shows actual retained sales, query attempts, unmapped numeric IDs and pending pages.

Download [every retained observation](reports/ebay-sales/observations.csv.gz),
[distinct linked listing/date records](reports/ebay-sales/listings.csv.gz),
[daily linked-listing counts](reports/ebay-sales/daily.csv), and the
[complete catalog and query statuses](reports/ebay-sales/catalog-coverage.csv.gz).
The [append-only source archive](reports/ebay-sales/observations.jsonl.gz) also
preserves listing titles and source identities. Unlinked source records remain
in the observation downloads but never acquire invented listing IDs or listing
counts. Product matching requires a specific listing title, set and collector
number (or sealed-product identity); query IDs and Pokemon names alone are not
verified product matches. Ambiguous/conflicting matches remain unknown.

Japanese numeric-ID gaps also receive set-wide identity discovery, using up to
five search pages per run within the same request/unit ceilings. A query alias
is accepted only after the set search finishes and language, set name and a
unique native collector number agree. Coded sets also require the provider's
matching code (including its explicit `ja-` prefix); uncoded sets require a unique
native set label and exactly one provider set identity. The
[query identity crosswalk](reports/ebay-sales/query-identities.csv.gz) and
[every returned identity-search row](reports/ebay-sales/identity-observations.jsonl.gz)
are downloadable. These metadata matches recover acquisition IDs, not verified
listing identities or sales coverage. Recovered queries can run beside older
numeric-ID cursors without rewriting their scopes. Identity discovery errors are
reported separately and do not block working sale reads, except access denials
and rate limits. This currently addresses numbered Japanese products, not sealed
identity matching.
Completed saved metadata is replayed without API requests when matching rules or
the native catalog change. Newly ambiguous native numbers revoke earlier aliases;
replay never resets acquisition cursors, rewrites source evidence, or refunds
previously charged quota.
The crosswalk's `has_retained_source_rows` and coverage's
`query_aliases_with_retained_rows` distinguish metadata joins from identities
that actually appear in the retained sale tape. Price/activity hints and a
successful metadata lookup do not guarantee that the sales endpoint accepts an ID.
Set discovery alternates newer and older catalog groups, and aliases with
provider-reported price or activity hints are queried first; those hints are not
asserted as eBay sale counts. Daily balanced runs rotate discovery, backfill and
refresh priority. Backfill reserves room for existing cursor scopes before
identity searches, so metadata cannot permanently strand a 50-ID history batch.
Head refreshes also run while those historical cursors remain active. Their
separate checkpoints retain newly returned rows and continue until each returning
card reaches a fully retained page or the provider ends the scope; the original
history cursor is never replaced. The inventory includes `last_head_query_at`,
which records a request rather than certifying current or complete source data.
Manual workflow runs can select `focus=refresh` to test current reads directly.
Refresh-focused CLI runs additionally query already-observed provider IDs even
without a catalog alias. These separate, quota-bounded scopes do not overwrite
native query progress or establish product matches; source-head request counts
are exposed as `observed_source_heads_queried_today`.
New CLI scopes use at most ten IDs and shrink for small unit budgets, leaving room
to isolate upstream errors instead of spending the whole pass on one failed
reservation. Existing larger cursor scopes retain their original inputs.

The job batches up to 50 catalog IDs per request, with up to 50 rows per resolved
card. It defaults to 50 API units and at most 50 requests daily, persisting exact
batch scopes, cursors and a conservative 1,800-unit project-wide monthly cap.
Scheduled runs divide remaining units across the remaining UTC days, reserving
sales capacity before metadata. Backfill can retain its original larger scope
only while leaving at least one unit per future day. Manual ceilings stay explicit.
Native workflow runs also recover catalog-driven eBay collection after 24 hours
without a successful sales read. Recovery respects active/recent runs and enables
the same remaining-month pacing; regenerated reports do not count as source reads.
Each batch's maximum charge is reserved before the request; only an explicit
`X-Quota-Cost` can release unused reservation. A missing cost header keeps the
full reservation. Existing single-card cursors and charged requests migrate
without resetting the allowance or deleting history. A `discover` dispatch mode
prioritizes unread products while preserving older backfill cursors. Set groups
are interleaved from both ends of native group-ID order, so newer groups are
not placed behind every historic set. The collector
honors provider limits, never switches identities to evade them, and retains
completed pages before advancing checkpoints. Explicit unmapped-ID replies
do not block other products and are rechecked after 30 days; they do not prove
that the products themselves are unsupported. Mixed batches can silently omit
IDs: a read batch never certifies that every requested product was resolved.
A first-page 5xx can be isolated into smaller scopes; the failed scope is not
retried unchanged. Failed single-card or already-paginating scopes keep their
cursors and wait six hours while unrelated products continue. Three consecutive
5xx responses stop the pass, and coverage exposes deferred failures. Denials,
invalid records and other errors still stop immediately. Reads use the verified
`source=ebay` public tape: date-filtered and set-wide reads failed live tests.
Exhausting that tape is not proof of complete history, current sales or all-country
coverage. Provider-hidden outliers/exclusions remain unavailable.

These are provider-reported comparable sales, not verified paid prices or unit
quantities. Preserve the source's date/time convention; timezone is not reported.
Corrections are retained, and linked listing/date pairs are deduplicated for
counts. Never add this overlapping archive to Jsonify or TCGplayer totals.
Data: [SilphCo Analytics](https://silphcoanalytics.xyz/terms); no CC BY license
is asserted for this separate source.

## Daily eBay sample

The [daily eBay listing counts](reports/ebay-sample/daily.csv) track Jsonify's
public Pokemon listings, not the entire market. The scheduled job preserves
[every retained observation](reports/ebay-sample/observations.csv) and
[all distinct listing/date pairs](reports/ebay-sample/listings.csv).
See the [capture date and coverage](reports/ebay-sample/coverage.json).
The provider searches a selected set of English card/grade combinations, not
the whole Pokemon TCG catalog. Observation and listing counts are not counts of
distinct card products. A Pokemon name such as Pikachu is never a product ID.
[Product-level observations](reports/ebay-sample/product-observations.csv.gz)
and [listing records](reports/ebay-sample/product-listings.csv) resolve unambiguous
provider labels to canonical product IDs, sets and collector numbers. Language,
printing, condition and grading fields stay separate; unreported finishes remain
unknown. These are provider-label matches,
not independently verified listing identities; ambiguous and conflicting labels
remain unmatched. [Product totals](reports/ebay-sample/products.csv) and
[daily product counts](reports/ebay-sample/product-daily.csv) count listing/date
pairs, not transactions or units. The [complete catalog coverage download](reports/ebay-sample/product-coverage.csv.gz)
includes every catalog product, including Japanese and sealed products with no
observations. `not_observed` means unknown sales, not zero sales or a completed
source check. Coverage reports the actual observed-product count and catalog gaps.
If the GitHub sample mirror is more than 30 hours behind, the importer also
checks the structured public data on Jsonify's live dataset page. Once a full
public browse publication has been archived, that check continues even if the
small GitHub sample mirror recovers. When the
provider permits public browsing, it follows every cursor in that publication,
serially and at least 500 ms apart, up to 2,000 requests. Temporary gateway
errors receive at most two retries with backoff, within that same request cap;
access denials and rate limits are not retried. Revision, row-count,
unique row-key and cursor checks reject incomplete or mixed downloads before
any reports change. All newly observed factual rows are retained; unchanged
rows already archived are not copied again for every full publication. Completed
publications are recorded in coverage and reused while their revision and first
page remain unchanged. This is the provider's coverage, not all eBay sales. These
observations use `jsonify-page:<revision>:<SHA-256>` provenance rather than a
GitHub commit SHA; all retained factual rows remain available in the downloads.
If the newest capture is more than 30 hours old, coverage is marked `stale`
and the workflow warns that the provider is delayed. Valid historical samples
are still retained; their original capture timestamps are never refreshed.
Invalid or future-dated captures still fail without changing the reports.
Listing counts are not card quantities or transactions; displayed prices
can include asking prices for undisclosed offers. This sample is never merged
with TCGplayer.

Data: [Jsonify](https://www.jsonify.com/datasets/ebay-us-pok-mon-sold-listings-9c1de2dcf5cc),
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). We omit images
and listing titles and count repeated listing/date pairs once.

## Explore the data

| Dataset | Reports | Complete downloads |
| --- | --- | --- |
| Daily sales volume | [Daily units, transactions and dollars together](reports/latest/daily-trading.csv), [price coverage and bounds](reports/latest/daily-sales-value.csv) | [All retained SKU-day buckets and the product catalog](https://github.com/hanshanley/pokemon-tcg/releases/tag/daily-volume) |
| Per product, daily | [Period totals](reports/latest/product-volume.csv); complete daily detail in the download | [Daily units, transactions and dollars per product (CSV.gz)](https://github.com/hanshanley/pokemon-tcg/releases/download/daily-volume/product-daily-trading.csv.gz) |
| Per Pokemon, daily | [Units, transactions and dollars](reports/latest/pokemon-sales-value.csv) | Included in the daily-volume release |
| Per set, daily | [Units, transactions and dollars](reports/latest/set-daily-trading.csv) | Included in the daily-volume release |
| Individual sales | [Every captured sale](reports/individual-sales/transactions.csv), [daily captured dollars](reports/individual-sales/daily-sales.csv) | [Complete CSV and public-only SQLite archive](https://github.com/hanshanley/pokemon-tcg/releases/tag/individual-sales) |
| Catalog-driven eBay observations | [Actual coverage and backlog](reports/ebay-sales/coverage.json), [daily linked-listing counts](reports/ebay-sales/daily.csv) | [All retained observations (CSV.gz)](reports/ebay-sales/observations.csv.gz), [linked listings (CSV.gz)](reports/ebay-sales/listings.csv.gz), [source archive](reports/ebay-sales/observations.jsonl.gz) |
| Collection coverage | [Catalog sweep and price coverage](reports/latest/coverage.json), [individual-sale checks and gaps](reports/individual-sales/coverage.json) | Coverage files accompany both releases |

Downloads contain all matching retained records, not just rankings or metadata.
Empty or failed histories are unknown, not zero sales. Pokemon rankings include
singles only; a multi-Pokemon card can contribute to more than one species.

Definitions, source date conventions, deduplication, dollar calculations and
coverage limitations are in the [methodology](docs/methodology.md).
The [source assessment](docs/sources.md) documents alternatives to TCGplayer
and what would be needed to connect them.

## Automatic updates

**Daily TCGplayer volume collection runs on GitHub-hosted runners.** Source
failures stop the affected pass and retain its queue for a later scheduled run;
they do not permanently disable collection. An authorized export covering a single closed day can be
[retrieved automatically or imported offline](docs/methodology.md#offline-daily-history-recovery).

The [daily volume workflow](.github/workflows/daily-volume.yml) runs at
**15 minutes past every second UTC hour**, in sequential batches of at most
**2,000 requests per pass**, on
GitHub-hosted runners. An incomplete sweep resumes its saved queue; a complete
sweep is skipped only if the source catalog build is unchanged.
When a backlog crosses midnight, intact native reads captured on the new UTC day
can satisfy that day's new queue without another request. Their original check
times remain unchanged; stale, incomplete and closed-export checks cannot be reused.
Verified progress can schedule another bounded run after a five-minute cooldown,
up to 12 continuations, without relying on punctual GitHub schedules. Errors,
no progress, or completion stop the chain; the request cap never increases.
Publication goes to `main`. [Individual sales](.github/workflows/individual-sales.yml) are scheduled
every three hours. No Mac or personal computer needs to be on.

Reports, full downloads and the embedded PNG update from the retained data
on every daily-volume publication.
Source errors remain visible in coverage and workflow results; a partial sweep
is never labeled complete. GitHub may delay scheduled runs.
A separate [daily check](.github/workflows/daily-data-check.yml) requires fresh
publication, recent source progress and verified chart coverage. Partial queues
remain explicitly partial; stalled collection and charts more than three source
days behind fail the check.

## Setup

Requires Node.js 22.13 or newer.

```sh
npm ci
npm run catalog
npm start
```

Open `http://127.0.0.1:3000` for the local dashboard. It uses the local database,
not the remote release automatically. Collection, checkpoint restoration,
authorized transaction imports and SQL examples are documented in
[operations](docs/methodology.md#daily-github-updates).

Look up an exact Pokemon using the autocomplete, or find a card by name, set,
card number or TCGplayer product ID and choose **View sales**. The selection
filters summaries, daily history, actual sale-price bounds and complete sales
downloads. Clear the lookup to return to the full dataset.
The Pokemon leaderboard supports any retained date range, a **Show this day**
shortcut, and ranking by units sold or transactions. Click a Pokemon to explore
its cards. Native history is daily, not intraday; unavailable history is not zero.

```sh
npm run figures    # Regenerate the overview from the published CSVs
npm run check
npm test
```
