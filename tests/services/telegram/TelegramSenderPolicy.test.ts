import { describe, expect, it } from 'vitest';

import { allowedUserIdsProblem } from '../../../src/Config/Validators/TelegramAllowlist.js';
import {
  type AllowedUserIds, groupChatWarning, isAuthorizedSender, type ISenderContext,
} from '../../../src/Services/Telegram/TelegramSenderPolicy.js';
import type { IImporterConfig, ITelegramConfig } from '../../../src/Types/Index.js';
import { fakeBankConfig, fakeImporterConfig, fakeTelegramConfig } from '../../helpers/factories.js';

const OWNER = { id: 111_111, is_bot: false };
const MEMBER = { id: 222_222, is_bot: false };
const STRANGER = { id: 4_242, is_bot: false };
const PRIVATE_CHAT = '111111';
const GROUP_CHAT = '-1001234567890';

/** Single allowlist entries, valid and malformed, that every allowlist rule must judge alike. */
const SINGLE_ENTRIES: readonly unknown[] = [
  123, '123', '1234567890123456', '9007199254740991', '9007199254740992',
  '9999999999999999', '12345678901234567', 1e20, 0, '0', -5, '-5', 1.5, '1.5',
  '0123', ' 123', '@alice', '', [222_222], ['222222'], {}, null, true,
];

describe('isAuthorizedSender', () => {
  const cases: [string, ISenderContext, AllowedUserIds | undefined, boolean][] = [
    ['the owner in their private chat', { chatId: PRIVATE_CHAT, from: OWNER }, undefined, true],
    ['the owner in their private chat, even if the list omits them', { chatId: PRIVATE_CHAT, from: OWNER }, [MEMBER.id], true],
    ['an allow-listed member in a group', { chatId: GROUP_CHAT, from: MEMBER }, [MEMBER.id], true],
    ['an allow-listed member saved as text by the portal', { chatId: GROUP_CHAT, from: MEMBER }, ['222222'], true],
    ['a stranger in a group with an allowlist', { chatId: GROUP_CHAT, from: STRANGER }, [MEMBER.id], false],
    ['anyone in a group without an allowlist', { chatId: GROUP_CHAT, from: MEMBER }, [], false],
    ['anyone in a channel addressed by @name', { chatId: '@family_budget', from: OWNER }, undefined, false],
    ['an update that carries no sender', { chatId: PRIVATE_CHAT }, [OWNER.id], false],
    ['a bot, even an allow-listed one', { chatId: GROUP_CHAT, from: { id: MEMBER.id, is_bot: true } }, [MEMBER.id], false],
    ['a different user in a private chat', { chatId: PRIVATE_CHAT, from: STRANGER }, undefined, false],
    ['an allowlist entry padded with spaces', { chatId: GROUP_CHAT, from: MEMBER }, [' 222222'], false],
    ['a malformed non-list allowlist whose text contains the id', { chatId: GROUP_CHAT, from: STRANGER }, '14242' as unknown as AllowedUserIds, false],
  ];

  it.each(cases)('decides %s', (_name, sender, allowed, expected) => {
    expect(isAuthorizedSender(sender, allowed)).toBe(expected);
  });

  it.each(SINGLE_ENTRIES.map((entry) => ({ entry })))(
    'admits the user entry $entry names exactly when the validator accepts the entry',
    ({ entry }) => {
      const from = { id: Number(String(entry)), is_bot: false };
      const allowed = [entry] as unknown as AllowedUserIds;
      const accepted = allowedUserIdsProblem([entry]) === false;

      expect(isAuthorizedSender({ chatId: GROUP_CHAT, from }, allowed)).toBe(accepted);
    },
  );
});

/**
 * Builds a config with one bank and the given Telegram block.
 * @param telegram - Telegram fields layered over a group-chat default.
 * @param extras - Notification toggle and the bank's twoFactorAuth flag.
 * @param extras.enabled - Whether notifications are enabled.
 * @param extras.twoFactorAuth - Whether the bank asks for an OTP.
 * @returns A config whose only bank is `discount`.
 */
function configWith(
  telegram: Partial<ITelegramConfig>,
  extras: { enabled?: boolean; twoFactorAuth?: boolean } = {},
): IImporterConfig {
  return fakeImporterConfig({
    banks: { discount: fakeBankConfig({ twoFactorAuth: extras.twoFactorAuth }) },
    notifications: {
      enabled: extras.enabled ?? true,
      telegram: fakeTelegramConfig({ chatId: GROUP_CHAT, ...telegram }),
    },
  });
}

describe('groupChatWarning', () => {
  it('warns when a group chat listens for commands without an allowlist', () => {
    const warning = groupChatWarning(configWith({ listenForCommands: true }));

    expect(warning).toContain('allowedUserIds');
  });

  it('warns when a bank sends 2FA prompts to a group chat, even with notifications off', () => {
    const config = configWith({}, { enabled: false, twoFactorAuth: true });

    expect(groupChatWarning(config)).toContain('allowedUserIds');
  });

  it('stays quiet for a private chat', () => {
    const config = configWith({ chatId: PRIVATE_CHAT, listenForCommands: true });

    expect(groupChatWarning(config)).toBe(false);
  });

  it('stays quiet when the group has an allowlist', () => {
    const config = configWith({ listenForCommands: true, allowedUserIds: [MEMBER.id] });

    expect(groupChatWarning(config)).toBe(false);
  });

  it('warns when no allowlist entry is a usable user id', () => {
    const config = configWith({ listenForCommands: true, allowedUserIds: ['@alice', ''] });

    expect(groupChatWarning(config)).toContain('allowedUserIds');
  });

  it.each(SINGLE_ENTRIES.map((entry) => ({ entry })))(
    'counts entry $entry as a user exactly when the validator accepts it',
    ({ entry }) => {
      const allowedUserIds = [entry] as unknown as AllowedUserIds;
      const config = configWith({ listenForCommands: true, allowedUserIds });
      const accepted = allowedUserIdsProblem([entry]) === false;

      expect(groupChatWarning(config) === false).toBe(accepted);
    },
  );

  it.each([['blank', ''], ['missing', undefined]])(
    'stays quiet when the chat id is %s',
    (_name, chatId) => {
      const config = configWith({ chatId }, { enabled: false, twoFactorAuth: true });

      expect(groupChatWarning(config)).toBe(false);
    },
  );

  it('stays quiet when neither commands nor 2FA prompts use the group', () => {
    const config = configWith({ listenForCommands: true }, { enabled: false });

    expect(groupChatWarning(config)).toBe(false);
  });

  it('stays quiet when listenForCommands is the text "false", which config checks refuse', () => {
    const listenForCommands = 'false' as unknown as boolean;
    const config = configWith({ listenForCommands });

    expect(groupChatWarning(config)).toBe(false);
  });

  it('stays quiet when enabled is the text "false", which config checks refuse', () => {
    const enabled = 'false' as unknown as boolean;
    const config = configWith({ listenForCommands: true }, { enabled });

    expect(groupChatWarning(config)).toBe(false);
  });
});
