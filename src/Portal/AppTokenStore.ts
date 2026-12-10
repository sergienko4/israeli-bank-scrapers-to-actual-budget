/**
 * File-backed registry of mobile-app refresh tokens.
 *
 * Only the SHA-256 hash of a refresh token is persisted, so a stolen copy of
 * this file cannot be replayed against the portal. Every successful refresh
 * rotates the token; presenting an already-rotated one is treated as theft and
 * revokes the whole family, which is what makes a leaked token self-limiting.
 * The one exception is {@link ROTATION_OVERLAP_MS}: a phone whose reply was
 * lost still holds only the token it spent, so for a short while after a
 * rotation that token buys a replacement for its unused successor instead.
 *
 * <p>A token names its family, so a spent token the file has let go still
 * revokes that family while it is live, instead of reading as unknown. The
 * name is no secret, since an access token carries it too: a copy of this file
 * can sign a phone out, though still not in. A token from an earlier release
 * names no family, so once let go it reads as unknown.
 *
 * <p>The tokens live in an {@link AppTokenFile}. The readers
 * ({@link AppTokenStore.findByToken}, {@link AppTokenStore.list}) treat an
 * unreadable file as holding no tokens; every writer throws instead, so an
 * unreadable file is never replaced by one that signs every other phone out.
 */

import type { IFileSystem } from '../Storage/FileSystemPort.js';
import type { ISweepReport } from '../Storage/StoreTypes.js';
import type { IProcedureFailure, Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/Index.js';
import AppTokenFile from './AppTokenFile.js';
import { hashToken, mintFamilyId, mintRecordId, mintToken } from './AppTokenFormat.js';
import type { IAppTokenRecord, ILoadedTokens } from './AppTokenRecords.js';
import { liveRecords, unexpired, withoutExpiredOf } from './AppTokenRecords.js';
import type { IGatedRotation, IRotationCall } from './AppTokenRotation.js';
import { admitAll, liveFamilyNamedBy, overlapSuccessor, retirement } from './AppTokenRotation.js';

export type { IAppTokenRecord } from './AppTokenRecords.js';
export { ROTATION_OVERLAP_MS } from './AppTokenRotation.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const REUSE_DETECTED = 'Refresh token reuse detected';

/** Default refresh-token lifetime in days. */
export const DEFAULT_REFRESH_TTL_DAYS = 60;

/** What a new token family inherits from the authorization that created it. */
export type TokenGrant = Pick<IAppTokenRecord, 'deviceName' | 'email' | 'factors' | 'fingerprint'>;

/**
 * Opens the refresh-token store with the lifetime the tokens it issues get.
 * Callers pass the live lifetime per request, so a changed setting applies to
 * the next token without a restart; tokens already issued keep their expiry.
 */
export type AppTokenOpener = (ttlDays: number) => AppTokenStore;

/** How a store issues tokens, and who hears when it ends a family. */
export interface IAppTokenStoreOptions {
  /** Refresh-token lifetime in days; {@link DEFAULT_REFRESH_TTL_DAYS} when absent. */
  readonly ttlDays?: number;
  /** Told the family each revocation names, once it is saved, even when it was already ended. */
  readonly onFamilyRevoked?: (familyId: string) => Procedure<{ status: string }>;
}

/** A freshly minted refresh token, returned to the client exactly once. */
export interface IIssuedToken {
  record: IAppTokenRecord;
  token: string;
}

/** Persists app refresh tokens as hashes in a JSON file on the data volume. */
export class AppTokenStore {
  private readonly _file: AppTokenFile;
  private readonly _options: IAppTokenStoreOptions;

  /**
   * Binds the store to one path on one filesystem.
   * @param fileSystem - Injected filesystem access.
   * @param filePath - Absolute path of the app-tokens JSON file.
   * @param options - The options, or just the refresh-token lifetime in days.
   */
  constructor(
    fileSystem: IFileSystem,
    filePath: string,
    options: number | IAppTokenStoreOptions = {},
  ) {
    this._file = new AppTokenFile(fileSystem, filePath);
    this._options = typeof options === 'number' ? { ttlDays: options } : options;
  }

  /**
   * Issues the first refresh token of a new family.
   * @param grant - Device, factors and fingerprint captured at authorization.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns The new record together with its one-time plaintext token.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public issue(grant: TokenGrant, now: number = Date.now()): IIssuedToken {
    const loaded = this._file.loadForWrite();
    const familyId = mintFamilyId();
    const issued = this.build(familyId, grant, now);
    const kept = unexpired(loaded.records, now);
    this._file.save([...kept, issued.record], loaded.isIntact);
    return issued;
  }

  /**
   * Looks up a record by the plaintext token the client presented.
   * @param token - The plaintext refresh token.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns The matching record, or undefined when unknown, pruned, or unreadable.
   */
  public findByToken(token: string, now: number = Date.now()): IAppTokenRecord | undefined {
    const hash = hashToken(token);
    return this.readAll(now).find((record) => record.tokenHash === hash);
  }

  /**
   * Rotates a refresh token: the presented record is revoked and a replacement
   * joins the same family. Presenting an already-revoked token means the client
   * or an attacker replayed it, so the whole family is revoked instead, unless
   * it falls within {@link ROTATION_OVERLAP_MS} of its rotation.
   *
   * A spent token is kept until its overlap has passed, even when that is
   * after its own expiry, and once the file has let it go it still revokes the
   * live family it names. Any other token no unexpired record holds, such as
   * one that expired unspent or one an earlier release issued, reads as
   * unknown and changes nothing.
   * @param token - The plaintext refresh token presented by the client.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns Procedure with the replacement token, or a failure naming the reason.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public rotate(token: string, now: number = Date.now()): Procedure<IIssuedToken> {
    return this.rotateWith(token, { gate: admitAll, now });
  }

  /**
   * Rotates as {@link rotate} does, once the gate admits the presented record.
   * The gate sees only a live token or a spent one its overlap would re-grant;
   * an unknown token and a replay never reach it, so a replay revokes its
   * family whatever the gate would have said.
   * @param token - The plaintext refresh token presented by the client.
   * @param call - The gate and the current time.
   * @returns Procedure with the replacement token and what the gate admitted,
   *   or a failure: the gate's own, unchanged, or the store's reason.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public rotateWith<T>(token: string, call: IRotationCall<T>): Procedure<IGatedRotation<T>> {
    const loaded = this._file.loadForWrite();
    const records = unexpired(loaded.records, call.now);
    const hash = hashToken(token);
    const record = records.find((entry) => entry.tokenHash === hash);
    if (!record) return this.rotateUnheld(loaded, token, call.now);
    if (record.revokedAt !== undefined) return this.rotateSpent(loaded, record, call);
    const admitted = call.gate(record);
    if (!admitted.success) return admitted;
    const issued = this.build(record.familyId, record, call.now);
    const retired = retirement(record, issued.record.id, call.now);
    Object.assign(record, retired);
    this._file.save([...records, issued.record], loaded.isIntact);
    return succeed({ ...issued, admitted: admitted.data });
  }

  /**
   * Revokes the family an unrevoked record belongs to, even one the clock has
   * run past, so signing a device out kills its replacements too. It reads the file as a write does, so an unreadable
   * file throws rather than reading as "no such session".
   * @param id - Public record id, as shown in the sessions list.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns True when a live record with that id existed.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public revoke(id: string, now: number = Date.now()): boolean {
    const loaded = this._file.loadForWrite();
    const record = loaded.records.find((entry) => entry.id === id && entry.revokedAt === undefined);
    return record !== undefined && this.endFamily(loaded, record, now);
  }

  /**
   * Revokes the family of the record a refresh token belongs to, whether or
   * not that record was already rotated or the clock has run past it. A token
   * no record holds revokes the live family it names, as a spent one the file
   * has let go does. It reads the file as a write does, so an unreadable file
   * throws rather than reading as "no such token".
   * @param token - The plaintext refresh token.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns True when an unexpired record held that token.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public revokeByToken(token: string, now: number = Date.now()): boolean {
    const loaded = this._file.loadForWrite();
    const hash = hashToken(token);
    const record = loaded.records.find((entry) => entry.tokenHash === hash);
    if (record) return this.endFamily(loaded, record, now);
    const family = liveFamilyNamedBy(loaded.records, token, now);
    if (family.success) this.revokeIn(loaded, family.data, now);
    return false;
  }

  /**
   * Revokes every live record sharing a family id.
   * @param familyId - The family to kill.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns How many records were revoked by this call.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public revokeFamily(familyId: string, now: number = Date.now()): number {
    const loaded = this._file.loadForWrite();
    return this.revokeIn(loaded, familyId, now);
  }

  /**
   * Lists the records that can still be refreshed.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns Live records, newest last; none when the file cannot be read.
   */
  public list(now: number = Date.now()): IAppTokenRecord[] {
    const records = this.readAll(now);
    return liveRecords(records, now);
  }

  /**
   * Reports whether a family still has at least one live record.
   *
   * <p>Used by the auth guard so revoking a family also kills access tokens
   * already issued from it. An unreadable, damaged or non-intact file is a
   * failure, not "dead", so the caller can fail closed.
   * @param familyId - Family named by the access token.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns Procedure with true when the family is live.
   */
  public familyStatus(familyId: string, now: number = Date.now()): Procedure<boolean> {
    const loaded = this._file.loadIntact();
    if (!loaded.success) return loaded;
    const records = liveRecords(loaded.data.records, now);
    const isLive = records.some((record) => record.familyId === familyId);
    return succeed(isLive);
  }

  /**
   * Drops expired records from the file.
   * @param now - Current epoch milliseconds, injectable for tests.
   * @returns Nothing; the file is rewritten only when something was dropped.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public prune(now: number = Date.now()): void {
    const loaded = this._file.loadForWrite();
    const kept = unexpired(loaded.records, now);
    if (kept.length !== loaded.records.length) this._file.save(kept, loaded.isIntact);
  }

  /**
   * Deletes staged files a killed write left beside the file.
   * @returns How many were removed, or why the directory could not be read.
   */
  public sweepStagedLeftovers(): Procedure<ISweepReport> {
    return this._file.sweepStagedLeftovers();
  }

  /**
   * Ends the family a sign-out named, whether or not the clock has run past
   * the named record.
   * @param loaded - The records as read for this write.
   * @param record - The record the sign-out named.
   * @param now - Current epoch milliseconds.
   * @returns True when the named record was unexpired.
   * @throws StorageError when the new file cannot be saved.
   */
  private endFamily(loaded: ILoadedTokens, record: IAppTokenRecord, now: number): boolean {
    const isLive = record.expiresAt > now;
    this.revokeIn(loaded, record.familyId, now);
    return isLive;
  }

  /**
   * Kills a family within records already read: its unexpired records are
   * revoked and the ones the clock has run past are deleted, so no token of it
   * works again if the clock was running ahead and is later corrected. Other
   * families are left as they are. The family is then named to
   * `onFamilyRevoked`, even when nothing changed, so a clean-up that failed
   * after an earlier revocation is retried.
   * @param loaded - The records as read for this write.
   * @param familyId - The family to kill.
   * @param now - Current epoch milliseconds.
   * @returns How many unrevoked records were revoked or deleted.
   * @throws StorageError when the new file cannot be saved.
   */
  private revokeIn(loaded: ILoadedTokens, familyId: string, now: number): number {
    const doomed = loaded.records.filter(
      (record) => record.familyId === familyId && record.revokedAt === undefined,
    );
    for (const record of doomed) record.revokedAt = now;
    const records = withoutExpiredOf(loaded.records, familyId, now);
    const isChanged = doomed.length > 0 || records.length < loaded.records.length;
    if (isChanged) this._file.save(records, loaded.isIntact);
    this._options.onFamilyRevoked?.(familyId);
    return doomed.length;
  }

  /**
   * Answers a spent token: within the overlap it replaces the unused successor
   * with a new one, once the gate admits it, and otherwise it is a replay.
   * @param loaded - The records as read for this rotation.
   * @param spent - The already-revoked record that was presented.
   * @param call - The gate and the current time.
   * @returns Procedure with the replacement token, or the gate's or the replay's failure.
   * @throws StorageError when the new file cannot be saved.
   */
  private rotateSpent<T>(
    loaded: ILoadedTokens, spent: IAppTokenRecord, call: IRotationCall<T>,
  ): Procedure<IGatedRotation<T>> {
    const { now } = call;
    const records = unexpired(loaded.records, now);
    const successor = overlapSuccessor(records, spent, now);
    if (!successor.success) return this.reuseDetected(loaded, spent, now);
    const admitted = call.gate(spent);
    if (!admitted.success) return admitted;
    const issued = this.build(spent.familyId, spent, now);
    successor.data.revokedAt = now;
    spent.lastUsedAt = now;
    spent.successorId = issued.record.id;
    this._file.save([...records, issued.record], loaded.isIntact);
    return succeed({ ...issued, admitted: admitted.data });
  }

  /**
   * Handles a replayed refresh token by revoking its family, within the read
   * that caught the replay.
   * @param loaded - The records as read for this rotation.
   * @param record - The already-revoked record that was presented.
   * @param now - Current epoch milliseconds.
   * @returns A failure carrying the record id and revoked count for the caller's WARN.
   */
  private reuseDetected(
    loaded: ILoadedTokens, record: IAppTokenRecord, now: number,
  ): IProcedureFailure {
    const revoked = this.revokeIn(loaded, record.familyId, now);
    return fail(REUSE_DETECTED, {
      status: 'reused', details: [`id=${record.id}`, `revoked=${String(revoked)}`],
    });
  }

  /**
   * Answers a token no unexpired record holds. One naming a live family was
   * spent and has since been let go, so it is a replay and revokes that family;
   * anything else is unknown and saves nothing. The failure names no family,
   * since knowing a family id is enough to sign its phone out.
   * @param loaded - The records as read for this rotation.
   * @param token - The plaintext refresh token presented by the client.
   * @param now - Current epoch milliseconds.
   * @returns A failure carrying the revoked count for a replay, or naming the
   *   token unknown.
   * @throws StorageError when the new file cannot be saved.
   */
  private rotateUnheld(loaded: ILoadedTokens, token: string, now: number): IProcedureFailure {
    const family = liveFamilyNamedBy(loaded.records, token, now);
    if (!family.success) return fail('Unknown refresh token');
    const revoked = this.revokeIn(loaded, family.data, now);
    return fail(REUSE_DETECTED, { status: 'reused', details: [`revoked=${String(revoked)}`] });
  }

  /**
   * Builds a record plus its one-time token without touching the file.
   * @param familyId - Family the new record joins.
   * @param grant - Device, factors and fingerprint to carry forward.
   * @param now - Current epoch milliseconds.
   * @returns The unsaved record and its plaintext token.
   */
  private build(familyId: string, grant: TokenGrant, now: number): IIssuedToken {
    const token = mintToken(familyId);
    const ttlDays = this._options.ttlDays ?? DEFAULT_REFRESH_TTL_DAYS;
    const record: IAppTokenRecord = {
      id: mintRecordId(),
      familyId, tokenHash: hashToken(token),
      deviceName: grant.deviceName, factors: { ...grant.factors },
      ...(grant.email === undefined ? {} : { email: grant.email }),
      fingerprint: grant.fingerprint,
      issuedAt: now, lastUsedAt: now, expiresAt: now + ttlDays * DAY_MS,
    };
    return { record, token };
  }

  /**
   * Reads the unexpired records for a reader.
   * @param now - Current epoch milliseconds.
   * @returns The unexpired records, or none when the file cannot be read.
   */
  private readAll(now: number): IAppTokenRecord[] {
    const loaded = this._file.load();
    return loaded.success ? unexpired(loaded.data.records, now) : [];
  }
}
