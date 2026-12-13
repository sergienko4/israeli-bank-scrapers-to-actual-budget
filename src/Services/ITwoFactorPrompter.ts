/**
 * ITwoFactorPrompter — abstracts 2FA OTP collection from the scrape strategy.
 *
 * The Scraper layer depends on this interface only. `OtpPrompterWiring`, part
 * of the composition root in `src/Importer/`, picks the concrete prompter (or
 * none) for the OTP delivery channel: `TwoFactorService` (Telegram),
 * `AppOtpPrompter` (the mobile app) or `FallbackOtpPrompter` (the app, then
 * Telegram on a timeout). This removes the only cross-layer concrete `new` in
 * the codebase (Pattern D — Surgical Win).
 */
export interface ITwoFactorPrompter {
  /**
   * Returns an async function that resolves an OTP code for the given bank.
   * @param bankName - Bank name displayed to the user in the prompt.
   * @param timeoutSeconds - Optional per-bank timeout override; falls back to
   *                        the prompter's configured default when omitted.
   * @returns Async function that blocks until an OTP code is received.
   */
  createOtpRetriever(
    bankName: string,
    timeoutSeconds?: number,
  ): () => Promise<string>;
}
