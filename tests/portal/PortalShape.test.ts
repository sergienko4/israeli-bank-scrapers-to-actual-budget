/**
 * Malformed portal settings at every gate that reads them: `--validate`
 * (`validateOffline`) and the portal's Validate preview and Save. Portal
 * startup is covered in PortalBootstrap.test.ts. Each case breaks one setting
 * of a portal block every gate accepts. Portal settings stop only the portal,
 * so importer startup never refuses them.
 */
import { rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfigLoader } from '../../src/Config/ConfigLoader.js';
import { ConfigValidator } from '../../src/Config/ConfigValidator.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import type { IImporterConfig, IPortalConfig } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import { fakeGoogleConfig, fakePortalConfig, seedConfigDir } from '../helpers/portalFactories.js';
import { PORTAL_SHAPE_CASES, portalWith } from '../helpers/portalShapeCases.js';

const PORTAL: IPortalConfig = fakePortalConfig({
  authMode: 'google', google: fakeGoogleConfig(), app: { enabled: false },
});

const BASE: IImporterConfig = fakeImporterConfig({ portal: PORTAL });

/**
 * Copies the base config and puts a value at one portal setting.
 * @param path - Dotted path of the setting under `portal`.
 * @param value - The value to put there.
 * @returns The changed copy.
 */
function configWith(path: string, value: unknown): IImporterConfig {
  return { ...structuredClone(BASE), portal: portalWith(PORTAL, path, value) };
}

describe('malformed portal settings in --validate, the Validate preview and Save', () => {
  let seeded: { dir: string; path: string };
  let store: PortalConfigStore;

  beforeAll(() => {
    vi.stubEnv('PORTAL_ENABLED', '');
    vi.stubEnv('PORTAL_HOST', '');
    seeded = seedConfigDir(BASE);
    store = new PortalConfigStore(seeded.path);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(seeded.dir, { recursive: true, force: true });
  });

  it('accepts the base config every case breaks', async () => {
    expect(ConfigValidator.validateOffline(BASE).filter((result) => result.status === 'fail')).toEqual([]);
    expect(isSuccess(await store.prepare(structuredClone(BASE)))).toBe(true);
  });

  it.each(PORTAL_SHAPE_CASES)('refuses portal.$path = $value', async ({ path, value, check, message }) => {
    const next = configWith(path, value);

    const saved = await store.prepare(next);

    expect(isSuccess(ConfigLoader.validateBootable(next))).toBe(true);
    expect(ConfigValidator.validateOffline(next)).toContainEqual({ status: 'fail', check, message });
    expect(store.validate(next)).toContainEqual({ status: 'fail', check, message });
    const details = isFail(saved) ? saved.details ?? [] : [];
    expect(details.filter((detail) => detail === message)).toHaveLength(1);
  });

  it('accepts a missing or null setting, which takes the default', () => {
    const unset = ['host', 'sessionSecret', 'passwordHash', 'google.allowedEmails']
      .flatMap((path) => [configWith(path, null), configWith(path, undefined)]);

    const fails = unset.flatMap((config) => ConfigValidator.validateOffline(config))
      .filter((result) => result.status === 'fail' && result.check.startsWith('portal.'));

    expect(fails).toEqual([]);
  });
});
