/**
 * Boot-time warning for a Telegram group chat that has no allowedUserIds.
 *
 * The Telegram sender policy decides who may drive the bot and words the
 * warning; this module only logs it, once per scheduler boot.
 */

import { getLogger } from '../../Logger/Index.js';
import { groupChatWarning } from '../../Services/Telegram/TelegramSenderPolicy.js';
import type { IImporterConfig } from '../../Types/Index.js';

/**
 * Warns when a group chat has no allowedUserIds: the bot then ignores every
 * command and 2FA reply sent there.
 *
 * @param config - The importer config, as the scheduler loaded it.
 * @returns True when the warning was logged.
 */
export default function warnIfNoGroupAllowlist(config: IImporterConfig): boolean {
  const warning = groupChatWarning(config);
  if (warning === false) return false;
  getLogger().warn(warning);
  return true;
}
