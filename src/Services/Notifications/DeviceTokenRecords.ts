/**
 * The push-device registration as stored, and how a stored file is judged.
 *
 * <p>A registration names the app sign-in that made it and the portal
 * credentials it was made under, so the portal can drop it once either ends.
 * A bare token an older release stored is read as a registration bound to
 * neither, which the portal drops when it next reconciles. An entry in any
 * other shape is dropped, and the file is moved aside on the next write.
 */

import type { IStoreSnapshot } from '../../Storage/StoreTypes.js';
import UUID_PATTERN from '../../Utils/IdPatterns.js';

/** One registered phone. */
export interface IDeviceRecord {
  /** The Expo push token the importer sends to. */
  readonly token: string;
  /** The app sign-in that registered it, or null when no sign-in did. */
  readonly familyId: string | null;
  /** The portal credentials and auth mode it was registered under, as an HMAC. */
  readonly credentialTag: string;
  /** When it was registered, in epoch milliseconds. */
  readonly registeredAt: number;
}

/** The registrations as read, and whether the file holds only what the store writes. */
export interface ILoadedDevices {
  readonly records: IDeviceRecord[];
  readonly isIntact: boolean;
}

/** The record the registrations are stored under. */
export const TOKENS_RECORD = 'tokens';

/** A credential tag: a lowercase hex HMAC-SHA-256, or empty for an older release's token. */
const CREDENTIAL_TAG = /^(?:[0-9a-f]{64})?$/;

/** Every field a stored registration carries; typed so a new field must be listed. */
const RECORD_FIELDS: Readonly<Record<keyof IDeviceRecord, true>> = {
  token: true, familyId: true, credentialTag: true, registeredAt: true,
};

/** How many fields a stored registration carries. */
const FIELD_COUNT = Object.keys(RECORD_FIELDS).length;

/**
 * Whether a value is a string matching a pattern.
 * @param value - Parsed value of unknown type.
 * @param pattern - Anchored pattern the string must match.
 * @returns True when the value is a matching string.
 */
function matches(value: unknown, pattern: RegExp): boolean {
  return typeof value === 'string' && pattern.test(value);
}

/**
 * Whether a parsed entry carries exactly the fields the store writes.
 * @param record - Parsed entry indexed as unknown values.
 * @returns True when every field is present and no other is.
 */
function hasExactFields(record: object): boolean {
  const keys = Object.keys(record);
  return keys.length === FIELD_COUNT && keys.every((key) => Object.hasOwn(RECORD_FIELDS, key));
}

/**
 * Narrows an untrusted parsed entry to a well-formed registration.
 * @param value - One parsed list entry of unknown shape.
 * @returns True when the entry has the full registration shape.
 */
function isDeviceRecord(value: unknown): value is IDeviceRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return hasExactFields(record) && typeof record.token === 'string'
    && (record.familyId === null || matches(record.familyId, UUID_PATTERN))
    && matches(record.credentialTag, CREDENTIAL_TAG) && Number.isFinite(record.registeredAt);
}

/**
 * Reads one stored entry as registrations.
 * @param entry - One parsed list entry of unknown shape.
 * @returns The registration it holds, or none when it is in no shape the store reads.
 */
function toRecords(entry: unknown): IDeviceRecord[] {
  if (typeof entry === 'string') {
    return [{ token: entry, familyId: null, credentialTag: '', registeredAt: 0 }];
  }
  if (!isDeviceRecord(entry)) return [];
  const { token, familyId, credentialTag, registeredAt } = entry;
  return [{ token, familyId, credentialTag, registeredAt }];
}

/**
 * Reports whether a snapshot holds exactly what the store writes.
 *
 * <p>An absent file is intact: there is nothing to preserve, so the next
 * write does not look for something to move aside. A bare token an older
 * release wrote counts as well formed, so upgrading never moves a file aside.
 * @param snapshot - The store's snapshot.
 * @param kept - The registrations kept from it.
 * @returns True when the file is absent, or holds only well-formed entries.
 */
function isIntactSnapshot(snapshot: IStoreSnapshot, kept: readonly IDeviceRecord[]): boolean {
  if (snapshot.state !== 'healthy') return snapshot.state === 'absent';
  const stored = snapshot.records[TOKENS_RECORD];
  const isOnlyRecord = Object.keys(snapshot.records).length === 1;
  return isOnlyRecord && Array.isArray(stored) && stored.length === kept.length;
}

/**
 * Reads the registrations out of a snapshot and judges the file.
 * @param snapshot - The store's snapshot.
 * @returns The well-formed registrations, and whether the file is intact.
 */
export default function loadDevices(snapshot: IStoreSnapshot): ILoadedDevices {
  const stored: unknown = snapshot.records[TOKENS_RECORD];
  const list: unknown[] = Array.isArray(stored) ? stored : [];
  const records = list.flatMap((entry) => toRecords(entry));
  return { records, isIntact: isIntactSnapshot(snapshot, records) };
}

/**
 * Says why a snapshot cannot stand for the registered devices: the file is
 * damaged, or its tokens entry is not a list, so either would read as none.
 * An absent entry holds none, and a list with some unusable entries still
 * holds the usable ones.
 * @param snapshot - The store's snapshot.
 * @returns Why it cannot, or an empty string when it can.
 */
export function listDamage(snapshot: IStoreSnapshot): string {
  if (snapshot.state === 'damaged') return snapshot.summary;
  const stored: unknown = snapshot.records[TOKENS_RECORD];
  if (stored === undefined || Array.isArray(stored)) return '';
  return `The ${TOKENS_RECORD} entry is not a list`;
}
