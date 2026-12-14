import { describe, expect, it } from 'vitest';

import { NOTIFICATIONS_SECTION } from '../../src/Config/Manifest/AlertManifest.js';
import type { IBankConfig, IBankTarget, IImporterConfig } from '../../src/Types/Index.js';
import {
  addBank, bindMaskedDestinations, coerceAccounts, coerceTargetAccounts, hashPlainPortalPassword,
  maskSecrets, pruneEmptyNotificationChannels, pruneEmptyOptionalSections, removeBank, restoreMasked,
} from '../../src/Portal/ConfigMutations.js';
import { hashPassword, isEncodedHash, verifyPassword } from '../../src/Portal/PortalPassword.js';
import { fakeBankConfig, fakeBankTarget, fakeImporterConfig, fakeTelegramConfig } from '../helpers/factories.js';

const MASK = '********';

/**
 * Builds every notification group the manifest declares, shaped the way the
 * portal leaves it when the user opens the page and types nothing: the group
 * as an object and each of its list fields as an empty list.
 * @returns Pairs of group key and the untouched group value.
 */
function untouchedNotificationGroups(): [string, Record<string, unknown[]>][] {
  const groups = (NOTIFICATIONS_SECTION.fields ?? []).filter((field) => field.kind === 'group');
  return groups.map((group) => {
    const lists = (group.fields ?? []).filter((field) => field.kind === 'list');
    return [group.key, Object.fromEntries(lists.map((list) => [list.key, []]))];
  });
}

describe('ConfigMutations', () => {
  describe('maskSecrets', () => {
    it('masks secret-keyed strings while keeping other fields', () => {
      const config = fakeImporterConfig({ banks: { discount: fakeBankConfig({ id: '12345', password: 'topsecret', daysBack: 30 }) } });
      const masked = maskSecrets(config);
      expect(masked.banks.discount.password).toBe(MASK);
      expect(masked.banks.discount.id).toBe(MASK);
      expect(masked.banks.discount.daysBack).toBe(30);
    });

    it('passes primitives and empty secrets through untouched', () => {
      expect(maskSecrets(42)).toBe(42);
      expect(maskSecrets({ password: '' })).toEqual({ password: '' });
    });

    it('masks notification botToken and webhook url', () => {
      const config = fakeImporterConfig({
        notifications: { enabled: true, telegram: fakeTelegramConfig({ botToken: 'bt' }), webhook: { url: 'https://hook' } },
      });
      const masked = maskSecrets(config);
      expect(masked.notifications?.telegram?.botToken).toBe(MASK);
      expect(masked.notifications?.webhook?.url).toBe(MASK);
    });

    it('masks a numeric value at a secret key (e.g. a hand-edited numeric password)', () => {
      const config = fakeImporterConfig({ banks: { discount: fakeBankConfig({ password: 123456 as unknown as string, daysBack: 30 }) } });
      const masked = maskSecrets(config);
      expect(masked.banks.discount.password).toBe(MASK);
      expect(masked.banks.discount.daysBack).toBe(30);
    });
  });

  describe('restoreMasked', () => {
    it('replaces MASK values with the previous secret', () => {
      const restored = restoreMasked({ password: MASK, id: '999' }, { password: 'real', id: '111' });
      expect(restored).toEqual({ password: 'real', id: '999' });
    });

    it('returns primitives unchanged', () => {
      expect(restoreMasked('plain', undefined)).toBe('plain');
    });

    it('restores masked secrets nested inside array items', () => {
      const next = { items: [{ password: MASK, id: '1' }, { password: 'typed', id: '2' }] };
      const prev = { items: [{ password: 'old-secret', id: '1' }, { password: 'x', id: '2' }] };
      const restored = restoreMasked(next, prev);
      expect(restored.items[0].password).toBe('old-secret');
      expect(restored.items[1].password).toBe('typed');
    });
  });

  describe('bindMaskedDestinations', () => {
    const prev = fakeImporterConfig({
      actual: {
        init: { dataDir: './data', password: 'old-actual', serverURL: 'https://actual.example:5006' },
        budget: { syncId: '11111111-1111-4111-8111-111111111111', password: 'old-budget' },
      },
    });

    it('clears both masked passwords when the serverURL changes', () => {
      const next = structuredClone(prev);
      next.actual.init.password = MASK;
      next.actual.budget.password = MASK;
      next.actual.init.serverURL = 'https://evil.example:5006';
      const { config, errors } = bindMaskedDestinations(next, prev);
      expect(config.actual.init.password).toBe('');
      expect(config.actual.budget.password).toBeNull();
      expect(errors).toHaveLength(2);
    });

    it('clears only the budget password when syncId changes', () => {
      const next = structuredClone(prev);
      next.actual.init.password = MASK;
      next.actual.budget.password = MASK;
      next.actual.budget.syncId = '22222222-2222-4222-8222-222222222222';
      const { config, errors } = bindMaskedDestinations(next, prev);
      expect(config.actual.init.password).toBe(MASK);
      expect(config.actual.budget.password).toBeNull();
      expect(errors).toHaveLength(1);
    });

    it('treats port, scheme, userinfo, trailing slash and case changes as changed', () => {
      for (const url of [
        'https://actual.example:5007',
        'http://actual.example:5006',
        'https://user@actual.example:5006',
        'https://actual.example:5006/',
        'https://ACTUAL.example:5006',
      ]) {
        const next = structuredClone(prev);
        next.actual.init.password = MASK;
        next.actual.init.serverURL = url;
        const { errors } = bindMaskedDestinations(next, prev);
        expect(errors.some(e => e.check === 'actual.init.password')).toBe(true);
      }
    });

    it('clears a masked Telegram bot token when chatId changes', () => {
      const prevTg = fakeImporterConfig({
        notifications: { enabled: true, telegram: fakeTelegramConfig({ botToken: 'old-token', chatId: '-1001' }) },
      });
      const next = structuredClone(prevTg);
      next.notifications!.telegram!.botToken = MASK;
      next.notifications!.telegram!.chatId = '-1002';
      const { config, errors } = bindMaskedDestinations(next, prevTg);
      expect(config.notifications?.telegram?.botToken).toBe('');
      expect(errors.some(e => e.check === 'telegram.botToken')).toBe(true);
    });

    it('treats a missing stored destination as changed without throwing', () => {
      const prevBroken = fakeImporterConfig();
      (prevBroken.actual.init as { serverURL?: string }).serverURL = undefined;
      const next = structuredClone(prevBroken);
      next.actual.init.serverURL = 'https://new.example:5006';
      next.actual.init.password = MASK;
      expect(() => bindMaskedDestinations(next, prevBroken)).not.toThrow();
      const { errors } = bindMaskedDestinations(next, prevBroken);
      expect(errors.some(e => e.check === 'actual.init.password')).toBe(true);
    });

    it('treats a missing stored actual block as changed without throwing', () => {
      const prevBroken = fakeImporterConfig();
      (prevBroken as { actual?: unknown }).actual = undefined;
      const next = fakeImporterConfig();
      next.actual.init.serverURL = 'https://new.example:5006';
      next.actual.init.password = MASK;
      expect(() => bindMaskedDestinations(next, prevBroken)).not.toThrow();
      const { errors } = bindMaskedDestinations(next, prevBroken);
      expect(errors.some(e => e.check === 'actual.init.password')).toBe(true);
    });

    it.each([null, 'x', { init: null, budget: null }])(
      'leaves a malformed incoming actual block %j for the validators and still checks the Telegram mask',
      (actual) => {
        const prevTg = fakeImporterConfig({
          notifications: { enabled: true, telegram: fakeTelegramConfig({ botToken: 'old-token', chatId: '-1001' }) },
        });
        const next = { ...structuredClone(prevTg), actual } as unknown as IImporterConfig;
        next.notifications!.telegram!.botToken = MASK;
        next.notifications!.telegram!.chatId = '-1002';
        const { config, errors } = bindMaskedDestinations(next, prevTg);
        expect(config.actual).toEqual(actual);
        expect(errors.map((error) => error.check)).toEqual(['telegram.botToken']);
      },
    );

    it('restores a masked Telegram bot token when chatId is unchanged', () => {
      const prevTg = fakeImporterConfig({
        notifications: { enabled: true, telegram: fakeTelegramConfig({ botToken: 'old-token', chatId: '-1001' }) },
      });
      const next = structuredClone(prevTg);
      next.notifications!.telegram!.botToken = MASK;
      const { errors } = bindMaskedDestinations(next, prevTg);
      expect(errors).toHaveLength(0);
    });

    it('restores masks when only surrounding whitespace differs', () => {
      const next = structuredClone(prev);
      next.actual.init.password = MASK;
      next.actual.init.serverURL = '  https://actual.example:5006  ';
      const { errors } = bindMaskedDestinations(next, prev);
      expect(errors).toHaveLength(0);
    });
  });

  describe('hashPlainPortalPassword', () => {
    it('hashes a freshly-typed plaintext portal password so login works', async () => {
      const config = fakeImporterConfig({ portal: { enabled: true, passwordHash: 'Sergienko-Portal-9182' } });
      const out = await hashPlainPortalPassword(config);
      expect(out.portal?.passwordHash).toMatch(/^scrypt\$/);
      expect(await verifyPassword('Sergienko-Portal-9182', out.portal?.passwordHash ?? '')).toBe(true);
    });

    it('leaves an already-encoded scrypt hash untouched', async () => {
      const stored = hashPassword('Already-Hashed-7766');
      const config = fakeImporterConfig({ portal: { enabled: true, passwordHash: stored } });
      expect((await hashPlainPortalPassword(config)).portal?.passwordHash).toBe(stored);
    });

    it('hashes a plaintext that merely starts with scrypt$ but is not a real hash', async () => {
      const config = fakeImporterConfig({ portal: { enabled: true, passwordHash: 'scrypt$fake' } });
      const out = await hashPlainPortalPassword(config);
      expect(out.portal?.passwordHash).not.toBe('scrypt$fake');
      expect(await verifyPassword('scrypt$fake', out.portal?.passwordHash ?? '')).toBe(true);
    });

    it('leaves empty or absent passwords untouched', async () => {
      const empty = fakeImporterConfig({ portal: { enabled: true, passwordHash: '' } });
      expect((await hashPlainPortalPassword(empty)).portal?.passwordHash).toBe('');
      const none = fakeImporterConfig({ portal: { enabled: true } });
      expect((await hashPlainPortalPassword(none)).portal?.passwordHash).toBeUndefined();
    });

    it('leaves a whitespace-only password unhashed so the auth gate rejects it', async () => {
      const blank = fakeImporterConfig({ portal: { enabled: true, passwordHash: '   ' } });
      const out = await hashPlainPortalPassword(blank);
      expect(out.portal?.passwordHash).toBe('   ');
      expect(isEncodedHash(out.portal?.passwordHash ?? '')).toBe(false);
    });

    it('leaves a password that is not text for the validators to refuse', async () => {
      const config = fakeImporterConfig({
        portal: { enabled: true, passwordHash: 5 },
      } as unknown as Partial<IImporterConfig>);
      expect(await hashPlainPortalPassword(config)).toBe(config);
    });

    it('returns the same config when there is no portal block', async () => {
      const config = fakeImporterConfig();
      expect(await hashPlainPortalPassword(config)).toBe(config);
    });
  });

  describe('addBank / removeBank', () => {
    const base: IImporterConfig = fakeImporterConfig({ banks: { discount: fakeBankConfig() } });

    it('adds a bank immutably', () => {
      const next = addBank(base, 'leumi', fakeBankConfig());
      expect(Object.keys(next.banks)).toContain('leumi');
      expect(Object.keys(base.banks)).not.toContain('leumi');
    });

    it('removes a bank', () => {
      const next = removeBank(addBank(base, 'leumi', fakeBankConfig()), 'discount');
      expect(Object.keys(next.banks)).toEqual(['leumi']);
    });

    it.each([[undefined], [null], ['x'], [[]]])('leaves a malformed banks value %j for the validators to refuse', (banks) => {
      const config = { ...fakeImporterConfig(), banks } as unknown as IImporterConfig;
      expect(removeBank(config, 'discount')).toBe(config);
    });
  });

  describe('coerceAccounts', () => {
    it('keeps the "all" sentinel for empty, whitespace and "all" input', () => {
      expect(coerceAccounts('all')).toBe('all');
      expect(coerceAccounts('ALL')).toBe('all');
      expect(coerceAccounts('')).toBe('all');
      expect(coerceAccounts('   ')).toBe('all');
    });

    it('splits a comma/space-separated string into trimmed account numbers', () => {
      expect(coerceAccounts('123, 456 ,789')).toEqual(['123', '456', '789']);
      expect(coerceAccounts('123 456')).toEqual(['123', '456']);
    });

    it('cleans existing arrays and falls back to "all" when empty', () => {
      expect(coerceAccounts([' 12 ', '', '34'])).toEqual(['12', '34']);
      expect(coerceAccounts([])).toBe('all');
      expect(coerceAccounts(42)).toBe('all');
    });

    it('preserves the "all" sentinel when it is present inside an array input', () => {
      expect(coerceAccounts(['all'])).toBe('all');
      expect(coerceAccounts(['ALL'])).toBe('all');
      expect(coerceAccounts([' all '])).toBe('all');
      expect(coerceAccounts(['all', '123'])).toBe('all');
    });
  });

  describe('coerceTargetAccounts', () => {
    it('normalizes every bank target accounts field to string[] | "all"', () => {
      const config = fakeImporterConfig({
        banks: {
          discount: fakeBankConfig({
            targets: [
              fakeBankTarget({ accounts: '123,456' as unknown as string[] }),
              fakeBankTarget({ accounts: '' as unknown as 'all' }),
            ],
          }),
        },
      });
      const out = coerceTargetAccounts(config);
      expect(out.banks.discount.targets?.[0].accounts).toEqual(['123', '456']);
      expect(out.banks.discount.targets?.[1].accounts).toBe('all');
    });

    it('leaves banks without targets untouched', () => {
      const config = fakeImporterConfig({ banks: { discount: fakeBankConfig({ targets: undefined }) } });
      const out = coerceTargetAccounts(config);
      expect(out.banks.discount.targets).toBeUndefined();
    });

    it.each([[undefined], [null], ['x'], [[]]])('leaves a malformed banks value %j for the validators to refuse', (banks) => {
      const config = { ...fakeImporterConfig(), banks } as unknown as IImporterConfig;
      expect(coerceTargetAccounts(config)).toBe(config);
    });

    it.each([[null], ['x'], [[]]])('leaves a malformed bank entry %j as it is', (entry) => {
      const config = { ...fakeImporterConfig(), banks: { discount: entry } } as unknown as IImporterConfig;
      expect(coerceTargetAccounts(config).banks.discount).toEqual(entry);
    });

    it.each([{}, 'x', 5])('leaves targets that are not a list (%j) as they are', (targets) => {
      const bank = { ...fakeBankConfig(), targets } as unknown as IBankConfig;
      const config = fakeImporterConfig({ banks: { discount: bank } });
      expect(coerceTargetAccounts(config).banks.discount.targets).toEqual(targets);
    });

    it('leaves targets that are not objects as they are and still coerces the rest', () => {
      const targets = [null, 'x', [], fakeBankTarget({ accounts: '1,2' as unknown as string[] })];
      const bank = { ...fakeBankConfig(), targets } as unknown as IBankConfig;
      const out = coerceTargetAccounts(fakeImporterConfig({ banks: { discount: bank } }));
      const coerced = out.banks.discount.targets as unknown[];
      expect(coerced.slice(0, 3)).toEqual([null, 'x', []]);
      expect((coerced[3] as IBankTarget).accounts).toEqual(['1', '2']);
    });
  });

  describe('pruneEmptyOptionalSections', () => {
    it('drops empty notifications and spendingWatch but keeps required banks', () => {
      const base = fakeImporterConfig();
      const withEmpties = { ...base, notifications: {}, spendingWatch: [] } as unknown as IImporterConfig;
      const pruned = pruneEmptyOptionalSections(withEmpties);
      expect('notifications' in pruned).toBe(false);
      expect('spendingWatch' in pruned).toBe(false);
      expect(pruned.banks).toEqual(base.banks);
    });

    it('drops an empty categorization block the UI materialized on navigation', () => {
      const withEmpty = { ...fakeImporterConfig(), categorization: {} } as unknown as IImporterConfig;
      expect('categorization' in pruneEmptyOptionalSections(withEmpty)).toBe(false);
    });

    it('keeps a categorization block that has a mode', () => {
      const withMode = { ...fakeImporterConfig(), categorization: { mode: 'none' } } as unknown as IImporterConfig;
      expect(pruneEmptyOptionalSections(withMode).categorization).toEqual({ mode: 'none' });
    });
  });

  describe('pruneEmptyNotificationChannels', () => {
    it('drops an empty webhook sibling but keeps a configured telegram channel', () => {
      const base = fakeImporterConfig();
      const withEmptySibling = {
        ...base,
        notifications: { enabled: true, telegram: fakeTelegramConfig(), webhook: {} },
      } as unknown as IImporterConfig;
      const pruned = pruneEmptyNotificationChannels(withEmptySibling);
      expect('webhook' in (pruned.notifications ?? {})).toBe(false);
      expect(pruned.notifications?.telegram).toEqual(withEmptySibling.notifications?.telegram);
      expect(pruned.notifications?.enabled).toBe(true);
    });

    it('empties both channels so a top-level prune can drop the whole block (dead-key fix)', () => {
      const base = fakeImporterConfig();
      const materialized = {
        ...base,
        notifications: { telegram: {}, webhook: {} },
      } as unknown as IImporterConfig;
      const pruned = pruneEmptyOptionalSections(pruneEmptyNotificationChannels(materialized));
      expect('notifications' in pruned).toBe(false);
    });

    it('drops a telegram group holding only the empty allowedUserIds list the UI materializes', () => {
      const base = fakeImporterConfig();
      const webhook = { url: 'https://example.com/hook' };
      const materialized = {
        ...base,
        notifications: { enabled: true, telegram: { allowedUserIds: [] }, webhook },
      } as unknown as IImporterConfig;
      const pruned = pruneEmptyNotificationChannels(materialized);
      expect('telegram' in (pruned.notifications ?? {})).toBe(false);
      expect(pruned.notifications?.webhook).toEqual(webhook);
    });

    it.each(untouchedNotificationGroups())(
      'drops the %s group the portal renders and the user leaves blank',
      (key, group) => {
        const base = fakeImporterConfig();
        const config = { ...base, notifications: { enabled: true, [key]: group } } as unknown as IImporterConfig;
        expect(pruneEmptyNotificationChannels(config).notifications).toEqual({ enabled: true });
      },
    );

    it('keeps a telegram group once the user has listed a user id', () => {
      const base = fakeImporterConfig();
      const telegram = { allowedUserIds: ['111111'] };
      const listed = { ...base, notifications: { enabled: true, telegram } } as unknown as IImporterConfig;
      expect(pruneEmptyNotificationChannels(listed).notifications?.telegram).toEqual(telegram);
    });

    it.each([
      ['a malformed allowedUserIds', { allowedUserIds: {} }],
      ['an empty list under a key the portal renders as text', { botToken: [] }],
    ])('keeps a telegram group holding %s, so the validator sees it', (_name, telegram) => {
      const base = fakeImporterConfig();
      const config = { ...base, notifications: { enabled: false, telegram } } as unknown as IImporterConfig;
      expect(pruneEmptyNotificationChannels(config).notifications?.telegram).toEqual(telegram);
    });

    it('keeps a webhook group holding allowedUserIds, a field only telegram renders', () => {
      const base = fakeImporterConfig();
      const webhook = { allowedUserIds: [] };
      const config = { ...base, notifications: { enabled: false, webhook } } as unknown as IImporterConfig;
      expect(pruneEmptyNotificationChannels(config).notifications?.webhook).toEqual(webhook);
    });

    it('leaves a config without notifications untouched', () => {
      const base = fakeImporterConfig();
      expect(pruneEmptyNotificationChannels(base)).toEqual(base);
    });
  });
});
