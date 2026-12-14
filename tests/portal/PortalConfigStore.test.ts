import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { allowedUserIdsProblem } from '../../src/Config/Validators/TelegramAllowlist.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import type { IImporterConfig, Procedure } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeBankConfig, fakeBankTarget, fakeImporterConfig, fakeTelegramConfig } from '../helpers/factories.js';
import { fakePortalConfig, seedConfigDir } from '../helpers/portalFactories.js';

const dirs: string[] = [];

/**
 * Seeds a store from a fresh tmp config dir, tracking it for cleanup.
 * @param config - Optional importer config override.
 * @returns The store + its config path.
 */
function makeStore(config = fakeImporterConfig()): { store: PortalConfigStore; path: string } {
  const seed = seedConfigDir(config);
  dirs.push(seed.dir);
  return { store: new PortalConfigStore(seed.path), path: seed.path };
}

/**
 * Prepares then commits a config through the store, mirroring the old one-shot
 * save so existing assertions keep exercising the full validate + write path.
 * @param store - Store under test.
 * @param next - Candidate config to persist.
 * @returns The prepare failure, or the commit result.
 */
async function save(
  store: PortalConfigStore, next: IImporterConfig,
): Promise<Procedure<{ saved: true }>> {
  const prepared = await store.prepare(next);
  return isFail(prepared) ? prepared : store.commit(prepared.data);
}

describe('PortalConfigStore', () => {
  afterEach(() => { while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

  it('masks secrets in masked() but keeps them in raw()', () => {
    const { store } = makeStore(fakeImporterConfig({ banks: { discount: fakeBankConfig({ password: 'pw' }) } }));
    expect(store.masked().banks.discount.password).toBe('********');
    expect(store.raw().banks.discount.password).toBe('pw');
  });

  it('saves a valid config and restores masked secrets', async () => {
    const { store } = makeStore();
    const next = store.masked();
    const result = await save(store, next);
    expect(isSuccess(result)).toBe(true);
    expect(store.raw().banks.discount.password).not.toBe('********');
  });

  it('saves when an untouched empty categorization block is present (UI navigation artifact)', async () => {
    const { store } = makeStore();
    const next = { ...store.masked(), categorization: {} } as unknown as IImporterConfig;
    const result = await save(store, next);
    expect(isSuccess(result)).toBe(true);
    expect('categorization' in store.raw()).toBe(false);
  });

  it('saves a single configured channel when the empty sibling channel is a nav artifact', async () => {
    const { store } = makeStore();
    const next = {
      ...store.masked(),
      notifications: { enabled: true, telegram: fakeTelegramConfig(), webhook: {} },
    } as unknown as IImporterConfig;
    const result = await save(store, next);
    expect(isSuccess(result)).toBe(true);
    expect('webhook' in (store.raw().notifications ?? {})).toBe(false);
    expect(store.raw().notifications?.telegram?.botToken).toBeTruthy();
  });

  it('saves the webhook when the Telegram group holds only the empty list the portal renders', async () => {
    const { store } = makeStore();
    const next = {
      ...store.masked(),
      notifications: { enabled: true, telegram: { allowedUserIds: [] }, webhook: { url: 'https://example.com/hook' } },
    } as unknown as IImporterConfig;
    const result = await save(store, next);
    expect(isSuccess(result)).toBe(true);
    expect('telegram' in (store.raw().notifications ?? {})).toBe(false);
    expect(store.raw().notifications?.webhook?.url).toBe('https://example.com/hook');
  });

  it.each(([[], {}, '', null, 0, [[]], [{}], ['111111'], [111_111], ['@alice_cohen']] as unknown[])
    .map((ids) => ({ ids })))(
    'judges a lone Telegram allowedUserIds of $ids by the shared rule on Validate and Save',
    async ({ ids }) => {
      const { store } = makeStore();
      const notifications = { enabled: false, telegram: { allowedUserIds: ids } };
      const next = { ...store.masked(), notifications } as unknown as IImporterConfig;
      const valid = allowedUserIdsProblem(ids) === false;
      const flagged = store.validate(next)
        .some((result) => result.check === 'telegram.allowedUserIds' && result.status === 'fail');

      expect(flagged).toBe(!valid);
      expect(isSuccess(await store.prepare(next))).toBe(valid);
    },
  );

  it('refuses an out-of-range daysBack on Validate and Save with one message', async () => {
    const { store } = makeStore();
    const masked = store.masked();
    const discount = { ...masked.banks.discount, daysBack: 50 };
    const next = { ...masked, banks: { ...masked.banks, discount } };
    const message = 'discount: "daysBack" must be an integer between 1 and 30. Got: 50';

    const report = store.validate(next);
    const prepared = await store.prepare(next);

    expect(report).toContainEqual({ status: 'fail', check: 'bank.discount.dates', message });
    expect(isFail(prepared) && prepared.details).toEqual([message]);
  });

  it.each([
    {
      name: 'a listenForCommands of "false"',
      section: { notifications: { enabled: true, telegram: { ...fakeTelegramConfig(), listenForCommands: 'false' } } },
      check: 'notifications.telegram.listenForCommands',
      message: 'notifications.telegram: "listenForCommands" must be true or false. Got: string',
    },
    {
      name: 'a secureCookies of 1',
      section: { portal: { ...fakePortalConfig(), secureCookies: 1 } },
      check: 'portal.secureCookies',
      message: 'portal: "secureCookies" must be true or false. Got: number',
    },
  ])('refuses $name on Validate and Save with one message', async ({ section, check, message }) => {
    const { store } = makeStore();
    const next = { ...store.masked(), ...section } as unknown as IImporterConfig;

    const report = store.validate(next);
    const prepared = await store.prepare(next);

    expect(report).toContainEqual({ status: 'fail', check, message });
    expect(isFail(prepared) && prepared.details).toEqual([message]);
  });

  it('rejects enabled notifications with no channel instead of silently passing', async () => {
    const { store } = makeStore();
    const next = {
      ...store.masked(),
      notifications: { enabled: true, telegram: {}, webhook: {} },
    } as unknown as IImporterConfig;
    const result = await save(store, next);
    expect(isFail(result)).toBe(true);
    expect(isFail(result) && result.message).toContain('at least one notification channel');
  });

  it('rejects a whitespace-only portal password instead of hashing a blank credential', async () => {
    const { store } = makeStore(fakeImporterConfig({ portal: fakePortalConfig() }));
    const next = {
      ...store.masked(),
      portal: { ...fakePortalConfig(), passwordHash: '   ' },
    } as unknown as IImporterConfig;
    const result = await save(store, next);
    expect(isFail(result)).toBe(true);
    expect(isFail(result) && result.message).toContain('encoded scrypt hash');
  });

  it('does not false-flag an empty sibling channel in the validate preview (save/preview parity)', () => {
    const { store } = makeStore();
    const next = {
      ...store.masked(),
      notifications: { enabled: true, telegram: fakeTelegramConfig(), webhook: {} },
    } as unknown as IImporterConfig;
    const report = store.validate(next);
    expect(report.find(result => result.check === 'webhook.url')).toBeUndefined();
    expect(report.find(result => result.check === 'telegram.botToken')?.status).toBe('pass');
  });

  it('validates restored secrets so a masked botToken is not false-flagged', () => {
    const config = fakeImporterConfig({
      notifications: { enabled: true, telegram: fakeTelegramConfig() },
    });
    const { store } = makeStore(config);
    const report = store.validate(store.masked());
    const tokenCheck = report.find(result => result.check === 'telegram.botToken');
    expect(tokenCheck?.status).toBe('pass');
  });

  it('rejects an invalid config without persisting', async () => {
    const { store } = makeStore();
    const result = await save(store, fakeImporterConfig({ banks: {} }));
    expect(isFail(result)).toBe(true);
  });

  it('coerces a comma-separated target accounts string into an array on save', async () => {
    const bank = fakeBankConfig({
      targets: [fakeBankTarget({ accounts: '123, 456' as unknown as string[] })],
    });
    const { store } = makeStore(fakeImporterConfig({ banks: { discount: bank } }));
    const result = await save(store, store.masked());
    expect(isSuccess(result)).toBe(true);
    expect(store.raw().banks.discount.targets?.[0].accounts).toEqual(['123', '456']);
  });

  it('returns a failure instead of throwing on a malformed config', async () => {
    const { store } = makeStore();
    const malformed = { actual: {}, banks: {} } as unknown as IImporterConfig;
    const result = await save(store, malformed);
    expect(isFail(result)).toBe(true);
  });

  it('reports a failure (not a throw) when shaping a structurally broken body', async () => {
    const { store } = makeStore();
    const broken = { actual: {}, banks: undefined } as unknown as IImporterConfig;
    const result = await save(store, broken);
    expect(isFail(result)).toBe(true);
  });

  it('throws on construction when the initial config fails to load (never serves or overwrites blanks)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portal-bad-'));
    dirs.push(dir);
    const path = join(dir, 'config.json');
    writeFileSync(path, '{ this is not valid json', 'utf8');
    expect(() => new PortalConfigStore(path)).toThrow(/did not load cleanly/);
  });

  it('commit fails (server error) when the config directory is removed before write', async () => {
    const { store, path } = makeStore();
    const prepared = await store.prepare(store.masked());
    expect(isSuccess(prepared)).toBe(true);
    if (isFail(prepared)) return;
    rmSync(dirname(path), { recursive: true, force: true });
    expect(isFail(store.commit(prepared.data))).toBe(true);
  });

  it('rejects a masked Actual password when serverURL changes', async () => {
    const { store } = makeStore(fakeImporterConfig({
      actual: {
        init: { dataDir: './data', password: 'old-actual', serverURL: 'https://actual.example:5006' },
        budget: { syncId: '11111111-1111-4111-8111-111111111111', password: 'old-budget' },
      },
    }));
    const next = store.masked();
    next.actual.init.serverURL = 'https://evil.example:5006';
    const report = store.validate(next);
    expect(report.some(r => r.status === 'fail' && r.message.includes('Destination changed'))).toBe(true);
    const prepared = await store.prepare(next);
    expect(isFail(prepared)).toBe(true);
    expect(isFail(prepared) && prepared.message).toContain('Destination changed');
  });

  it('rejects a masked budget password when syncId changes', async () => {
    const { store } = makeStore(fakeImporterConfig({
      actual: {
        init: { dataDir: './data', password: 'old-actual', serverURL: 'https://actual.example:5006' },
        budget: { syncId: '11111111-1111-4111-8111-111111111111', password: 'old-budget' },
      },
    }));
    const next = store.masked();
    next.actual.budget.syncId = '22222222-2222-4222-8222-222222222222';
    const prepared = await store.prepare(next);
    expect(isFail(prepared)).toBe(true);
    expect(isFail(prepared) && prepared.message).toContain('Destination changed');
  });

  it('saves a masked config when the destination is unchanged', async () => {
    const { store } = makeStore(fakeImporterConfig({
      actual: {
        init: { dataDir: './data', password: 'old-actual', serverURL: 'https://actual.example:5006' },
        budget: { syncId: '11111111-1111-4111-8111-111111111111', password: 'old-budget' },
      },
    }));
    const prepared = await store.prepare(store.masked());
    expect(isSuccess(prepared)).toBe(true);
  });

  it('sweeps the writer\'s abandoned staged files, including the old fixed names', () => {
    const { store, path } = makeStore();
    const twoHoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    const leftovers = [`${path}.tmp`, join(dirname(path), 'credentials.json.tmp')];
    for (const leftover of leftovers) {
      writeFileSync(leftover, '{}', { mode: 0o600 });
      utimesSync(leftover, twoHoursAgo, twoHoursAgo);
    }
    const swept = store.sweepStagedLeftovers();
    expect(isSuccess(swept) && swept.data.removedCount).toBe(2);
    expect(leftovers.filter((leftover) => existsSync(leftover))).toEqual([]);
  });
});
