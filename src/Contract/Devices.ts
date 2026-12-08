/**
 * Contract for the push-device routes, which record the Expo push tokens the
 * importer sends OTP prompts to, and list and remove them by an id that does
 * not reveal the token.
 *
 * The token pattern lives here so an unusable token is refused before it can
 * reach the store and sit there failing silently at delivery time.
 */

import { type Static, Type } from '@sinclair/typebox';

/**
 * The POST/DELETE /api/devices request body.
 *
 * The token body excludes line breaks as well as the closing bracket. `$` in a
 * JavaScript pattern already means end of input, so a trailing newline is
 * refused without help — but `[^\]]` alone would accept one in the middle of
 * the token, which no real Expo token contains.
 */
export const DEVICE_BODY = Type.Object({
  token: Type.String({
    pattern: String.raw`^Expo(?:nent)?PushToken\[[^\]\r\n]+\]$`,
    description: 'Expo push token, e.g. ExponentPushToken[xxxxxxxx].',
  }),
});

/** The POST/DELETE /api/devices request body. */
export type DeviceBody = Static<typeof DEVICE_BODY>;

/** How the portal names a device without showing its token. */
const DEVICE_ID = Type.String({
  pattern: '^[0-9a-f]{12}$',
  description: 'Device id: the first 12 hex digits of the SHA-256 of its push token.',
});

/** One registered phone, as the portal lists it. The token itself is never listed. */
export const DEVICE_VIEW = Type.Object({
  id: DEVICE_ID,
  familyId: Type.Union([Type.String(), Type.Null()], {
    description: 'The app sign-in that registered it, or null when no app sign-in did.',
  }),
  registeredAt: Type.Number({ description: 'When it was registered, epoch milliseconds.' }),
});

/** The GET /api/devices 200 body. */
export const DEVICE_LIST = Type.Array(DEVICE_VIEW, {
  description: 'Every registered push device, oldest registration first.',
});

/** Path parameters for removing one device. */
export const DEVICE_PARAMS = Type.Object({ id: DEVICE_ID });

/** One registered phone, as the portal lists it. */
export type DeviceView = Static<typeof DEVICE_VIEW>;

/** The GET /api/devices 200 body. */
export type DeviceList = Static<typeof DEVICE_LIST>;

/** Path parameters for removing one device. */
export type DeviceParams = Static<typeof DEVICE_PARAMS>;
