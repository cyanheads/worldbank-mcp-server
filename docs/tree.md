# worldbank-mcp-server - Directory Structure

Generated on: 2026-12-30 04:14:15

```text
worldbank-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── worldbank-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── worldbank-country.resource.ts
│   │   │       └── worldbank-indicator.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── worldbank-get-commodity-prices.tool.ts
│   │       │   ├── worldbank-get-country.tool.ts
│   │       │   ├── worldbank-get-data.tool.ts
│   │       │   ├── worldbank-get-document-text.tool.ts
│   │       │   ├── worldbank-get-indicator.tool.ts
│   │       │   ├── worldbank-get-poverty.tool.ts
│   │       │   ├── worldbank-get-project-documents.tool.ts
│   │       │   ├── worldbank-list-countries.tool.ts
│   │       │   ├── worldbank-list-sources.tool.ts
│   │       │   ├── worldbank-list-topics.tool.ts
│   │       │   ├── worldbank-search-contract-awards.tool.ts
│   │       │   ├── worldbank-search-documents.tool.ts
│   │       │   ├── worldbank-search-indicators.tool.ts
│   │       │   ├── worldbank-search-procurement-notices.tool.ts
│   │       │   └── worldbank-search-projects.tool.ts
│   │       ├── document-row.ts
│   │       ├── page-past-end-notice.ts
│   │       ├── page-size-reduced-notice.ts
│   │       ├── per-page.ts
│   │       └── render-applied-filters.ts
│   ├── services/
│   │   ├── documents/
│   │   │   ├── document-text.ts
│   │   │   ├── documents-service.ts
│   │   │   ├── search-filters.ts
│   │   │   └── types.ts
│   │   ├── finances/
│   │   │   ├── contract-awards.ts
│   │   │   ├── finances-one.ts
│   │   │   └── project-loans.ts
│   │   ├── pip/
│   │   │   ├── pip-service.ts
│   │   │   └── types.ts
│   │   ├── procurement/
│   │   │   └── procurement-notices.ts
│   │   ├── projects/
│   │   │   ├── normalize-sector-names.ts
│   │   │   ├── portfolio-country-codes.ts
│   │   │   ├── projects-service.ts
│   │   │   ├── resolve-portfolio-countries.ts
│   │   │   ├── search-query.ts
│   │   │   └── types.ts
│   │   ├── workbooks/
│   │   │   ├── commodity-prices.ts
│   │   │   └── workbook.ts
│   │   ├── worldbank/
│   │   │   ├── classification-filters.ts
│   │   │   ├── classification-history.ts
│   │   │   ├── country-aliases.ts
│   │   │   ├── identifiers.ts
│   │   │   ├── indicator-spelling.ts
│   │   │   ├── latest-values.ts
│   │   │   ├── periods.ts
│   │   │   ├── resolve-country-names.ts
│   │   │   ├── source-scoped.ts
│   │   │   ├── types.ts
│   │   │   └── worldbank-service.ts
│   │   ├── call-deadline.ts
│   │   ├── plain-prose.ts
│   │   ├── project-ids.ts
│   │   ├── response-budget.ts
│   │   └── shared-load.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   └── indicator-ranking-catalog.json
│   ├── helpers/
│   │   ├── held-fetch.ts
│   │   ├── linear-cpu-time.ts
│   │   └── served-prose.ts
│   ├── prompts/
│   ├── resources/
│   │   ├── worldbank-country.resource.test.ts
│   │   └── worldbank-indicator.resource.test.ts
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── documents/
│   │   │   └── documents-service.test.ts
│   │   ├── pip/
│   │   │   ├── fixtures/
│   │   │   │   ├── bra.json
│   │   │   │   ├── groups.json
│   │   │   │   └── nga.json
│   │   │   └── pip-service.test.ts
│   │   ├── projects/
│   │   │   ├── fixtures/
│   │   │   │   ├── ratings-and-costs.json
│   │   │   │   ├── social-union.json
│   │   │   │   └── theme-lists.json
│   │   │   ├── project-details.test.ts
│   │   │   ├── projects-service-http.test.ts
│   │   │   └── projects-service.test.ts
│   │   ├── workbooks/
│   │   │   └── workbook.test.ts
│   │   ├── worldbank/
│   │   │   ├── latest-values.test.ts
│   │   │   ├── source-scoped-data.test.ts
│   │   │   ├── source-scoped.test.ts
│   │   │   └── worldbank-service.test.ts
│   │   ├── call-deadline.test.ts
│   │   └── plain-prose.test.ts
│   ├── tools/
│   │   ├── catalog-markdown.test.ts
│   │   ├── country-inputs.test.ts
│   │   ├── domain-markdown.test.ts
│   │   ├── error-severity.test.ts
│   │   ├── page-size-input.test.ts
│   │   ├── page-size-reduced-notice.test.ts
│   │   ├── service-errors-on-the-wire.test.ts
│   │   ├── tools-list-prose.test.ts
│   │   ├── worldbank-country-classifications.test.ts
│   │   ├── worldbank-documents.integration.test.ts
│   │   ├── worldbank-get-country.tool.test.ts
│   │   ├── worldbank-get-data-countries.test.ts
│   │   ├── worldbank-get-data-frequency.test.ts
│   │   ├── worldbank-get-data-latest.test.ts
│   │   ├── worldbank-get-data-multi-indicator.test.ts
│   │   ├── worldbank-get-data-page-cap.test.ts
│   │   ├── worldbank-get-data.tool.test.ts
│   │   ├── worldbank-get-indicator.tool.test.ts
│   │   ├── worldbank-get-poverty-routing.test.ts
│   │   ├── worldbank-get-poverty.tool.test.ts
│   │   ├── worldbank-get-project-documents.tool.test.ts
│   │   ├── worldbank-list-countries-page-cap.test.ts
│   │   ├── worldbank-list-countries.tool.test.ts
│   │   ├── worldbank-list-sources.tool.test.ts
│   │   ├── worldbank-list-topics.tool.test.ts
│   │   ├── worldbank-search-contract-awards.tool.test.ts
│   │   ├── worldbank-search-indicators.tool.test.ts
│   │   ├── worldbank-search-procurement-notices.tool.test.ts
│   │   ├── worldbank-search-projects-countries.test.ts
│   │   ├── worldbank-search-projects.tool.test.ts
│   │   ├── worldbank-source-wire.test.ts
│   │   ├── worldbank-statistics-wire.test.ts
│   │   └── worldbank-workbooks.test.ts
│   └── index-setup.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
