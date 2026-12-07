import { beforeEach, describe, it, expect, vi } from 'vitest';
import NetworkError from '../../src/Errors/NetworkError.js';
import TelegramUpdateDispatcher, {
  type AllowedUserIdsReader, type PhotoHandler, type TextHandler,
} from '../../src/Services/TelegramUpdateDispatcher.js';
import TelegramPollHttp from '../../src/Services/TelegramPollHttp.js';
import type { ITelegramUpdate, ITelegramUser } from '../../src/Types/Index.js';
import { fail, succeed } from '../../src/Types/ProcedureHelpers.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/Logger/Index.js', () => ({ getLogger: () => mockLogger }));

const CHAT_ID = '999';
const STARTED_AT = 1_767_225_600;
const OWNER: ITelegramUser = { id: 999, is_bot: false };
const MEMBER: ITelegramUser = { id: 111_111, is_bot: false };
const STRANGER: ITelegramUser = { id: 4_242, is_bot: false };
const GROUP_CHAT_ID = -1_001_234_567_890;

/**
 * Builds a text-message update from the configured chat, sent after start.
 * @param updateId - Telegram update_id.
 * @param text - Message body.
 * @returns A message update the dispatcher accepts.
 */
function textUpdate(updateId: number, text: string): ITelegramUpdate {
  return {
    update_id: updateId,
    message: { chat: { id: 999 }, from: OWNER, text, date: STARTED_AT + updateId },
  };
}

/**
 * Creates a dispatcher whose callback-query ACKs always succeed.
 * @param onText - Handler for message text and callback data.
 * @returns A dispatcher bound to CHAT_ID.
 */
function makeDispatcher(onText: TextHandler) {
  const http = new TelegramPollHttp('test-token');
  vi.spyOn(http, 'answerCallbackQuery').mockResolvedValue(succeed({ status: 'acked' }));
  return new TelegramUpdateDispatcher(http, { chatId: CHAT_ID, startedAt: STARTED_AT, onText });
}

describe('TelegramUpdateDispatcher.apply', () => {
  it('handles updates one at a time in order and returns the next offset', async () => {
    const log: string[] = [];
    const dispatcher = makeDispatcher(async text => {
      log.push(`start ${text}`);
      await new Promise<void>(resolve => { setImmediate(resolve); });
      log.push(`end ${text}`);
      return succeed({ status: 'handled' });
    });

    const result = await dispatcher.apply({
      ok: true,
      result: [textUpdate(41, '/scan'), textUpdate(42, '/status'), textUpdate(43, '/logs')],
    });

    expect(log).toEqual([
      'start /scan', 'end /scan', 'start /status', 'end /status', 'start /logs', 'end /logs',
    ]);
    expect(result).toEqual(succeed({ nextOffset: 44 }));
  });

  it('rejects on a failed handler and dispatches no later update', async () => {
    const handled: string[] = [];
    const dispatcher = makeDispatcher(text => {
      handled.push(text);
      if (text === '/status') return Promise.resolve(fail('status lookup failed'));
      return Promise.resolve(succeed({ status: 'handled' }));
    });

    const applying = dispatcher.apply({
      ok: true,
      result: [textUpdate(41, '/scan'), textUpdate(42, '/status'), textUpdate(43, '/logs')],
    });

    await expect(applying).rejects.toThrow(NetworkError);
    expect(handled).toEqual(['/scan', '/status']);
  });

  it('advances past updates it skips', async () => {
    const onText = vi.fn().mockResolvedValue(succeed({ status: 'handled' }));
    const dispatcher = makeDispatcher(onText);
    const fromOtherChat: ITelegramUpdate = {
      update_id: 77,
      message: { chat: { id: 888 }, from: OWNER, text: '/scan', date: STARTED_AT + 77 },
    };

    const result = await dispatcher.apply({ ok: true, result: [textUpdate(76, '/scan'), fromOtherChat] });

    expect(onText).toHaveBeenCalledTimes(1);
    expect(result).toEqual(succeed({ nextOffset: 78 }));
  });
});

/**
 * Creates a dispatcher for a group chat whose allowlist, by default, names only `MEMBER`.
 * @param readAllowedUserIds - Reads the allowlist the dispatcher applies.
 * @returns The dispatcher with its handler spies and the callback ACK spy.
 */
function makeGroupDispatcher(readAllowedUserIds: AllowedUserIdsReader = () => [MEMBER.id]) {
  const http = new TelegramPollHttp('test-token');
  const ack = vi.spyOn(http, 'answerCallbackQuery').mockResolvedValue(succeed({ status: 'acked' }));
  const onText = vi.fn<TextHandler>().mockResolvedValue(succeed({ status: 'handled' }));
  const onPhoto = vi.fn<PhotoHandler>().mockResolvedValue(succeed({ status: 'handled' }));
  const dispatcher = new TelegramUpdateDispatcher(http, {
    chatId: String(GROUP_CHAT_ID), startedAt: STARTED_AT,
    readAllowedUserIds, onText, onPhoto,
  });
  return { dispatcher, ack, onText, onPhoto };
}

/**
 * Builds a group-chat message as Telegram delivers it, sender included.
 * @param updateId - Telegram update_id.
 * @param from - The user who sent the message.
 * @param body - Text, or a photo with no text.
 * @param body.text - Message text.
 * @param body.photo - Whether the message is a receipt photo.
 * @returns A group-chat message update.
 */
function groupMessage(
  updateId: number, from: ITelegramUser, body: { text?: string; photo?: boolean },
): ITelegramUpdate {
  const photo = body.photo
    ? [{ file_id: 'receipt', file_unique_id: 'r1', width: 800, height: 1200 }]
    : undefined;
  return {
    update_id: updateId,
    message: {
      chat: { id: GROUP_CHAT_ID }, from, text: body.text, photo, date: STARTED_AT + updateId,
    },
  };
}

/**
 * Builds an inline-button press in the group chat.
 * @param updateId - Telegram update_id.
 * @param from - The user who pressed the button.
 * @param data - The button's callback_data.
 * @returns A callback_query update.
 */
function groupButtonPress(updateId: number, from: ITelegramUser, data: string): ITelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${String(updateId)}`, from, data,
      message: { chat: { id: GROUP_CHAT_ID }, date: STARTED_AT + updateId },
    },
  };
}

describe('TelegramUpdateDispatcher sender authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ignores a stranger\'s command in the group but still advances the offset', async () => {
    const { dispatcher, onText } = makeGroupDispatcher();

    const result = await dispatcher.apply({
      ok: true, result: [groupMessage(5, STRANGER, { text: '/scan' })],
    });

    expect(onText).not.toHaveBeenCalled();
    expect(result).toEqual(succeed({ nextOffset: 6 }));
  });

  it('serves an allow-listed member\'s command in the group', async () => {
    const { dispatcher, onText } = makeGroupDispatcher();

    await dispatcher.apply({ ok: true, result: [groupMessage(5, MEMBER, { text: '/scan' })] });

    expect(onText).toHaveBeenCalledWith('/scan');
  });

  it('ignores a stranger\'s button press without acknowledging it', async () => {
    const { dispatcher, ack, onText } = makeGroupDispatcher();

    await dispatcher.apply({ ok: true, result: [groupButtonPress(7, STRANGER, 'scan:discount')] });

    expect(ack).not.toHaveBeenCalled();
    expect(onText).not.toHaveBeenCalled();
  });

  it('ignores an allow-listed member\'s button press from another chat', async () => {
    const { dispatcher, ack, onText } = makeGroupDispatcher();
    const pressInOtherChat: ITelegramUpdate = {
      update_id: 7,
      callback_query: {
        id: 'cb-7', from: MEMBER, data: 'scan:discount',
        message: { chat: { id: 888 }, date: STARTED_AT + 7 },
      },
    };

    const result = await dispatcher.apply({ ok: true, result: [pressInOtherChat] });

    expect(ack).not.toHaveBeenCalled();
    expect(onText).not.toHaveBeenCalled();
    expect(result).toEqual(succeed({ nextOffset: 8 }));
  });

  it('acknowledges and serves an allow-listed member\'s button press', async () => {
    const { dispatcher, ack, onText } = makeGroupDispatcher();

    await dispatcher.apply({ ok: true, result: [groupButtonPress(7, MEMBER, 'scan:discount')] });

    expect(ack).toHaveBeenCalledWith('cb-7');
    expect(onText).toHaveBeenCalledWith('scan:discount');
  });

  it('ignores a stranger\'s receipt photo', async () => {
    const { dispatcher, onPhoto } = makeGroupDispatcher();

    await dispatcher.apply({ ok: true, result: [groupMessage(9, STRANGER, { photo: true })] });

    expect(onPhoto).not.toHaveBeenCalled();
  });

  it('reads the allowlist once per batch, however many senders it checks', async () => {
    const readAllowedUserIds = vi.fn(() => [MEMBER.id]);
    const { dispatcher, onText } = makeGroupDispatcher(readAllowedUserIds);

    await dispatcher.apply({
      ok: true,
      result: [
        groupMessage(5, STRANGER, { text: '/scan' }),
        groupMessage(6, MEMBER, { text: '/status' }),
        groupButtonPress(7, MEMBER, 'scan:discount'),
      ],
    });

    expect(readAllowedUserIds).toHaveBeenCalledTimes(1);
    expect(onText.mock.calls).toEqual([['/status'], ['scan:discount']]);
  });

  it('does not read the allowlist for an idle poll', async () => {
    const readAllowedUserIds = vi.fn(() => [MEMBER.id]);
    const { dispatcher } = makeGroupDispatcher(readAllowedUserIds);

    await dispatcher.apply({ ok: true, result: [] });

    expect(readAllowedUserIds).not.toHaveBeenCalled();
  });

  it('drops updates from another chat or from before start without reading the allowlist', async () => {
    const readAllowedUserIds = vi.fn(() => [MEMBER.id]);
    const { dispatcher, ack, onText } = makeGroupDispatcher(readAllowedUserIds);
    const fromOtherChat: ITelegramUpdate = {
      update_id: 5,
      message: { chat: { id: 4_242 }, from: STRANGER, text: '/scan', date: STARTED_AT + 5 },
    };
    const beforeStart: ITelegramUpdate = {
      update_id: 6,
      message: { chat: { id: GROUP_CHAT_ID }, from: MEMBER, text: '/scan', date: STARTED_AT - 1 },
    };
    const pressInOtherChat: ITelegramUpdate = {
      update_id: 7,
      callback_query: {
        id: 'cb-7', from: STRANGER, data: 'scan:discount',
        message: { chat: { id: 4_242 }, date: STARTED_AT + 7 },
      },
    };

    const result = await dispatcher.apply({
      ok: true, result: [fromOtherChat, beforeStart, pressInOtherChat],
    });

    expect(readAllowedUserIds).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    expect(onText).not.toHaveBeenCalled();
    expect(result).toEqual(succeed({ nextOffset: 8 }));
  });

  it('reads the allowlist afresh for each batch, even on the same dispatcher', async () => {
    let allowed = [MEMBER.id];
    const { dispatcher, onText } = makeGroupDispatcher(() => allowed);

    await dispatcher.apply({ ok: true, result: [groupMessage(5, MEMBER, { text: '/scan' })] });
    allowed = [];
    await dispatcher.apply({ ok: true, result: [groupMessage(6, MEMBER, { text: '/status' })] });

    expect(onText.mock.calls).toEqual([['/scan']]);
  });

  it('fails closed when the allowlist cannot be read, still advancing the offset', async () => {
    const { dispatcher, onText } = makeGroupDispatcher(() => {
      throw new Error('config unreadable');
    });

    const result = await dispatcher.apply({
      ok: true, result: [groupMessage(5, MEMBER, { text: '/scan' })],
    });

    expect(onText).not.toHaveBeenCalled();
    expect(result).toEqual(succeed({ nextOffset: 6 }));
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('config unreadable'));
  });

  it('logs a refused sender at debug without naming them', async () => {
    const { dispatcher } = makeGroupDispatcher();

    await dispatcher.apply({ ok: true, result: [groupMessage(5, STRANGER, { text: '/scan' })] });

    expect(mockLogger.debug).toHaveBeenCalledWith(
      expect.any(String), { event: 'telegram-sender-denied' },
    );
    expect(JSON.stringify(mockLogger.debug.mock.calls)).not.toContain(String(STRANGER.id));
  });
});
