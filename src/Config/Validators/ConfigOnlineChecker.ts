/**
 * Online (network-touching) config checks.
 *
 * Extracted from `ConfigValidator.ts` (PR 3 of the decoupling plan).
 *
 * Each request has its own time limit via `AbortSignal.timeout`: 15 seconds
 * for the Actual server, 5 seconds for Telegram and webhooks. Thrown errors
 * become `fail` results so the orchestrator never has to wrap calls in
 * try/catch.
 */
import NetworkError from '../../Errors/NetworkError.js';
import type { IImporterConfig, INotificationConfig } from '../../Types/Index.js';
import { errorMessage } from '../../Utils/Index.js';
import { fail, type IValidationResult,pass, warn } from './ValidationResult.js';

/** Time limit for each Telegram or webhook request. */
const NOTIFICATION_TIMEOUT_MS = 5_000;

/**
 * Time limit for each Actual server request. The import sets no request
 * timeout of its own on this server, and the server checks the login
 * password with a slow, memory-hard hash (argon2), so a small or busy host
 * can answer slowly. A hung server still fails the check.
 */
const ACTUAL_SERVER_TIMEOUT_MS = 15_000;

/**
 * Performs a `fetch` that aborts after the given time limit.
 * @param url - The request URL.
 * @param timeoutMs - Milliseconds before the request is aborted.
 * @param init - Optional fetch init; its `signal` is overridden with the timeout.
 * @returns The fetch Response promise.
 */
function fetchWithTimeout(url: string, timeoutMs: number, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * Masks URL text through the end of its line so malformed endpoints are never echoed.
 * @param text - Error text that may contain a URL.
 * @returns The text with URL text through end of line redacted.
 */
function redactUrls(text: string): string {
  const withoutUrls = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\r\n]*/gi, '[REDACTED:url]');
  return withoutUrls.replace(/\d{6,12}:[\w-]{20,}\b/g, '[REDACTED:telegram-token]');
}

/**
 * Builds a route's URL the way @actual-app/api does: the service path (e.g.
 * `/account`) is joined onto the server URL's path, then the endpoint is
 * appended as text. A query or fragment in the server URL thus lands before the
 * endpoint, so such a URL fails here as it fails the import.
 * @param serverURL - The Actual server base URL.
 * @param service - The service path, e.g. `/account`.
 * @param endpoint - The endpoint under the service, e.g. `/login`.
 * @returns The absolute URL of the route.
 */
function serverRouteUrl(serverURL: string, service: string, endpoint: string): string {
  const url = new URL(serverURL);
  const segments = [...url.pathname.split('/'), ...service.split('/')].filter(Boolean);
  url.pathname = `/${segments.join('/')}`;
  return `${url.toString()}${endpoint}`;
}

/**
 * Authenticates with the Actual Budget server and returns a session token.
 * @param serverURL - The Actual server base URL.
 * @param password - The Actual server password.
 * @returns The session token string, or empty string if login failed.
 */
async function loginToActualServer(serverURL: string, password: string): Promise<string> {
  const loginUrl = serverRouteUrl(serverURL, '/account', '/login');
  const resp = await fetchWithTimeout(loginUrl, ACTUAL_SERVER_TIMEOUT_MS, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!resp.ok) throw new NetworkError(`login failed (HTTP ${String(resp.status)})`);
  const data = await resp.json() as { data?: { token?: string } };
  return data.data?.token ?? '';
}

/**
 * Fetches the server's user-file list. The server serves this route on GET only.
 * @param serverURL - The Actual server base URL.
 * @param token - Authenticated session token.
 * @returns The parsed list-user-files payload.
 */
async function listUserFiles(
  serverURL: string, token: string
): Promise<{ data?: { groupId?: string }[] }> {
  const listUrl = serverRouteUrl(serverURL, '/sync', '/list-user-files');
  const resp = await fetchWithTimeout(listUrl, ACTUAL_SERVER_TIMEOUT_MS, {
    headers: { 'X-ACTUAL-TOKEN': token },
  });
  if (!resp.ok) throw new NetworkError(`list-user-files failed (HTTP ${String(resp.status)})`);
  return await resp.json() as { data?: { groupId?: string }[] };
}

/**
 * Builds the pass result for a budget that is present on the server.
 * @param syncId - The budget sync ID that was found.
 * @returns A pass result naming the first 8 characters of the syncId.
 */
function budgetFoundResult(syncId: string): IValidationResult {
  return pass('actual.budget', `Budget ${syncId.slice(0, 8)}… found on server`);
}

/**
 * Builds the fail result for a budget that is absent from the server.
 * @param syncId - The budget sync ID that was looked up.
 * @returns A fail result naming the full syncId and where to fix it.
 */
function budgetMissingResult(syncId: string): IValidationResult {
  return fail('actual.budget',
    `Budget "${syncId}" not found — check syncId in Settings → Advanced`);
}

/**
 * Lists budgets on the server and checks whether the given syncId exists.
 * @param serverURL - The Actual server base URL.
 * @param token - Authenticated session token.
 * @param syncId - The budget sync ID to look for.
 * @returns A pass result if found, fail if not found.
 */
async function findBudgetOnServer(
  serverURL: string, token: string, syncId: string
): Promise<IValidationResult> {
  const data = await listUserFiles(serverURL, token);
  const wasFound = (data.data ?? []).some(f => f.groupId === syncId);
  return wasFound ? budgetFoundResult(syncId) : budgetMissingResult(syncId);
}

/**
 * Builds the server-reachability result from the response status.
 * @param serverURL - The server URL used in messages.
 * @param status - The HTTP status code from the reachability probe.
 * @returns A pass result when status < 500, else fail.
 */
function serverReachableResult(serverURL: string, status: number): IValidationResult {
  return status < 500
    ? pass('actual.server', `Actual server reachable: ${serverURL} (${String(status)})`)
    : fail('actual.server', `Actual server error ${String(status)}: ${serverURL}`);
}

/**
 * Checks whether the Actual Budget server is reachable via HTTP.
 * @param config - The IImporterConfig containing the server URL.
 * @returns A IValidationResult indicating server reachability.
 */
export async function checkActualServer(config: IImporterConfig): Promise<IValidationResult> {
  const { serverURL } = config.actual.init;
  try {
    const resp = await fetchWithTimeout(serverURL, ACTUAL_SERVER_TIMEOUT_MS);
    return serverReachableResult(serverURL, resp.status);
  } catch (e: unknown) {
    return fail('actual.server', `Cannot reach Actual server: ${errorMessage(e)}`);
  }
}

/**
 * Logs in and looks up the configured budget, without error handling.
 * @param config - The IImporterConfig with server credentials and budget syncId.
 * @returns A IValidationResult indicating whether the budget was found.
 */
async function verifyBudget(config: IImporterConfig): Promise<IValidationResult> {
  const { serverURL, password } = config.actual.init;
  const { syncId } = config.actual.budget;
  const token = await loginToActualServer(serverURL, password);
  if (!token) return fail('actual.budget', 'Cannot verify budget — login failed');
  return await findBudgetOnServer(serverURL, token, syncId);
}

/**
 * Verifies that the configured budget exists on the Actual Budget server.
 * @param config - The IImporterConfig with server credentials and budget syncId.
 * @returns A IValidationResult indicating whether the budget was found.
 */
export async function checkActualBudget(config: IImporterConfig): Promise<IValidationResult> {
  try {
    return await verifyBudget(config);
  } catch (e: unknown) {
    return fail('actual.budget', `Cannot verify budget: ${errorMessage(e)}`);
  }
}

interface ITelegramMe {
  ok: boolean;
  result?: { username?: string };
}

/**
 * Calls the Telegram getMe endpoint and returns the parsed payload.
 * @param botToken - The Telegram bot token to verify.
 * @returns The parsed getMe response.
 */
async function fetchTelegramMe(botToken: string): Promise<ITelegramMe> {
  const url = `https://api.telegram.org/bot${botToken}/getMe`;
  const resp = await fetchWithTimeout(url, NOTIFICATION_TIMEOUT_MS);
  return await resp.json() as ITelegramMe;
}

/**
 * Builds the token-validity result from the getMe payload.
 * @param data - The parsed getMe response.
 * @returns A pass result when the token is valid, else fail.
 */
function telegramTokenResult(data: ITelegramMe): IValidationResult {
  return data.ok
    ? pass('telegram.token', `Telegram bot valid (@${data.result?.username ?? '?'})`)
    : fail('telegram.token', 'Invalid Telegram bot token');
}

/**
 * Builds a redacted Telegram failure result.
 * @param error - The caught error.
 * @returns A fail result with the token URL redacted.
 */
function telegramErrorResult(error: unknown): IValidationResult {
  const rawMessage = errorMessage(error);
  const safeMessage = redactUrls(rawMessage);
  return fail('telegram.token', `Telegram check failed: ${safeMessage}`);
}

/**
 * Verifies the Telegram bot token via the getMe API endpoint.
 * @param tg - The Telegram config containing the bot token to verify.
 * @returns A IValidationResult indicating whether the token is valid.
 */
export async function checkTelegramToken(
  tg: NonNullable<INotificationConfig['telegram']>
): Promise<IValidationResult> {
  try {
    const data = await fetchTelegramMe(tg.botToken);
    return telegramTokenResult(data);
  } catch (e: unknown) {
    return telegramErrorResult(e);
  }
}

/**
 * Builds the webhook status result without echoing the URL.
 * @param resp - The HEAD response.
 * @returns A pass or warning result.
 */
function webhookStatusResult(resp: Response): IValidationResult {
  const status = String(resp.status);
  return resp.ok
    ? pass('webhook.url', `Webhook reachable (${status})`)
    : warn('webhook.url', `Webhook returned ${status} — may not accept HEAD`);
}

/**
 * Checks whether the webhook URL responds to an HTTP HEAD request.
 * Failures stay generic so a malformed endpoint is never echoed.
 * @param url - The webhook URL to probe.
 * @returns A IValidationResult indicating webhook reachability.
 */
export async function checkWebhookUrl(url: string): Promise<IValidationResult> {
  try {
    const resp = await fetchWithTimeout(url, NOTIFICATION_TIMEOUT_MS, { method: 'HEAD' });
    return webhookStatusResult(resp);
  } catch {
    return fail('webhook.url', 'Cannot reach webhook');
  }
}
