/**
 * Pure config mutation + masking helpers for the portal API. Adding/removing
 * banks and targets are immutable transforms; masking redacts secrets for the
 * GET response so credentials never leave the box in plaintext.
 */

import { deriveChannelListKeys } from '../Config/ConfigManifest.js';
import SECRET_KEYS from '../Config/SecretKeys.js';
import { actualShapeProblem } from '../Config/Validators/ConfigShape.js';
import { fail, type IValidationResult } from '../Config/Validators/ValidationResult.js';
import { isJsonObject } from '../Config/Validators/ValueKind.js';
import type { IBankConfig, IBankTarget, IImporterConfig } from '../Types/Index.js';
import { hashPasswordAsync, isEncodedHash } from './PortalPassword.js';

export const MASK = '********';

/**
 * Restores a single masked value from its previous value. The MASK sentinel is
 * only honoured on secret leaves, so a literal `'********'` typed into a normal
 * field persists and a freshly entered secret matching the sentinel is not
 * silently replaced by the stored value.
 * @param next - Incoming (possibly masked) value from the UI.
 * @param prev - Previous stored value to restore from.
 * @param isSecret - Whether the value sits at a known secret key.
 * @returns next with masked secrets replaced by prev's values.
 */
function restoreMaskedValue(next: unknown, prev: unknown, isSecret = false): unknown {
  if (isSecret && next === MASK) return prev;
  if (Array.isArray(next)) {
    const prevArr = Array.isArray(prev) ? prev : [];
    return next.map((v, i) => restoreMaskedValue(v, prevArr[i], isSecret));
  }
  if (!next || typeof next !== 'object') return next;
  const before = (prev ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    const isSecretKey = SECRET_KEYS.includes(k);
    out[k] = restoreMaskedValue(v, before[k], isSecretKey);
  }
  return out;
}

/**
 * Restores masked secrets in an incoming value from the previous values, so a
 * round-tripped MASK never overwrites a real secret. Only secret-keyed leaves
 * treat the MASK sentinel specially (via the internal `restoreMaskedValue`).
 * @param next - Incoming (possibly masked) value from the UI.
 * @param prev - Previous stored value to restore from.
 * @returns next with MASK secrets replaced by prev's values.
 */
export function restoreMasked<T>(next: T, prev: unknown): T {
  return restoreMaskedValue(next, prev) as T;
}

/**
 * Clears changed-destination masks and returns the destination errors.
 * @param config - Mutable config copy.
 * @param isUrlChanged - Whether the Actual server URL changed.
 * @param isSyncChanged - Whether the budget sync ID changed.
 * @returns Destination-change validation errors.
 */
function clearDestinationMasks(
  config: IImporterConfig, isUrlChanged: boolean, isSyncChanged: boolean,
): IValidationResult[] {
  const errors: IValidationResult[] = [];
  if (isUrlChanged && config.actual.init.password === MASK) {
    config.actual.init.password = '';
    const error = fail('actual.init.password', 'Destination changed — re-enter the Actual server password');
    errors.push(error);
  }
  if ((isUrlChanged || isSyncChanged) && config.actual.budget.password === MASK) {
    config.actual.budget.password = null;
    const error = fail('actual.budget.password', 'Destination changed — re-enter the budget password');
    errors.push(error);
  }
  return errors;
}

/**
 * Normalises a stored destination value for exact comparison.
 * @param value - Stored destination value, possibly missing.
 * @returns Trimmed text, or empty for a missing/non-string value.
 */
function destinationOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Clears a masked Telegram bot token when the chat destination changed.
 * @param config - Mutable config copy.
 * @param prev - Stored config that supplied the mask.
 * @returns The destination error, or false when unchanged.
 */
function clearTelegramMask(
  config: IImporterConfig, prev: IImporterConfig,
): IValidationResult | false {
  const nextTg = config.notifications?.telegram;
  const prevTg = prev.notifications?.telegram;
  if (nextTg?.botToken === MASK && prevTg?.chatId !== nextTg.chatId) {
    nextTg.botToken = '';
    return fail('telegram.botToken', 'Telegram chat changed — re-enter the bot token');
  }
  return false;
}

/**
 * Clears the Actual and budget password masks whose destination changed.
 * @param config - Mutable config copy whose actual block holds `init` and `budget` objects.
 * @param prev - Stored config that supplied the masks.
 * @returns Destination-change validation errors.
 */
function clearActualMasks(config: IImporterConfig, prev: IImporterConfig): IValidationResult[] {
  const prevActual = prev.actual as {
    init?: { serverURL?: unknown };
    budget?: { syncId?: unknown };
  } | undefined;
  const prevUrl = destinationOf(prevActual?.init?.serverURL);
  const nextUrl = destinationOf(config.actual.init.serverURL);
  const prevSync = destinationOf(prevActual?.budget?.syncId);
  const nextSync = destinationOf(config.actual.budget.syncId);
  return clearDestinationMasks(config, prevUrl !== nextUrl, prevSync !== nextSync);
}

/**
 * Binds masked Actual/budget/Telegram secrets to their destination. An
 * incoming actual block of the wrong shape is left for the validators to
 * refuse; the Telegram mask is still checked.
 * @param next - Incoming config with possible MASK values.
 * @param prev - Stored config that supplied the mask.
 * @returns The config with changed-destination masks cleared and any errors.
 */
export function bindMaskedDestinations(
  next: IImporterConfig, prev: IImporterConfig,
): { config: IImporterConfig; errors: IValidationResult[] } {
  const config = structuredClone(next);
  const isActualReadable = actualShapeProblem(config.actual) === false;
  const errors = isActualReadable ? clearActualMasks(config, prev) : [];
  const telegramError = clearTelegramMask(config, prev);
  if (telegramError) errors.push(telegramError);
  return { config, errors };
}

/**
 * Hashes a freshly-typed plaintext portal password. The UI password field
 * accepts a plaintext value; when it is not already an encoded scrypt hash and
 * carries a non-blank value, it is hashed here on save so password/`both` auth
 * works without the user pre-computing a hash. A blank or whitespace-only entry
 * is left untouched so the auth gate rejects it instead of minting a valid hash
 * for an effectively empty password. An untouched field arrives as the MASK and
 * has already been restored to the stored hash by {@link restoreMasked}. A
 * value that is not text is left for the validators to refuse.
 * @param config - Config whose `portal.passwordHash` may be plaintext.
 * @returns A new config with `portal.passwordHash` encoded when applicable.
 */
export async function hashPlainPortalPassword(config: IImporterConfig): Promise<IImporterConfig> {
  const { portal } = config;
  const value: unknown = portal?.passwordHash;
  if (!portal || typeof value !== 'string' || !value.trim() || isEncodedHash(value)) return config;
  return { ...config, portal: { ...portal, passwordHash: await hashPasswordAsync(value) } };
}

/**
 * Whether a leaf value at a secret-named key should be masked. Covers non-empty
 * strings and any number, so a hand-edited numeric identifier (e.g. a bare
 * `card6Digits: 123456`) is redacted instead of leaking unmasked to the browser.
 * @param value - Leaf value found at a secret key.
 * @returns True when the value is a real secret worth masking.
 */
function isMaskableSecret(value: unknown): boolean {
  if (typeof value === 'number') return true;
  return typeof value === 'string' && value.length > 0;
}

/**
 * Recursively replaces secret-keyed values with a mask sentinel. Both string and
 * numeric leaves at secret keys are masked (see `isMaskableSecret`).
 * @param value - Any config sub-tree.
 * @returns A masked deep copy (objects/arrays recursed; primitives passed through).
 */
export function maskSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map(maskSecrets) as unknown as T;
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEYS.includes(k) && isMaskableSecret(v) ? MASK : maskSecrets(v);
  }
  return out as T;
}

/**
 * Cleans a raw account list to non-empty trimmed strings, preserving the 'all'
 * sentinel: an empty result, or any entry equal to 'all' (case-insensitive),
 * collapses to 'all' so an already-typed "all accounts" target is never rewritten
 * into a literal account filter.
 * @param items - Candidate account entries.
 * @returns A non-empty string list, or the 'all' sentinel.
 */
function cleanAccountList(items: readonly unknown[]): string[] | 'all' {
  const cleaned = items
    .filter((a): a is string => typeof a === 'string' && a.trim() !== '')
    .map(a => a.trim());
  if (cleaned.length === 0) return 'all';
  return cleaned.some(account => account.toLowerCase() === 'all') ? 'all' : cleaned;
}

/**
 * Coerces a raw `accounts` value (the UI sends a string) into the importer's
 * `string[] | 'all'` shape: the 'all' sentinel, or a comma/space-separated list
 * split into trimmed account numbers. Empty input falls back to 'all'.
 * @param value - Raw accounts value from the UI (string or already-typed).
 * @returns The normalized accounts value.
 */
export function coerceAccounts(value: unknown): string[] | 'all' {
  if (Array.isArray(value)) return cleanAccountList(value);
  if (typeof value !== 'string') return 'all';
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'all') return 'all';
  const parts = trimmed.split(/[\s,]+/);
  return cleanAccountList(parts);
}

/**
 * Normalizes one target's `accounts` field. A target that is not an object is
 * left for the validators to refuse.
 * @param target - The target; external JSON, so it may not be an object.
 * @returns A new target with coerced accounts, or the value as it was.
 */
function coerceTarget(target: unknown): unknown {
  if (!isJsonObject(target)) return target;
  return { ...target, accounts: coerceAccounts(target.accounts) };
}

/**
 * Normalizes every target's `accounts` field within a single bank. A bank
 * entry that is not an object, or targets that are not a list, are left for
 * the validators to refuse.
 * @param bank - Bank config whose targets to normalize; external JSON, so it may be malformed.
 * @returns A new bank config with coerced target accounts.
 */
function coerceBankTargets(bank: IBankConfig): IBankConfig {
  if (!isJsonObject(bank) || !Array.isArray(bank.targets)) return bank;
  const targets = bank.targets.map((target: unknown) => coerceTarget(target)) as IBankTarget[];
  return { ...bank, targets };
}

/**
 * Normalizes every bank target's `accounts` field to `string[] | 'all'` before
 * validation/persistence, so a UI string never reaches the strict loader. A
 * banks value that is not an object is left for the validators to refuse.
 * @param config - Config whose bank targets to normalize.
 * @returns A new config with coerced target accounts.
 */
export function coerceTargetAccounts(config: IImporterConfig): IImporterConfig {
  if (!isJsonObject(config.banks)) return config;
  const entries = Object.entries(config.banks).map(
    ([name, bank]) => [name, coerceBankTargets(bank)] as const,
  );
  return { ...config, banks: Object.fromEntries(entries) };
}

/** Top-level optional sections the portal may materialize empty on navigation. */
const OPTIONAL_SECTION_KEYS: ReadonlySet<string> = new Set([
  'notifications', 'spendingWatch', 'categorization',
]);

/**
 * Whether a top-level optional section arrived "empty" — an empty array or a
 * plain object with no own keys — i.e. a section the portal eagerly created on
 * navigation but the user never filled in.
 * @param value - A top-level optional-section value.
 * @returns True when the value is an empty array or empty object.
 */
function isEmptySection(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (value !== null && typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

/**
 * Drops top-level optional sections (notifications, spendingWatch,
 * categorization) that arrived empty, so a block the UI materialized on
 * navigation but the user never filled in is neither validated nor persisted
 * as a meaningless empty block. Required sections are never touched.
 * @param config - Shaped candidate config.
 * @returns A new config without empty optional sections.
 */
export function pruneEmptyOptionalSections(config: IImporterConfig): IImporterConfig {
  const kept = Object.entries(config).filter(
    ([key, value]) => !(OPTIONAL_SECTION_KEYS.has(key) && isEmptySection(value)),
  );
  return Object.fromEntries(kept) as unknown as IImporterConfig;
}

/**
 * Notification channel groups the portal may materialize empty on navigation,
 * each with the list fields it renders inside them. Derived from the manifest,
 * so a new channel or list field is recognised without a second edit here.
 */
const CHANNEL_LIST_KEYS = deriveChannelListKeys();

/**
 * Tells whether one channel field is a list the portal created when it
 * rendered the channel and the user left empty.
 * @param field - The field's key and value.
 * @param listKeys - The list fields the portal renders for the channel.
 * @returns True for an empty list under one of the channel's list keys.
 */
function isEmptyListArtifact(
  field: readonly [string, unknown],
  listKeys: ReadonlySet<string>,
): boolean {
  const [key, value] = field;
  return listKeys.has(key) && Array.isArray(value) && value.length === 0;
}

/**
 * Tells whether a notifications field is a channel group that holds nothing
 * the user entered: it is empty, or its only fields are the empty lists the
 * portal creates when it renders that channel (`telegram.allowedUserIds: []`).
 * Any other value, even a malformed one such as `allowedUserIds: {}` or an
 * empty list the channel never renders, is input the validator must see.
 * @param channel - The notifications field's key.
 * @param value - The field's value.
 * @returns True when the field is a channel group left as a navigation artifact.
 */
function isUntouchedChannel(channel: string, value: unknown): boolean {
  const listKeys = CHANNEL_LIST_KEYS.get(channel);
  if (listKeys === undefined) return false;
  if (isEmptySection(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).every((field) => isEmptyListArtifact(field, listKeys));
}

/**
 * Drops empty notification channel groups (telegram, webhook) that the portal
 * materialized on navigation but the user left blank, so one configured channel
 * is never blocked by an untouched empty sibling ("Webhook url is required…")
 * nor persisted as a meaningless empty block. The notifications block itself is
 * left intact (its `enabled` flag and any real channel survive).
 * @param config - Shaped candidate config.
 * @returns A new config with empty notification channel groups removed.
 */
export function pruneEmptyNotificationChannels(config: IImporterConfig): IImporterConfig {
  const notifications = config.notifications;
  if (notifications == null || typeof notifications !== 'object') return config;
  const kept = Object.entries(notifications).filter(
    ([key, value]) => !isUntouchedChannel(key, value),
  );
  return { ...config, notifications: Object.fromEntries(kept) } as unknown as IImporterConfig;
}

/**
 * Adds or replaces a bank entry, returning a new config.
 * @param config - Current config.
 * @param name - Bank id key.
 * @param bank - Bank config to set.
 * @returns New config with the bank applied.
 */
export function addBank(config: IImporterConfig, name: string, bank: IBankConfig): IImporterConfig {
  return { ...config, banks: { ...config.banks, [name]: bank } };
}

/**
 * Removes a bank entry, returning a new config. A banks value that is not an
 * object is left for the validators to refuse.
 * @param config - Current config.
 * @param name - Bank id key to remove.
 * @returns New config without the bank.
 */
export function removeBank(config: IImporterConfig, name: string): IImporterConfig {
  if (!isJsonObject(config.banks)) return config;
  const kept = Object.entries(config.banks).filter(([key]) => key !== name);
  const banks = Object.fromEntries(kept);
  return { ...config, banks };
}
