<div align="center">
  <h1>@cyanheads/worldbank-mcp-server</h1>
  <p><b>Query 29,500+ World Bank indicator records, poverty, lending, procurement, documents and commodity prices via MCP. STDIO or Streamable HTTP.</b>
  <div>15 Tools • 2 Metadata Resources • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.7.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/worldbank-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/worldbank-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/worldbank-mcp-server/releases/latest/download/worldbank-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22worldbank-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fworldbank-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://worldbank.caseyjhand.com/mcp](https://worldbank.caseyjhand.com/mcp)

</div>

---

## Overview

Compare development indicators, historical country classifications, poverty estimates and monthly commodity prices. Follow World Bank projects from approval to disbursement, read reports, and find tenders and contract awards. No API key required. The `worldbank-guide` skill (`skill://worldbank-guide/SKILL.md`) covers dataset selection, identifiers, comparisons and lending totals.

### Tools

| Tool | Description |
|:---|:---|
| `worldbank_list_topics` | List all World Bank thematic topics with descriptions |
| `worldbank_list_sources` | List World Bank data sources (datasets) with pagination |
| `worldbank_list_countries` | List countries by current or fiscal-year classification, or discover a dataset’s own entity IDs |
| `worldbank_get_country` | Look up a country or aggregate, with optional classification history |
| `worldbank_search_indicators` | Search indicators by keyword, topic or source |
| `worldbank_get_indicator` | Fetch complete metadata for a single indicator: name, description, unit, aggregation method, periodicity, reference period, license, source, topics, and optional methodology/limitations |
| `worldbank_get_data` | Query 1–60 indicators from one source for one or more countries across a time range, the most recent N periods, or each country's latest N non-empty values, annually, quarterly, or monthly |
| `worldbank_get_poverty` | Poverty headcount, gap, and severity at any poverty line for economies and PIP's regional, income-group, lending-group, and fragility-group aggregates, plus the Gini coefficient and decile shares, from the Poverty and Inequality Platform |
| `worldbank_get_commodity_prices` | Read monthly Pink Sheet prices, units and series notes |
| `worldbank_search_projects` | Find lending operations by ID, text, geography, sector, theme, status, financing window, risk, parent or approval date. Inspect ratings, financiers, results and loan balances |
| `worldbank_get_project_documents` | List disclosed project documents (restructuring papers, ISRs, appraisals, procurement plans) for 1–100 project IDs, newest first |
| `worldbank_search_documents` | Search Documents & Reports across projects, country strategies and research papers |
| `worldbank_get_document_text` | Read or search the published plain text of a document by ID |
| `worldbank_search_procurement_notices` | Find tenders by deadline or browse a project’s procurement history |
| `worldbank_search_contract_awards` | Find suppliers and amounts for Investment Project Financing contracts since FY2020 |

### Resources

| Resource | Description |
|:---|:---|
| `worldbank://indicator/{indicatorId}` | Indicator metadata by ID — name, description, unit, aggregation method, periodicity, reference period, license, source, and topics |
| `worldbank://country/{countryCode}` | Country metadata by ISO2, ISO3, or aggregate code — region, income level, capital, coordinates |
| `skill://worldbank-guide/SKILL.md` | Research workflows, identifier sources and checks on coverage and comparability |

## Capability reference

### `worldbank_list_topics` <sub>tool</sub>

- No input required — returns the thematic topics with descriptions
- Topic IDs (e.g. `1` Agriculture, `3` Economy & Growth) feed `topic_id` on `worldbank_search_indicators`

---

### `worldbank_list_sources` <sub>tool</sub>

- Paginated list of datasets, up to 100 per page
- Each entry carries ID, name, short code, last-updated date, and data/metadata availability
- Source IDs (e.g. `2` for World Development Indicators) feed `source_id` on `worldbank_search_indicators`, `worldbank_list_countries`, and `worldbank_get_data`

---

### `worldbank_list_countries` <sub>tool</sub>

- Combine `region`, `income_level` and `lending_type` (`IDX`, `IBD`, `IDB`, `LNX`) by AND. Region and income accept codes, full names and semicolon lists (`Sub-Saharan Africa`, `AFE`, `EUU`, `LDC`, `low;LMC`), up to 300 rows per page
- Returns ISO codes, region, income level, lending type, capital, and coordinates; an invalid region or income code is a typed `invalid_filter` error
- `include_aggregates=true` adds regional, income-group and world aggregates to the current listing, flagged `isAggregate`
- `fiscal_year` selects historical income, lending and `fragile` status for workbook economies only. Geographic metadata and region filters stay current. Blank lending with a reported income category counts as `LNX` from FY2001 in this listing. An uncovered year fails as `invalid_fiscal_year`
- `filter` matches every word against each entry's id and name, NFKD-folded to ignore case, diacritics, subscripts/superscripts, punctuation, and word order, plus compact country names (`Vietnam`) and everyday aliases (`South Korea` → `KOR`, `UK` → `GBR`) (`source_id=50` with `Kenya` returns Kenya and its provinces); totals and pages count matches
- With `source_id`, returns that dataset's canonical entities as `id`, `name`, and `sourceId`, including subnational IDs; `filter` works there too. `fiscal_year`, global classification filters and `include_aggregates=true` fail as `unsupported_source_filter`; the default false does not discard source entities

---

### `worldbank_get_country` <sub>tool</sub>

- `country_code` (alias `country`) takes one economy name, ISO2 (`US`), ISO3 (`USA`) or aggregate code (`EAS`, `HIC`, `WLD`). Lists are invalid and `all` fails as `multiple_countries`
- Returns current metadata. `include_history` adds `classificationHistory` spans of identical income, lending and fragility status by fiscal year ending in June. Blanks remain null. Lending records from the 1990s are under review and the fragility definition narrows in FY2027. For an economy found only in the historical workbook, pass its ID (for example `TWN`) with `include_history` to read its spans. Current metadata fields are null.
- Typed `country_not_found` error with a recovery hint pointing to `worldbank_list_countries`

---

### `worldbank_search_indicators` <sub>tool</sub>

- At least one of `query`, `topic_id`, or `source_id`; every keyword term must match the indicator ID, name, or description, in any order, with NFKD and combining-mark folding on query and catalog text (`CO₂`/`CO2`, `PM₂.₅`/`PM2.5`, `km²`/`km2`, diacritics) and selected British/American spelling pairs (`labour`/`labor`, `enrolment`/`enrollment`) in matching and ranking, up to 3000 per page
- Ranked exact ID/name matches first, then names starting with the phrase, then looser matches, then description-only ones; World Development Indicators series lead each tier, a name starting with the phrase and continuing it with `, total` comes first within its source (`Population, total` for `population`; the last word may take a plural `s`), and a series leads its own breakdowns (`SP.DYN.LE00.IN` ahead of `SP.DYN.LE00.FE.IN`)
- Multiple catalog records can share an ID. Keyword results show each ID once, with the first 150 characters of its description; `worldbank_get_indicator` returns the whole. Indicator, source, and topic names are trimmed, so a name reads the same on every tool; a search with no matches reports one page

---

### `worldbank_get_indicator` <sub>tool</sub>

- `indicator_id` (alias `indicator`) takes one indicator ID per call, made of letters, digits, `.`, `_`, or `-` — `all`, a list, or any other character is rejected
- Returns description, `unit`, `aggregationMethod`, `periodicity`, `referencePeriod`, `license`, source dataset, source organization, and topics; HTML line breaks in the description are preserved, other markup is stripped. Enriches the catalog record via a per-call 5 s series metadata fetch (XML id `160` reads as unpublished without notice; failures degrade to catalog defaults with a notice)
- `include_methodology` (default `false`) adds plain-text `methodology`, `limitations`, and `otherNotes`
- Typed `indicator_not_found` error pointing to `worldbank_search_indicators`

---

### `worldbank_get_data` <sub>tool</sub>

- `indicator_id` accepts 1–60 unique indicator IDs from one common source (single ID, comma/semicolon/pipe string, or array; case-insensitively deduplicated); responses always return `indicators` (keeping `indicator` as the first) and add `data[].indicatorId` when querying more than one ID. Multi-indicator calls on `Version`-dimension sources (e.g. source `57`) require `dimension_value`
- `countries` as ISO2, ISO3, aggregate codes, `WLD`, `all` alone, or country names — compact official names (`Vietnam` → `VNM`) and everyday aliases (`South Korea` → `KOR`, `UK` → `GBR`) resolve with a notice, official comma-containing names (`Korea, Rep.`, `Congo, Dem. Rep.`) stay intact during comma splitting, and unresolved names fail as `country_not_found` with candidate matches
- At most one of `date_range` (a year, quarter, or month, or a range of one type), `mrv` (the latest N periods across the countries), or `mrnev` (each country's own latest N non-empty values); `frequency` (`annual`, `quarterly`, `monthly`) pairs with `mrv`, `mrnev`, alone, or a matching/coarser `date_range` (keeping only rows at `frequency`, expanding coarser spans with a notice, while a coarser `frequency` than `date_range` fails as `invalid_params`); up to 4,000 observations per page
- With `frequency` alone on the standard endpoint, up to 20,000 upstream rows are filtered before pagination. Above that, each page is filtered separately and totals count upstream rows. Continue past empty pages
- Rows carry both country codes, `isAggregate`, and `value: null` for a missing cell, with `nullCount` per page and `lastUpdated`, the source's data vintage. Suspect standard-endpoint reads for `date_range`, `mrv`, and `mrnev` are retried once. If a required read remains inconsistent, the call returns `upstream_inconsistent`.
- `country` and `country_codes` are aliases for `countries`, `indicator` for `indicator_id`, and `date` for `date_range`. Without `frequency`, a one-period window can overlap observations at another frequency via bounded alternate-form probing; if that check fails, the confirmed empty page carries a notice. Missing requested economies are named in caller spelling, deduplicated by economy across all modes (including multi-page no-date reads via cached source listings, and `mrnev` distinguishing all-null codes from codes with no rows or unresolved lookups).
- Indicators the standard endpoint doesn't serve (WDI Database Archives, PEFA, ICP, GDLD, International Debt Statistics: DSSI, Food Prices for Nutrition) come from their own dataset on single-ID calls, disclosed in `sourceScoped` with the release, classification, sector, or counterpart area applied (`dimension_value`, by id or label). Source-scoped reads omit `obsStatus` (forecasts are unmarked; omit `source_id` where the standard endpoint serves the source to see `"F"`), and only archive sources (`57`, `93`) carry the `"archived or superseded"` provenance note
- `source_id` selects a dataset explicitly, including Health Nutrition and Population Statistics (`16`) and Remittance Prices Worldwide, Receiving Countries (`77`). Discover its entity IDs with the same source on `worldbank_list_countries`. Source-only entities retain their opaque `countryCode` and an empty `countryIso3`; `sourceId` names the serving dataset when known. Globally valid codes absent from an explicit source are dropped and named in the notice (making zero data reads when all are uncovered), while unknown codes fail as `country_not_found`; unknown or unsupported sources fail as `source_not_found` / `source_not_queryable`

---

### `worldbank_get_poverty` <sub>tool</sub>

- `countries` (aliases `country`, `country_codes`) takes economy names, ISO3 or ISO2 codes, including those PIP publishes only as model estimates (`AFG`), plus PIP's aggregates: `WLD`, regions (`SSF`, `AFE`), income groups (`LMIC`/`LMC`), lending groups (`IDX`, `IDB`, `IBD`, `REST`), and fragility groups (`FCVY`, `FCVN`; WDI's `FCS` is rejected with `FCVY` guidance, without asserting the same membership); `year` as a year, `all`, or `MRV`; any `poverty_line` (PIP applies it rounded to two decimals; each row's `povertyLine` is the line applied), defaulting to the applied PPP vintage's international line when neither threshold input is set; up to 1,000 estimates per page
- For an economy, pass `population_share` instead of `poverty_line` to find the daily welfare threshold for a fraction of the population. For the poorest 40%, pass `0.4` and read the computed `povertyLine` and achieved `headcount` together.
- Headcount, gap, severity, and Watts index, plus the Gini coefficient, mean log deviation, polarization, and decile shares on survey rows; `estimationType` separates survey rows from gap-filled ones, whose inequality fields are null, and `isAggregate` flags aggregate rows
- `estimateType` preserves actual/projection/nowcast provenance independently of `estimationType`; `distributionType` preserves micro/group/imputed classification. Both remain null when upstream supplies none
- `fill_gaps` (default `true`) includes gap-filled years and fills a reporting level or welfare type a surveyed year lacks; `welfare_type` and `reporting_level` narrow economy results, `ppp_version` picks the PPP vintage, and explicitly requested codes returning no rows (outside model-estimate-only economies under `fill_gaps: false`, which carry their own notice) are named in caller spelling in the notice

---

### `worldbank_get_commodity_prices` <sub>tool</sub>

- Calling without arguments returns every series for the latest published month. Use inclusive `date_from` and `date_to` (`YYYY-MM`) for history, newest first, up to 4,000 cells per page
- `commodities` combines phrases by OR and words within a phrase by AND, ignoring case, punctuation and word order. An unmatched phrase fails as `unknown_commodity` with available names
- `updatedOn` dates the workbook. Rows include `month`, `commodity`, `unit` (or index base), nominal `price` or null, and any identified series `note`. Check `publicationNotes` for revisions that apply to groups of series. A row’s `note` can refer to a different month.

---

### `worldbank_search_projects` <sub>tool</sub>

- `project_ids` matches up to 100 exact IDs (`P` and six digits), combined by OR and intersected with other filters. The default page holds the distinct IDs. A notice names unmatched IDs only when the page covers every match
- `query` is diacritic-sensitive. `appliedFilters.query` echoes straightened balanced quotes and apostrophes after removing `?`, `:`, `^` and non-proximity `~`. Punctuation-only queries fail as `invalid_query` and exclusion-only searches (`NOT solar`, `-solar`) carry a zero-hit notice
- `countries` (aliases `country`, `country_codes`) takes economy names, ISO3, ISO2 and regional codes such as `3W` or `3E`. The pre-split Africa code `3A` occurs only on closed and dropped operations
- Combine filters by AND, including `region`, `financial_type`, `status` and inclusive board dates (`approved_from`, `approved_to`). Statuses include `Active`, `Closed`, `Pipeline` (scheduled approval can be past or future) and `Dropped` (usually before approval). Up to 1,000 projects per page, newest approvals first
- Returns `objective`, `boardApprovalDate`, `effectiveDate`, `closingDate`, `ratings` (ISR supervision of implementation progress and development objective), `completionRating` (Bank completion labels) and `evaluation` (latest independent IEG evaluation). Check conflicting completion labels such as `Substantial` against the report. `countryCodes` retain operational regions. `themes` is null unless requested and empty when unpublished. A bad code or query raises `invalid_country_code` or `invalid_query`
- `borrower` and `implementingAgency` identify the organizations involved. `projectCost` is the reported total cost in USD — `null` when unpublished (including upstream `"0"` sentinels) and possibly lower than `totalCommitment`, while published commitment and grant zeros remain `0`. Filter by `es_risk_rating` (`H`, `S`, `M`, `L`; empty `[]` reads as unset) or use a project's ID as `parent_project_id` (trimmed and uppercased; blank reads as unset) to find its child operations. Unpublished values are null.
- `totalCommitment` can include co-financing. Use `ibrdCommitment` and `idaCommitment` for those windows and keep `grantAmount` separate. `financiers[].amountUsd` is planned funding, sometimes zero despite local funding. The amounts need not reconcile to cost
- `include_loans` adds Finances One IBRD loans and IDA credits, excluding trust funds. Check `asOf` for USD principal, disbursed, undisbursed and cancelled amounts. Exchange rates can put disbursements above principal. An incomplete lender lookup leaves affected `loans` null with a notice
- `include_abstract`, `include_themes` and `include_results` add complete abstracts, theme shares and results indicators without changing page size. `results` is null unless requested and empty if unpublished. `baseline`, `current` and `target` carry text values, dates and comments. The latest reading can predate closure
- `sector` accepts an array of case-sensitive `sectors[].name` values (not `majorSectors` names), combining them by OR and with other filters by AND. A project matches when it lists the sector at any share, so weight totals by `percent`. Each name is queried bare, with a trailing space, and with the `FY17 - ` prefix, covering every upstream spelling; codes are not aliases. Unknown names return no matches; blank names and embedded caret separators fail as `invalid_sector_name`
- `theme` accepts an array of `themes[].name` values at any level, combining them by OR and with other filters by AND. Each name is queried bare, with a leading space, and with the `FY17 - ` prefix. Matching is case-sensitive and the two taxonomies name some themes differently (`Climate Change` and `FY17 - Climate change`), so pass both spellings. A project matches at any share, and shares overlap across themes, so weight by `percent`. Blank names and embedded caret separators fail as `invalid_theme_name`

---

### `worldbank_get_project_documents` <sub>tool</sub>

- Accepts 1–100 World Bank project IDs (`project_ids`, `P` + 6 digits, case-insensitive, deduplicated, combined as OR) and optional exact, case-sensitive `document_types` (e.g. `Project Paper`, `Implementation Status and Results Report`, `Procurement Plan`, `Project Appraisal Document`; empty `[]` reads as unset, blank or `^` fails as `invalid_document_type`)
- `date_from` and `date_to` bound the document date inclusively (`YYYY-MM-DD`). Returns newest first, up to 1,000 per page. Offsets above 100,000 fail as `page_out_of_range`
- The default endpoint supplements v3 with older v2 matches, deduplicated by document ID. A notice flags incomplete coverage. A custom endpoint runs alone. Published `projectIds` can differ from the search key or be empty
- Both document listings return `id`, `date`, `type`, `title`, `language`, `reportNumber`, `url` and `pdfUrl` where available. Use `id` for `worldbank_get_document_text`

---

### `worldbank_search_documents` <sub>tool</sub>

- Supply at least one of `query` (keywords or quoted phrase), `countries`, `document_types`, `languages` or inclusive document dates (`date_from`, `date_to`). Types and languages take exact, case-sensitive names. Values within a filter combine by OR, filters by AND
- `sort` defaults to `relevance` with text and `newest` otherwise. Up to 1,000 per page with a maximum offset of 100,000
- Adds `authors`, optional `include_abstract` text and leading country and document type counts in `facets`. The display string `countries` can use a different order from `countryCodes`

---

### `worldbank_get_document_text` <sub>tool</sub>

- Pass one numeric WDS `document_id` as a string. `offset` counts Unicode code points from zero after line-ending normalization. `limit` defaults to 20,000 characters and clamps at 1,000,000
- `find` locates the first match from the offset ignoring case and whitespace differences. A miss returns empty text and a notice. Continue without `find` at `nextOffset` until null
- Check OCR against `pdfUrl`. Unknown ID, unavailable text and invalid starting position give `document_not_found`, `document_text_unavailable` and `offset_out_of_range` respectively

---

### `worldbank_search_procurement_notices` <sub>tool</sub>

- Combine `query`, `countries`, `notice_types`, up to 100 `project_ids` and inclusive `deadline_from` or `deadline_to` dates (`YYYY-MM-DD`). Up to 1,000 per page with a maximum offset of 100,000
- Defaults to deadlines from today (UTC), soonest first. Project IDs without dates include past notices and undated awards. Historical searches, including a past upper bound alone, sort by newest publication
- `include_details` adds bidder instructions and contacts. Check the linked notice for local time and eligibility. A matching deadline alone cannot establish that bidding remains open

---

### `worldbank_search_contract_awards` <sub>tool</sub>

- Supply at least one filter among `project_ids` (up to 100), borrower `countries`, `supplier_countries`, `supplier`, `fiscal_years` (FY2020 onward) and inclusive USD `min_amount`. Fields combine by AND, list entries by OR
- `supplier` matches a case-insensitive fragment. Wildcards (`%`, `_`, `[`, `]`) fail as `invalid_filter`
- Up to 1,000 borrower-reported supplier rows per page. Group by `contractNumber` before totaling `amountUsd` because joint venture members can each carry the full award. Check `signingDate` and ledger `asOf` separately

---

### `worldbank://indicator/{indicatorId}` <sub>resource</sub>

- Indicator metadata as `application/json` — name, description, `unit`, `aggregationMethod`, `periodicity`, `referencePeriod`, `license`, source dataset, source organization, topics, and an optional `notice` when series metadata could not be read
- `indicatorId` comes from `worldbank_search_indicators`; an unknown ID returns a typed not-found error with a recovery hint, while an upstream outage or timeout keeps its own classification instead of reading as a bad ID

---

### `worldbank://country/{countryCode}` <sub>resource</sub>

- Country/aggregate metadata as `application/json` — ISO codes, region, income level, capital, coordinates
- Accepts one ISO2, ISO3, or World Bank aggregate code — `all` or a list is rejected; an unknown code returns a typed not-found error, distinct from a transient upstream failure

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

World Bank-specific:

- Separate sources for development indicators, PIP estimates, project financing, procurement and disclosed documents
- Daily, on-demand refresh of the monthly Pink Sheet and historical classification workbooks
- Client-side keyword search over the indicator catalog, since the upstream `searchterm` parameter doesn't filter
- Null-value transparency — `null` observations and `nullCount` surfaced rather than silently dropped
- `isAggregate` distinguishes global country and data rows from aggregates; source-entity listings retain their own identifiers without inventing global classifications

Agent-friendly output:

- Tool cross-references woven into descriptions — e.g. `worldbank_search_indicators` names `worldbank_list_topics` for topic IDs, `worldbank_get_data` names `worldbank_search_indicators` for indicator discovery
- Structured error contracts with typed `reason` codes and actionable `recovery` hints on every tool
- Every tool and resource call spends one 50-second deadline across all its upstream requests. A call the World Bank holds past it fails as a retryable `upstream_timeout` naming the API and the next step, before the MCP SDK client's 60 s default gives up
- Consistent pagination metadata (`totalCount`, `currentPage`, `totalPages`) across all list/search/data tools, with a notice naming the pages that exist when a request runs past the end
- `per_page` (alias `limit`) defaults to 50 except for exact project searches and latest-month prices. Above-cap requests return a notice with the requested and served sizes. `WORLDBANK_CLAMP_LIMITS=false` advertises each maximum and rejects larger requests. Document text uses character offsets and its own `limit`

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http worldbank-mcp-server https://worldbank.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add worldbank-mcp-server -- npx -y @cyanheads/worldbank-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "worldbank-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/worldbank-mcp-server"]
    }
  }
}
```

No API key required. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`. Environment variables:

| Variable | Description | Default |
|:---|:---|:---|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http` | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port | `3010` |
| `MCP_HTTP_HOST` | HTTP server hostname | `127.0.0.1` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path where the MCP server is mounted | `/mcp` |
| `MCP_PUBLIC_URL` | Public origin override for TLS-terminating reverse-proxy deployments | none |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth` | `none` |
| `MCP_SESSION_MODE` | HTTP session handling: `stateful`, `stateless`, or `auto`. The server declares `stateless` in code — it holds no per-session state — and a value set here overrides that declaration | `stateless` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`) | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted | `false` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1` | `in-memory` |
| `OTEL_ENABLED` | Enable OpenTelemetry | `false` |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Opt-in OTLP log export (e.g. `http://localhost:4318/v1/logs`); the base `OTEL_EXPORTER_OTLP_ENDPOINT` never enables it | none |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `WORLDBANK_API_BASE_URL` | World Bank Indicators API base URL override | `https://api.worldbank.org/v2` |
| `WORLDBANK_PIP_BASE_URL` | Poverty and Inequality Platform API base URL override | `https://api.worldbank.org/pip/v1` |
| `WORLDBANK_PROJECTS_BASE_URL` | Projects API base URL override | `https://search.worldbank.org/api/v3` |
| `WORLDBANK_DOCUMENTS_BASE_URL` | Documents & Reports (WDS) API base URL override | `https://search.worldbank.org/api/v3` |
| `WORLDBANK_DEFAULT_PER_PAGE` | Positive-integer default page size for list/search/data operations; every paged tool clamps it to its page maximum | `50` |
| `WORLDBANK_CLAMP_LIMITS` | Serve a `per_page` above a tool's page maximum at that maximum, with a notice; `false` advertises each maximum in the input schema and rejects a larger `per_page` (a server default above a maximum is still served at it) | `true` |
| `WORLDBANK_CATALOG_CACHE_TTL_MS` | Lifetime of the in-process reference caches — the indicator catalog behind keyword-only search, the country index behind `isAggregate`, source-scoped country codes, and poverty ISO2 codes, each source-scoped dataset's concept/country/period/dimension listings, and PIP's versions listing behind `ppp_version`, regions table behind aggregate codes, and economy list behind model-estimate-only economies; `0` disables them all. Completed PIP poverty responses are held separately, 5 minutes and at most 8, whatever this is set to | `3600000` |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/worldbank-mcp-server.git
  cd worldbank-mcp-server && bun install
  cp .env.example .env   # optional overrides
  ```

- **Build and run the production version:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck  # Lint, format, typecheck, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/worldbank-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/worldbank-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/worldbank-mcp-server:latest"]`. To build locally, `docker build -t worldbank-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) and shared output helpers. |
| `src/mcp-server/resources` | Resource definitions. Indicator and country metadata resources. |
| `src/services/worldbank` | World Bank Indicators API service layer — API client and domain types. |
| `src/services/pip` | Poverty and Inequality Platform API service layer — separate client and domain types. |
| `src/services/projects` | Projects API service layer — separate client and domain types. |
| `src/services/documents` | Documents & Reports search, project listings and text retrieval. |
| `src/services/finances` | Finances One loans, credits and contract awards. |
| `src/services/procurement` | Procurement notices and bidder instructions. |
| `src/services/workbooks` | Shared workbook reader and Pink Sheet prices. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |
| `skills/` | The published `worldbank-guide` agent skill, served over MCP and shipped in npm, the MCPB bundle, and Docker. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools and resources in the `createApp()` arrays
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
