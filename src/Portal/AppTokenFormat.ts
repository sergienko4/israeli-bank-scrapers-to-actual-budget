/**
 * What an app refresh token and its ids look like, and the only form of the
 * token the store keeps.
 *
 * <p>A token is 32 random bytes in base64url. The store persists just its
 * SHA-256 digest, so a copy of the token file holds nothing a client could
 * present.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';

/**
 * Mints the id of a new token family.
 * @returns A random UUID.
 */
export function mintFamilyId(): string {
  return randomUUID();
}

/**
 * Mints the public id of a new record, as shown in the sessions list.
 * @returns 16 random bytes as base64url.
 */
export function mintRecordId(): string {
  return randomBytes(16).toString('base64url');
}

/**
 * Mints the plaintext of a new refresh token.
 * @returns 32 random bytes as base64url.
 */
export function mintToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hashes a refresh token for storage and lookup.
 * @param token - The plaintext refresh token.
 * @returns Lowercase hex SHA-256 digest.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
