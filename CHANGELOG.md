# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-29 · ⚠️ Breaking

Search World Bank procurement notices and contract awards, read publication text and query monthly commodity prices. Project searches now include financing and outcomes, and country queries can use historical classifications.

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-12-28

Enforce explicit frequency and canonical missing-economy deduplication in worldbank_get_data, switch default WDS documents endpoint to v3, add country alias on worldbank_get_country, and adopt mcp-ts-core 0.13.29 and Bun 1.5.0.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-23

Add worldbank_get_project_documents, multi-indicator data reads, country name resolution, expanded indicator and project metadata, opt-in usage reports, and coverage and query fixes.

## [0.6.3](changelog/0.6.x/0.6.3.md) — 2026-11-27

Recover overlapping indicator periods, find welfare thresholds for a population share, and filter projects by risk or parent ID.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-11-19

One 50 s deadline per call across every upstream request, with a retryable upstream_timeout whose repeat is answered, a theme filter and themes output on worldbank_search_projects, 4,000-row worldbank_get_data pages, and a tool catalog cut 43.7% in served prose.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-11

Project objectives and sub-sectors, a country and entity filter, dimension values by label, per_page clamping on every paged tool with WORLDBANK_CLAMP_LIMITS, and fixes for PIP single-year estimates and project sector matching.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-11-03

Source-aware World Bank research with complete pages and poverty estimate provenance.

## [0.5.4](changelog/0.5.x/0.5.4.md) — 2026-10-18

Compact whole-scope data reads and correct aggregate routing.

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-10-07

Framework @cyanheads/mcp-ts-core ^0.13.7 → ^0.13.13: tool error results close with their request id and carry data.requestId, data.rootCause no longer reaches error envelopes, and the Docker image installs its production dependencies in a native-platform deps stage.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-09-25

The npm tarball excludes the .mcpb bundle that bun run bundle writes into dist/, so a bundle built before publishing is never packed.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-09-25

worldbank_get_data adds mrnev for each country's latest non-empty values, frequency for quarterly and monthly series, and lastUpdated. Latest values are selected locally from date reads checked against the API's response cache, and a transient HTTP 400 is retried.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-09-25 · ⚠️ Breaking

Every paged tool keeps a response within about 50 KB: worldbank_get_data serves 200 rows a page, worldbank_list_countries 150, and indicator descriptions and long project abstracts come back shortened. Keyword search ranks World Development Indicators series ahead of regional and archived copies.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-09-25

worldbank_search_projects takes ISO3 country codes and a financing-window filter, reports the project page's commitment amount, and keeps newest-approval order under a query; worldbank_list_countries filters by lending type.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-09-25 · ⚠️ Breaking

worldbank_get_poverty answers PIP's World, regional, income-group, and lending-group aggregates at any poverty line, accepts ISO2 and model-estimate-only codes, and resolves MRV to PIP's latest estimate year by default. Tools now keep the service's error data on re-throw.

## [0.3.8](changelog/0.3.x/0.3.8.md) — 2026-09-21

Upgrades to mcp-ts-core 0.13.6: argument rejections carry a recovery hint naming what to send, near-miss argument keys and stringified arrays are normalized before validation, and tool error text closes with its reason.

## [0.3.7](changelog/0.3.x/0.3.7.md) — 2026-09-16

Upgrades to mcp-ts-core 0.13.2 and declares stateless HTTP session mode in code, so an unset MCP_SESSION_MODE now resolves stateless instead of falling back to the schema default stateful.

## [0.3.6](changelog/0.3.x/0.3.6.md) — 2026-09-12

worldbank_get_data now serves indicators the standard data endpoint rejects with message id 175 — WDI Database Archives, PEFA, ICP, GDLD, International Debt Statistics: DSSI, Food Prices for Nutrition — by routing them to their catalog source's source-scoped data API.

## [0.3.5](changelog/0.3.x/0.3.5.md) — 2026-09-12

worldbank_get_poverty gains a ppp_version selector, response-size caps land on worldbank_search_projects and worldbank_get_poverty, and paginated tools disclose when a request runs past the end.

## [0.3.4](changelog/0.3.x/0.3.4.md) — 2026-09-12

Single-item lookups reject "all" and code lists, worldbank_search_indicators combines topic and source filters and rejects punctuation-only queries, and provider HTML is removed from indicator source notes.

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-09-12

worldbank_get_data reports archived/retired indicators by name instead of blaming valid country codes, and accepts comma- or semicolon-separated countries strings like the other tools.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-08-25

Packaging-only patch — the Dockerfile build stage now runs on the native builder platform, so the linux/amd64 image no longer compiles TypeScript under QEMU emulation. No runtime or API change.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-08-24

Adopts mcp-ts-core 0.12.3 and the MCP SDK v2 wire it brings — HTTP endpoints serve protocol revision 2026-07-28 alongside the 2025 era, tool arguments are strict, and the advertised outputSchema declares the error envelope.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-08-09

Add worldbank_search_projects — search the World Bank lending portfolio by text, country, region, status, and board approval date (#8)

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-08-09

Add worldbank_get_poverty — poverty and inequality estimates from the Poverty and Inequality Platform (#8)

## [0.1.17](changelog/0.1.x/0.1.17.md) — 2026-08-09

Add appliedFilters echo to worldbank_search_indicators/worldbank_get_data; fix resource not-found misclassification and duplicate indicator IDs (#12, #19, #23)

## [0.1.16](changelog/0.1.x/0.1.16.md) — 2026-08-09

Fix worldbank_get_data error classification, date_range/countries validation, aggregate detection, and mrv ceiling (#13, #17, #18, #20, #22)

## [0.1.15](changelog/0.1.x/0.1.15.md) — 2026-08-09

Fix indicator search truncation and invalid-filter handling, exhaustive country listing (#14, #15, #16, #21); sync mcp-ts-core to ^0.11.1

## [0.1.14](changelog/0.1.x/0.1.14.md) — 2026-06-20

Sync @cyanheads/mcp-ts-core ^0.10.9 maintenance scripts, skills, and devcheck guards

## [0.1.13](changelog/0.1.x/0.1.13.md) — 2026-06-15

Server-level instructions on createApp(); unscope agent-facing plugin identity fields to worldbank-mcp-server

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-06-12

Adopt @cyanheads/mcp-ts-core ^0.10.6; explicit createApp name/title identity; Dockerfile healthcheck + version label; .mcpbignore anchoring and bundle-content lint guards

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-06-04

Typed error contracts: ctx.fail() re-throws for country_not_found, indicator_not_found, invalid_filter; empty getData returns structured result instead of throwing

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-06-02

@cyanheads/mcp-ts-core ^0.9.16 → ^0.9.21 — per-request log context fix, secret scrubbing from error messages, withRetry fail-fast

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-05-30

enrichment adoption — search/list/data tools surface query echoes, result totals, pagination, and empty-result guidance in a typed enrichment block

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-05-28

mcp-ts-core ^0.9.9 → ^0.9.13: 413 body cap, HTTP session-init gate, quieter expected-error logging, GET /mcp keywords

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-05-24

Bug fixes: notFound() cause arg position in 2 resources; error code corrections; code simplification; mcp-ts-core ^0.9.7 → ^0.9.9; skills synced

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-05-24

Fix TypeError on invalid indicator/country, isAggregate lookup for aggregate codes, and inaccurate total/pages when filtering aggregates

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-05-23

Add hosted server endpoint: remotes block in server.json, public URL in README

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-05-23

Metadata alignment: package.json scripts/fields, Dockerfile LABEL, manifest.json fields, server.json runtimeHint

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-05-23

Sync tagline to canonical form across package.json, server.json, manifest.json, Dockerfile, and GitHub description

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-05-24

Bug fixes: array-wrapped error envelopes in list_countries, string pagination coercion in list_sources, internal implementation detail removed from search_indicators description; metadata polish

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-23

npm publish and GitHub Release for the initial public launch of worldbank-mcp-server — 7 tools, 2 resources, 29,500+ indicators, 200+ countries

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-23

Initial release — World Bank Open Data API: 7 tools, 2 resources covering 29,500+ indicators for 200+ countries
