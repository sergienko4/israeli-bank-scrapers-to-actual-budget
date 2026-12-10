import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfigurationError } from '../../src/Errors/ErrorTypes.js';
import createReceiptApi from '../../src/Services/ReceiptApiAdapter.js';
import { fakeImporterConfig } from '../helpers/factories.js';

const { mockApi, mockLogger } = vi.hoisted(() => ({
  mockApi: { init: vi.fn(), downloadBudget: vi.fn() },
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@actual-app/api', () => ({ default: mockApi }));
vi.mock('../../src/Logger/Index.js', () => ({ getLogger: () => mockLogger }));

const ENV_KEYS = ['CONFIG_PATH', 'ACTUAL_DATA_DIR'] as const;
const previousEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

let root: string;
let base: string;
let configPath: string;

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'receipt-api-'));
  base = join(root, 'data');
  configPath = join(root, 'config.json');
  mkdirSync(base);
  process.env.ACTUAL_DATA_DIR = base;
  process.env.CONFIG_PATH = configPath;
});

afterEach(() => {
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('createReceiptApi', () => {
  it('opens the Actual API in ACTUAL_DATA_DIR when dataDir points outside it', async () => {
    const config = fakeImporterConfig();
    config.actual.init.dataDir = join(root, 'outside');
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    await createReceiptApi();
    expect(mockApi.init).toHaveBeenCalledWith(
      expect.objectContaining({ dataDir: realpathSync(base) }),
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('using ACTUAL_DATA_DIR instead'),
    );
  });

  it('turns off the Actual API logging that prints imported transactions', async () => {
    writeFileSync(configPath, JSON.stringify(fakeImporterConfig()), { mode: 0o600 });
    await createReceiptApi();
    expect(mockApi.init).toHaveBeenCalledWith(expect.objectContaining({ verbose: false }));
  });

  it('refuses to connect when the config cannot be loaded', async () => {
    writeFileSync(configPath, '{ not json', { mode: 0o600 });
    await expect(createReceiptApi()).rejects.toBeInstanceOf(ConfigurationError);
    expect(mockApi.init).not.toHaveBeenCalled();
  });
});
