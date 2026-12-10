/**
 * What an app refresh token and its ids look like, and the only form of the
 * token the store keeps.
 *
 * <p>A token is the id of its family, a dot, and 32 random bytes in base64url.
 * The store persists just the SHA-256 digest of the whole token, so a copy of
 * the token file holds no token a client could refresh. The family id is no
 * secret, as an access token names it too: knowing it can sign a phone out,
 * never in.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/Index.js';
import UUID_PATTERN from '../Utils/IdPatterns.js';

/** The random half of a refresh token: 32 bytes as unpadded base64url. */
const SECRET_PATTERN = /^[\w-]{43}$/;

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
 * Mints the plaintext of a new refresh token, naming the family it joins so a
 * replay can still find that family once the file has let the token go.
 * @param familyId - Family the token joins.
 * @returns The family id, a dot, and 32 random bytes as base64url.
 */
export function mintToken(familyId: string): string {
  const secret = randomBytes(32).toString('base64url');
  return `${familyId}.${secret}`;
}

/**
 * Reads the family a refresh token names. The name proves nothing, since only
 * the token's hash shows it was issued, so act on it only as far as anyone
 * who knows the family id may.
 * @param token - The plaintext refresh token presented by the client.
 * @returns Procedure with the family id, or a failure for a token that is not
 *   a family id, a dot and a 43-character secret, as an earlier release's is not.
 */
export function familyIdOf(token: string): Procedure<string> {
  const [familyId = '', secret = '', ...rest] = token.split('.');
  const isTagged = rest.length === 0 && SECRET_PATTERN.test(secret);
  return isTagged && UUID_PATTERN.test(familyId) ? succeed(familyId) : fail('Untagged token');
}

/**
 * Hashes a refresh token for storage and lookup.
 * @param token - The plaintext refresh token.
 * @returns Lowercase hex SHA-256 digest.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
