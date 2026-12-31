# Pokemon Card Sales

Daily Pokemon TCG sales activity from TCGplayer and separate eBay archives,
covering English and Japanese singles and sealed products.

## Observed sales volume

![Daily Pokemon sales value: range midpoints and low-high bounds on verified catalog sweep dates](reports/latest/sales-value.png)

The line shows the midpoint of observed item-value bounds, not exact revenue.
Only closed dates with verified catalog sweeps and complete price coverage are
plotted. Download the [chart data](reports/latest/sales-value.csv) or
[daily units, transactions and dollar bounds](reports/latest/daily-trading.csv).

## Daily Pokemon leaderboard

<!-- BEGIN POKEMON LEADERBOARD -->

**2026-12-28** (TCGplayer source date; verified catalog sweep) · ranked by reported units sold.

| Rank | Pokemon | Units sold | Reported transactions |
| ---: | --- | ---: | ---: |
| 1 | Pikachu | 8,378 | 4,590 |
| 2 | Meowth | 1,820 | 858 |
| 3 | Charmander | 1,579 | 505 |
| 4 | Sylveon | 1,497 | 445 |
| 5 | Eevee | 1,251 | 917 |
| 6 | Gengar | 1,079 | 563 |
| 7 | Mewtwo | 1,069 | 730 |
| 8 | Moltres | 1,067 | 559 |
| 9 | Articuno | 1,050 | 464 |
| 10 | Greninja | 1,027 | 510 |

<!-- END POKEMON LEADERBOARD -->

Uses the latest verified source date. Multi-Pokemon cards count toward each
tagged Pokemon, so rows are not additive.
[Download all Pokemon and dates](reports/latest/pokemon-daily.csv).

## Explore the data

| Dataset | Reports | Complete downloads |
| --- | --- | --- |
| TCGplayer daily sales | [Units, transactions and dollar bounds](reports/latest/daily-trading.csv) | [All retained SKU-day records and catalog](https://github.com/hanshanley/pokemon-tcg/releases/tag/daily-volume) |
| Per product, daily | [Product totals](reports/latest/product-volume.csv) | [Daily product records (CSV.gz)](https://github.com/hanshanley/pokemon-tcg/releases/download/daily-volume/product-daily-trading.csv.gz) |
| Per Pokemon, daily | [Units, transactions and dollar bounds](reports/latest/pokemon-sales-value.csv) | [Daily-volume release](https://github.com/hanshanley/pokemon-tcg/releases/tag/daily-volume) |
| Per set, daily | [Units, transactions and dollar bounds](reports/latest/set-daily-trading.csv) | [Daily-volume release](https://github.com/hanshanley/pokemon-tcg/releases/tag/daily-volume) |
| Individual sales | [Captured sales](reports/individual-sales/transactions.csv) | [Complete CSV and public SQLite archive](https://github.com/hanshanley/pokemon-tcg/releases/tag/individual-sales) |
| Catalog-driven eBay archive | [Coverage](reports/ebay-sales/coverage.json), [daily listing counts](reports/ebay-sales/daily.csv) | [All observations (CSV.gz)](reports/ebay-sales/observations.csv.gz), [linked listings (CSV.gz)](reports/ebay-sales/listings.csv.gz) |
| eBay sample | [Coverage](reports/ebay-sample/coverage.json), [daily listing counts](reports/ebay-sample/daily.csv) | [All observations](reports/ebay-sample/observations.csv), [product observations (CSV.gz)](reports/ebay-sample/product-observations.csv.gz) |

Downloads include all retained records, not just rankings or metadata, including
history older than the chart. **Coverage is partial, not marketplace-wide.**
Missing history is unknown, not zero; eBay listing counts are not units sold.
The sources overlap and must not be added together.

Sources and limitations: [TCGplayer/TCGCSV and SilphCo Analytics](docs/sources.md),
[Jsonify](https://www.jsonify.com/datasets/ebay-us-pok-mon-sold-listings-9c1de2dcf5cc)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), sample only).
See the [methodology](docs/methodology.md) for definitions and calculations.

## Automatic updates

GitHub Actions refreshes [TCGplayer history](.github/workflows/daily-volume.yml),
[individual sales](.github/workflows/individual-sales.yml) and the
[eBay archives](.github/workflows/ebay-sales.yml), publishing reports and complete
downloads. Check the [workflow runs](https://github.com/hanshanley/pokemon-tcg/actions)
and [TCGplayer coverage](reports/latest/coverage.json) for current status.

## Setup

Requires Node.js 22.13 or newer.

```sh
npm ci
npm run catalog
npm start
```

Open `http://127.0.0.1:3000`. The dashboard uses your local database, not the
published releases automatically. Search by Pokemon, card, set, collector number
or product ID to filter the reports and downloads.

For collection, restoring published data and imports, see
[operations](docs/methodology.md#daily-github-updates).
Development checks: `npm run check` and `npm test`.
