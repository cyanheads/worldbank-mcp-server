/**
 * @fileoverview Server-specific configuration for worldbank-mcp-server.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  apiBaseUrl: z
    .string()
    .default('https://api.worldbank.org/v2')
    .describe('World Bank API base URL.'),
  pipBaseUrl: z
    .string()
    .default('https://api.worldbank.org/pip/v1')
    .describe('World Bank Poverty and Inequality Platform (PIP) API base URL.'),
  projectsBaseUrl: z
    .string()
    .default('https://search.worldbank.org/api/v3')
    .describe('World Bank Projects API base URL.'),
  documentsBaseUrl: z
    .string()
    .default('https://search.worldbank.org/api/v2')
    .describe('World Bank Documents & Reports (WDS) API base URL.'),
  defaultPerPage: z.coerce
    .number()
    .int()
    .min(1)
    .default(50)
    .describe('Default page size for list/search operations.'),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe(
      "Serve a per_page above a tool's page maximum at that maximum, with a notice. false advertises the maximum in each tool's input schema and rejects a larger per_page instead. A server default above the maximum is served at the maximum either way.",
    ),
  catalogCacheTtlMs: z.coerce
    .number()
    .int()
    .min(0)
    .default(3_600_000)
    .describe(
      "Lifetime in ms of the in-process reference caches: the indicator catalog behind keyword-only search, the country index behind isAggregate, source-scoped country codes, and poverty ISO2 codes, each source-scoped dataset's concept, country, period, and dimension listings, and PIP's versions listing behind ppp_version, regions table behind aggregate codes, and economy list behind model-estimate-only economies. 0 disables caching.",
    ),
});

let _config: z.infer<typeof ServerConfigSchema> | undefined;

export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiBaseUrl: 'WORLDBANK_API_BASE_URL',
    pipBaseUrl: 'WORLDBANK_PIP_BASE_URL',
    projectsBaseUrl: 'WORLDBANK_PROJECTS_BASE_URL',
    documentsBaseUrl: 'WORLDBANK_DOCUMENTS_BASE_URL',
    defaultPerPage: 'WORLDBANK_DEFAULT_PER_PAGE',
    clampLimits: 'WORLDBANK_CLAMP_LIMITS',
    catalogCacheTtlMs: 'WORLDBANK_CATALOG_CACHE_TTL_MS',
  });
  return _config;
}
