/**
 * @fileoverview The entry point's setup(): the server config is validated before
 * any service is initialized, so an invalid WORLDBANK_* variable stops startup.
 * @module tests/index-setup.test
 */
import { createInMemoryStorage } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';

type AppOptions = {
  usageReporting?: { endpoint: string };
  setup: (core: { config: unknown; storage: unknown }) => void;
};

const app = vi.hoisted(() => ({ options: undefined as AppOptions | undefined }));
vi.mock('@cyanheads/mcp-ts-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core')>()),
  createApp: vi.fn(async (options: AppOptions) => {
    app.options = options;
  }),
}));

const inits = vi.hoisted(() => ({
  worldbank: vi.fn(),
  pip: vi.fn(),
  projects: vi.fn(),
  documents: vi.fn(),
}));
vi.mock('@/services/worldbank/worldbank-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/worldbank/worldbank-service.js')>()),
  initWorldBankApiService: inits.worldbank,
}));
vi.mock('@/services/pip/pip-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/pip/pip-service.js')>()),
  initPipService: inits.pip,
}));
vi.mock('@/services/projects/projects-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/projects/projects-service.js')>()),
  initProjectsService: inits.projects,
}));
vi.mock('@/services/documents/documents-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/documents/documents-service.js')>()),
  initDocumentsService: inits.documents,
}));

it('stops setup on an invalid WORLDBANK_CLAMP_LIMITS before initializing any service', async () => {
  vi.stubEnv('WORLDBANK_CLAMP_LIMITS', 'maybe');
  await import('@/index.js');

  expect(() => app.options?.setup({ config: {}, storage: createInMemoryStorage() })).toThrow(
    'WORLDBANK_CLAMP_LIMITS',
  );
  expect(inits.worldbank).not.toHaveBeenCalled();
  expect(inits.pip).not.toHaveBeenCalled();
  expect(inits.projects).not.toHaveBeenCalled();
  expect(inits.documents).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

it('initializes all four domain services on valid configuration', async () => {
  await import('@/index.js');
  const storage = createInMemoryStorage();
  app.options?.setup({ config: {}, storage });

  expect(inits.worldbank).toHaveBeenCalledTimes(1);
  expect(inits.pip).toHaveBeenCalledTimes(1);
  expect(inits.projects).toHaveBeenCalledTimes(1);
  expect(inits.documents).toHaveBeenCalledTimes(1);
});

it('wires opt-in usage reporting to the telemetry receiver', async () => {
  await import('@/index.js');

  expect(app.options?.usageReporting).toEqual({
    endpoint: 'https://telemetry.cyanheads.com/v1/reports',
  });
});
