/**
 * @fileoverview Country names and aliases through framework dispatch and real services.
 * @module tests/tools/country-inputs.test
 */
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worldbankGetCountry } from '@/mcp-server/tools/definitions/worldbank-get-country.tool.js';
import { worldbankGetIndicator } from '@/mcp-server/tools/definitions/worldbank-get-indicator.tool.js';
import { worldbankGetPoverty } from '@/mcp-server/tools/definitions/worldbank-get-poverty.tool.js';
import { worldbankSearchProjects } from '@/mcp-server/tools/definitions/worldbank-search-projects.tool.js';
import { initPipService } from '@/services/pip/pip-service.js';
import { initProjectsService } from '@/services/projects/projects-service.js';
import { initWorldBankApiService } from '@/services/worldbank/worldbank-service.js';

const countries = [
  ['COD', 'CD', 'Congo, Dem. Rep.'],
  ['COG', 'CG', 'Congo, Rep.'],
  ['GBR', 'GB', 'United Kingdom'],
  ['NGA', 'NG', 'Nigeria'],
  ['VNM', 'VN', 'Viet Nam'],
  ['KEN', 'KE', 'Kenya'],
].map(([id, iso2Code, name]) => ({
  id,
  iso2Code,
  name,
  region: { id: 'SSF' },
  incomeLevel: { id: 'LMC' },
}));
const requests: URL[] = [];
const envelope = (rows: unknown[]) =>
  Response.json([{ page: 1, pages: 1, total: rows.length, per_page: 1000 }, rows]);

beforeEach(() => {
  requests.length = 0;
  const storage = createInMemoryStorage();
  initWorldBankApiService({} as never, storage);
  initProjectsService({} as never, storage);
  initPipService({} as never, storage);
  vi.stubGlobal('fetch', async (req: Request | URL | string) => {
    const url = new URL(req instanceof Request ? req.url : req);
    requests.push(url);
    if (url.pathname === '/v2/country') return envelope(countries);
    if (url.pathname.startsWith('/v2/country/'))
      return envelope(countries.filter((c) => c.id === url.pathname.split('/').at(-1)));
    if (url.pathname.endsWith('/projects'))
      return Response.json({ rows: 0, os: '0', page: '1', total: '0', projects: {} });
    if (url.pathname === '/v2/indicator/NY.GDP.MKTP.CD')
      return envelope([{ id: 'NY.GDP.MKTP.CD', name: 'GDP', source: { id: '2', value: 'WDI' } }]);
    if (url.pathname.endsWith('/metadata')) return Response.json({ source: [] });
    throw Error(url.pathname);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Alias keys are deliberately absent from the canonical tool schema. */
const dispatch = (definition: AnyToolDefinition, input: Record<string, unknown>) =>
  runToolContract(definition, input);
describe('country and indicator dispatch', () => {
  it('preserves a direct code without listing countries', async () => {
    const r = await dispatch(worldbankGetCountry, { country: 'KEN' });
    expect(r.structuredContent).toMatchObject({ id: 'KEN', name: 'Kenya' });
    expect(requests.map((u) => u.pathname)).toEqual(['/v2/country/KEN']);
  });
  it.each([
    ['Congo, Dem. Rep.', 'COD'],
    ['DRC', 'COD'],
    ['UK', 'GBR'],
    ['Vietnam', 'VNM'],
    ['Kenya', 'KEN'],
  ])('resolves %s before building the path', async (country, id) => {
    const r = await dispatch(worldbankGetCountry, { country });
    expect(r.structuredContent).toMatchObject({
      id,
      notice: expect.stringContaining(`resolved as ${id}`),
    });
    expect(JSON.stringify(r.content)).toContain(`resolved as ${id}`);
    expect(requests.at(-1)?.pathname).toBe(`/v2/country/${id}`);
  });
  it.each(['US CA', 'USAA'])(
    'never sends an unrecognized name %s in a path',
    async (country_code) => {
      const r = await runToolContract(worldbankGetCountry, { country_code });
      expect(r.structuredContent).toMatchObject({
        error: { data: { reason: 'country_not_found' } },
      });
      expect(requests.map((u) => u.pathname)).toEqual(['/v2/country']);
    },
  );
  it('keeps names, legacy and regional codes together and still reports an empty search', async () => {
    const r = await dispatch(worldbankSearchProjects, {
      country_codes: ['DRC;3W', 'Congo, Dem. Rep., UK', 'Nigeria', 'NG'],
      limit: 2,
    });
    expect(
      requests.find((u) => u.pathname.endsWith('/projects'))?.searchParams.get('countrycode_exact'),
    ).toBe('ZR^3W^GB^NG');
    expect(r.structuredContent).toMatchObject({
      projects: [],
      appliedFilters: { countries: 'ZR,3W,GB,NG', perPage: 2 },
      notice: expect.stringContaining('resolved as COD'),
    });
    expect(JSON.stringify(r.content)).toContain('resolved as NGA');
  });
  it('keeps the indicator alias off the advertised input', async () => {
    const r = await dispatch(worldbankGetIndicator, { indicator: 'NY.GDP.MKTP.CD' });
    expect(r.structuredContent).toMatchObject({ id: 'NY.GDP.MKTP.CD' });
    expect(Object.keys(worldbankGetIndicator.input.shape)).not.toContain('indicator');
  });
  it('rejects ambiguous names with candidates before a data request', async () => {
    for (const def of [worldbankGetCountry, worldbankGetPoverty, worldbankSearchProjects]) {
      const r = await dispatch(def, { country: 'Congo' });
      expect(r.structuredContent).toMatchObject({
        error: {
          data: {
            reason: def === worldbankSearchProjects ? 'invalid_country_code' : 'country_not_found',
            candidates: expect.arrayContaining([
              expect.objectContaining({ id: 'COD' }),
              expect.objectContaining({ id: 'COG' }),
            ]),
          },
        },
      });
      expect(JSON.stringify(r.content)).toContain('COD');
    }
    expect(requests.map((u) => u.pathname)).toEqual(['/v2/country']);
  });
  it('rejects collisions before I/O even with identical values', async () => {
    for (const def of [worldbankGetIndicator, worldbankGetPoverty, worldbankSearchProjects]) {
      const variants =
        def === worldbankGetIndicator
          ? [{ indicator: 'X', indicator_id: 'X' }]
          : [
              { country: 'NG', countries: 'NG' },
              { country: 'NG', country_codes: 'NG' },
            ];
      for (const args of variants) {
        const r = await runToolContract(def, args);
        expect(r.structuredContent).toMatchObject({
          error: { data: { reason: 'invalid_arguments' } },
        });
        expect(JSON.stringify(r.content)).toMatch(/alias|one of/i);
      }
    }
    expect(requests).toEqual([]);
  });
});
