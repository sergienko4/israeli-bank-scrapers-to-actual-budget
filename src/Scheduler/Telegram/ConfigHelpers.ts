/**
 * Config-bound helpers for the Telegram scheduler wiring.
 *
 * getConfiguredBankNames, getAllowedUserIds and runConfigValidation are
 * pure-ish bridges between live config state and the wiring layer. Kept in
 * their own module so mediator + handler factories can depend on them
 * without pulling in the rest of the Telegram orchestration surface.
 */

import type * as ConfigValidatorModule from '../../Config/ConfigValidator.js';
import { getLogger } from '../../Logger/Index.js';
import type { AllowedUserIds } from '../../Services/Telegram/TelegramSenderPolicy.js';
import { loadFullConfig } from '../ConfigBootstrap.js';

/**
 * Returns all configured bank names from the live config.
 *
 * Single source of truth used by both the mediator and the command handler.
 *
 * @returns Array of bank name strings (empty array if config cannot be loaded).
 */
/**
 * Masks URL text through the end of its line in scheduler log/report text.
 * @param text - Text that may contain a URL.
 * @returns The text with URL text through end of line redacted.
 */
function redactUrls(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\r\n]*/gi, '[REDACTED:url]');
}

/**
 * Returns the configured bank names for Telegram commands.
 * @returns Bank name strings, or an empty array when config cannot load.
 */
export function getConfiguredBankNames(): string[] {
  const cfg = loadFullConfig();
  if (!cfg.success) {
    getLogger().warn(`getBankNames: config load failed — ${redactUrls(cfg.message)}`);
    return [];
  }
  return Object.keys(cfg.data.banks);
}

/**
 * Reads `allowedUserIds` from the live config, so a user removed in the
 * portal or the config file loses the bot with their next message.
 * @returns The configured list; empty when none is set or config cannot
 * load, which leaves only a private chat's own user allowed.
 */
export function getAllowedUserIds(): AllowedUserIds {
  const cfg = loadFullConfig();
  if (!cfg.success) {
    getLogger().warn(`allowedUserIds: config load failed — ${redactUrls(cfg.message)}`);
    return [];
  }
  return cfg.data.notifications?.telegram?.allowedUserIds ?? [];
}

/**
 * Lazily loads ConfigValidator module.
 *
 * @returns The ConfigValidator module namespace.
 */
async function loadValidationDeps(): Promise<{
  configValidatorModule: typeof ConfigValidatorModule;
}> {
  const configValidatorModule = await import('../../Config/ConfigValidator.js');
  return { configValidatorModule };
}

/**
 * Runs all validation checks on the live config.
 *
 * Uses loadFullConfig (already imported from ConfigBootstrap) for config loading,
 * eliminating the need for a dynamic ConfigLoader import. ConfigValidator is still
 * lazily imported to minimise the blast radius.
 *
 * @returns Formatted validation report string for display in Telegram.
 */
export async function runConfigValidation(): Promise<string> {
  const rawResult = loadFullConfig();
  if (!rawResult.success) {
    return `[FAIL] Cannot load config: ${redactUrls(rawResult.message)}`;
  }
  const { configValidatorModule } = await loadValidationDeps();
  const validator = new configValidatorModule.ConfigValidator();
  const results = await validator.validateAll(rawResult.data);
  return configValidatorModule.ConfigValidator.formatReport(results);
}
