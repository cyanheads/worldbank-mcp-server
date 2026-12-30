#!/usr/bin/env node
/**
 * @fileoverview worldbank-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from './config/server-config.js';
import { worldbankCountryResource } from './mcp-server/resources/definitions/worldbank-country.resource.js';
import { worldbankIndicatorResource } from './mcp-server/resources/definitions/worldbank-indicator.resource.js';
import { worldbankGetCommodityPrices } from './mcp-server/tools/definitions/worldbank-get-commodity-prices.tool.js';
import { worldbankGetCountry } from './mcp-server/tools/definitions/worldbank-get-country.tool.js';
import { worldbankGetData } from './mcp-server/tools/definitions/worldbank-get-data.tool.js';
import { worldbankGetDocumentText } from './mcp-server/tools/definitions/worldbank-get-document-text.tool.js';
import { worldbankGetIndicator } from './mcp-server/tools/definitions/worldbank-get-indicator.tool.js';
import { worldbankGetPoverty } from './mcp-server/tools/definitions/worldbank-get-poverty.tool.js';
import { worldbankGetProjectDocuments } from './mcp-server/tools/definitions/worldbank-get-project-documents.tool.js';
import { worldbankListCountries } from './mcp-server/tools/definitions/worldbank-list-countries.tool.js';
import { worldbankListSources } from './mcp-server/tools/definitions/worldbank-list-sources.tool.js';
import { worldbankListTopics } from './mcp-server/tools/definitions/worldbank-list-topics.tool.js';
import { worldbankSearchContractAwards } from './mcp-server/tools/definitions/worldbank-search-contract-awards.tool.js';
import { worldbankSearchDocuments } from './mcp-server/tools/definitions/worldbank-search-documents.tool.js';
import { worldbankSearchIndicators } from './mcp-server/tools/definitions/worldbank-search-indicators.tool.js';
import { worldbankSearchProcurementNotices } from './mcp-server/tools/definitions/worldbank-search-procurement-notices.tool.js';
import { worldbankSearchProjects } from './mcp-server/tools/definitions/worldbank-search-projects.tool.js';
import { initDocumentsService } from './services/documents/documents-service.js';
import { initPipService } from './services/pip/pip-service.js';
import { initProjectsService } from './services/projects/projects-service.js';
import { initWorldBankApiService } from './services/worldbank/worldbank-service.js';

await createApp({
  name: 'worldbank-mcp-server',
  title: 'worldbank-mcp-server',
  sessionMode: 'stateless',
  instructions:
    'Read-only, keyless World Bank data. Discover indicators with worldbank_search_indicators, then read worldbank_get_data. Use worldbank_get_poverty for survey distributions, worldbank_get_commodity_prices for the monthly Pink Sheet and worldbank_list_countries for historical classifications. Start lending research with worldbank_search_projects. Pass project IDs to worldbank_get_project_documents, worldbank_search_procurement_notices or worldbank_search_contract_awards. For country strategies and research use worldbank_search_documents. Both document listings supply IDs for worldbank_get_document_text. Discover topic and source IDs with worldbank_list_topics and worldbank_list_sources. Treat indicator IDs as opaque. Standard indicator queries accept ISO2, ISO3 and World Bank aggregates. For a selected source, discover canonical entity IDs with worldbank_list_countries using that source and retain the source for data reads. PIP has its own aggregate coverage. Projects accepts economies and operational regional codes, excluding WDI aggregates. Follow pagination for complete results, preserve nulls as missing data, and inspect observation periods and source provenance before comparing values.',
  skills: 'skills',
  tools: [
    worldbankListTopics,
    worldbankListSources,
    worldbankListCountries,
    worldbankGetCountry,
    worldbankSearchIndicators,
    worldbankGetIndicator,
    worldbankGetData,
    worldbankGetPoverty,
    worldbankSearchProjects,
    worldbankGetProjectDocuments,
    worldbankGetCommodityPrices,
    worldbankGetDocumentText,
    worldbankSearchDocuments,
    worldbankSearchProcurementNotices,
    worldbankSearchContractAwards,
  ],
  resources: [worldbankIndicatorResource, worldbankCountryResource],
  prompts: [],
  landing: { requireAuth: false },
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  setup(core) {
    getServerConfig();
    initWorldBankApiService(core.config, core.storage);
    initPipService(core.config, core.storage);
    initProjectsService(core.config, core.storage);
    initDocumentsService(core.config, core.storage);
  },
});
