import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IImporterConfig } from '../../src/Types/Index.js';
import { fail, succeed } from '../../src/Types/Index.js';
import { hashPassword } from '../../src/Portal/PortalPassword.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import { fakeGoogleConfig, fakePortalConfig } from '../helpers/portalFactories.js';
import { PORTAL_SHAPE_CASES, portalWith } from '../helpers/portalShapeCases.js';

const { loadRaw, startPortal, mockLogger } = vi.hoisted(() => ({
  loadRaw: vi.fn(),
  startPortal: vi.fn(),
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/Config/ConfigLoader.js', () => ({
  ConfigLoader: class { public loadRaw = loadRaw; },
}));
vi.mock('../../src/Portal/PortalServer.js', () => ({ startPortal }));
vi.mock('../../src/Logger/Index.js', () => ({ getLogger: () => mockLogger }));

const { default: bootPortal } = await import('../../src/Portal/PortalBootstrap.js');

const PASSWORD_HASH = hashPassword('boot-test-pass');

const GOOGLE_PORTAL = fakePortalConfig({
  port: 0, sessionSecret: 'a-strong-session-secret', authMode: 'google',
  google: fakeGoogleConfig(), app: { enabled: false },
});

describe('bootPortal', () => {
  // PORTAL_ENABLED is a full override that wins over config in both directions,
  // so a value leaking from the host shell would flip the enabled/disabled
  // cases. Neutralise it to '' (neither 'true' nor 'false') so config drives.
  beforeEach(() => { vi.stubEnv('PORTAL_ENABLED', ''); });
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

  it('returns false when config cannot be loaded', async () => {
    loadRaw.mockReturnValue(fail('boom'));
    expect(await bootPortal()).toBe(false);
  });

  it('logs why the config could not be loaded, so the operator can recover', async () => {
    loadRaw.mockReturnValue(fail('config.json and credentials.json come from different saves'));
    await bootPortal();
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Portal: cannot load config: config.json and credentials.json come from different saves',
    );
  });

  it('returns false when the portal is disabled', async () => {
    loadRaw.mockReturnValue(succeed(fakeImporterConfig()));
    expect(await bootPortal()).toBe(false);
    expect(startPortal).not.toHaveBeenCalled();
  });

  it('starts and returns true when enabled', async () => {
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal: { enabled: true, port: 0, sessionSecret: 'a-strong-session-secret', passwordHash: PASSWORD_HASH } })));
    startPortal.mockResolvedValue({});
    expect(await bootPortal()).toBe(true);
    expect(startPortal).toHaveBeenCalledOnce();
  });

  it('starts on the default port when the configured port has no number form', async () => {
    vi.stubEnv('PORTAL_PORT', '');
    const port = JSON.parse('{"toString": null}') as number;
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal: { enabled: true, port, sessionSecret: 'a-strong-session-secret', passwordHash: PASSWORD_HASH } })));
    startPortal.mockResolvedValue({});
    expect(await bootPortal()).toBe(true);
    expect(startPortal).toHaveBeenCalledWith(expect.objectContaining({ port: 8080 }), expect.any(String));
  });

  it('returns false when the session secret is weak', async () => {
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal: { enabled: true, port: 0, sessionSecret: 'weak' } })));
    expect(await bootPortal()).toBe(false);
    expect(startPortal).not.toHaveBeenCalled();
  });

  it('returns false when the auth config is incomplete for the mode', async () => {
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({
      portal: { enabled: true, port: 0, sessionSecret: 'a-strong-session-secret', authMode: 'both' },
    })));
    expect(await bootPortal()).toBe(false);
    expect(startPortal).not.toHaveBeenCalled();
  });

  it('returns false when startup throws', async () => {
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal: { enabled: true, port: 0, sessionSecret: 'a-strong-session-secret', passwordHash: PASSWORD_HASH } })));
    startPortal.mockRejectedValue(new Error('bind failed'));
    expect(await bootPortal()).toBe(false);
  });

  it('refuses to start, and says why, when an on/off setting is not true or false', async () => {
    const portal = {
      enabled: true, port: 0, sessionSecret: 'a-strong-session-secret', passwordHash: PASSWORD_HASH,
      secureCookies: 'true',
    };
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal } as unknown as Partial<IImporterConfig>)));
    startPortal.mockResolvedValue({});

    expect(await bootPortal()).toBe(false);
    expect(startPortal).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Portal: cannot start: portal: "secureCookies" must be true or false. Got: string',
    );
  });

  it('refuses a malformed enabled even when PORTAL_ENABLED turns the portal on', async () => {
    vi.stubEnv('PORTAL_ENABLED', 'true');
    const portal = {
      enabled: 'true', port: 0, sessionSecret: 'a-strong-session-secret', passwordHash: PASSWORD_HASH,
    };
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal } as unknown as Partial<IImporterConfig>)));
    startPortal.mockResolvedValue({});

    expect(await bootPortal()).toBe(false);
    expect(startPortal).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Portal: cannot start: portal: "enabled" must be true or false. Got: string',
    );
  });

  it('starts with the google sign-in portal the malformed-setting cases break', async () => {
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal: GOOGLE_PORTAL })));
    startPortal.mockResolvedValue({});
    expect(await bootPortal()).toBe(true);
  });

  it.each(PORTAL_SHAPE_CASES)(
    'refuses to start, and says why, when portal.$path = $value',
    async ({ path, value, message }) => {
      const portal = portalWith(GOOGLE_PORTAL, path, value);
      loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal })));
      startPortal.mockResolvedValue({});

      expect(await bootPortal()).toBe(false);
      expect(startPortal).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(`Portal: cannot start: ${message}`);
    },
  );

  it('refuses a malformed portal setting even when the portal is off', async () => {
    const portal = portalWith({ ...GOOGLE_PORTAL, enabled: false }, 'host', 5);
    loadRaw.mockReturnValue(succeed(fakeImporterConfig({ portal })));

    expect(await bootPortal()).toBe(false);
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Portal: cannot start: portal: "host" must be a string. Got: number',
    );
  });
});
