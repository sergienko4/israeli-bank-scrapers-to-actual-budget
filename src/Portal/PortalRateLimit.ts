/**
 * Per-route rate-limit ceilings for the portal's authentication and OTP
 * endpoints. The server registers a generous global limit; each sensitive route
 * declares its own `config.rateLimit` literal from these constants to harden the
 * authorization surface (password login, OAuth, status polling, OTP-code submit)
 * against brute force and to make the protection visible to static analysis as a
 * route-level control.
 */

/** Requests per {@link RATE_WINDOW} allowed on the password-login route. */
export const LOGIN_MAX = 10;
/** Requests per {@link RATE_WINDOW} allowed on the polled auth-status route. */
export const STATUS_MAX = 60;
/** Requests per {@link RATE_WINDOW} allowed on the Google OAuth start/callback routes. */
export const OAUTH_MAX = 20;
/** Requests per {@link RATE_WINDOW} allowed on the app OTP-code submit route. */
export const OTP_SUBMIT_MAX = 10;
/** Requests per {@link RATE_WINDOW} allowed on the app refresh route. */
export const REFRESH_MAX = 30;
/** Requests per {@link RATE_WINDOW} allowed on the app session list and revoke routes. */
export const SESSIONS_MAX = 30;
/** Requests per {@link RATE_WINDOW} allowed on the push-device list and remove routes. */
export const DEVICES_MAX = 30;
/** Requests per {@link RATE_WINDOW} allowed on the logout route. */
export const LOGOUT_MAX = 30;
/** Shared sliding window applied to every portal auth rate limit. */
export const RATE_WINDOW = '1 minute';
