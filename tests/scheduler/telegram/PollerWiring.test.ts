import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { IPollerIdentity } from '../../../src/Services/TelegramPoller.js';
import type { ITelegramConfig } from '../../../src/Types/Index.js';
import { succeed } from '../../../src/Types/ProcedureHelpers.js';
import { fakeTelegramConfig } from '../../helpers/factories.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/Logger/Index.js', () => ({
  getLogger: () => mockLogger,
  createLogger: vi.fn(),
  getLogBuffer: vi.fn(),
  deriveLogFormat: vi.fn(() => 'words'),
}));

const { pollerCtor, mockStart, mockSetPhotoHandler, mockLoadFullConfig } = vi.hoisted(() => ({
  pollerCtor: vi.fn(),
  mockStart: vi.fn(async () => undefined),
  mockSetPhotoHandler: vi.fn(),
  mockLoadFullConfig: vi.fn(),
}));
vi.mock('../../../src/Scheduler/ConfigBootstrap.js', () => ({ loadFullConfig: mockLoadFullConfig }));
vi.mock('../../../src/Services/TelegramPoller.js', () => {
  class MockTelegramPoller {
    start = mockStart;
    setPhotoHandler = mockSetPhotoHandler;
    constructor(identity: unknown, handler: unknown) {
      pollerCtor({ identity, handler });
    }
  }
  return { default: MockTelegramPoller };
});

import wireAndStartPoller from '../../../src/Scheduler/Telegram/PollerWiring.js';

const fakeHandler = {
  handle: vi.fn(),
  handlePhoto: vi.fn(),
} as never;

describe('PollerWiring edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStart.mockReset();
    mockStart.mockResolvedValue(undefined);
  });

  it('does NOT set photo handler when enableReceiptImport is false', () => {
    const mediator = { setPoller: vi.fn() } as never;
    const tg = {
      botToken: 't', chatId: 'c', enableReceiptImport: false,
    } as ITelegramConfig;
    wireAndStartPoller(tg, fakeHandler, mediator);
    expect(mockSetPhotoHandler).not.toHaveBeenCalled();
  });

  it('sets photo handler when enableReceiptImport is true', () => {
    const mediator = { setPoller: vi.fn() } as never;
    const tg = {
      botToken: 't', chatId: 'c', enableReceiptImport: true,
    } as ITelegramConfig;
    wireAndStartPoller(tg, fakeHandler, mediator);
    expect(mockSetPhotoHandler).toHaveBeenCalledTimes(1);
  });

  it('attaches the poller to the mediator', () => {
    const setPoller = vi.fn();
    const mediator = { setPoller } as never;
    const tg = { botToken: 't', chatId: 'c' } as ITelegramConfig;
    wireAndStartPoller(tg, fakeHandler, mediator);
    expect(setPoller).toHaveBeenCalledTimes(1);
  });

  it('gives the poller a reader of the live allowedUserIds, not the startup copy', () => {
    const mediator = { setPoller: vi.fn() } as never;
    const tg = fakeTelegramConfig({ chatId: '-100', allowedUserIds: [111_111] });
    const liveConfig = (allowedUserIds: number[]) => succeed({
      banks: {}, notifications: { enabled: true, telegram: { ...tg, allowedUserIds } },
    });
    mockLoadFullConfig.mockReturnValue(liveConfig([222_222]));
    wireAndStartPoller(tg, fakeHandler, mediator);
    const identity = (pollerCtor.mock.calls[0][0] as { identity: IPollerIdentity }).identity;
    expect(identity).toMatchObject({ botToken: tg.botToken, chatId: '-100' });
    expect(identity.readAllowedUserIds?.()).toEqual([222_222]);
    mockLoadFullConfig.mockReturnValue(liveConfig([333_333]));
    expect(identity.readAllowedUserIds?.()).toEqual([333_333]);
  });

  it('logs an error when poller.start() rejects', async () => {
    const startError = new Error('telegram boom');
    const startPromise = Promise.reject(startError);
    mockStart.mockReturnValueOnce(startPromise);
    const mediator = { setPoller: vi.fn() } as never;
    const tg = { botToken: 't', chatId: 'c' } as ITelegramConfig;
    wireAndStartPoller(tg, fakeHandler, mediator);
    await startPromise.catch(() => undefined);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('telegram boom')
    );
  });

  it('returns a successful poller-started Procedure', () => {
    const mediator = { setPoller: vi.fn() } as never;
    const tg = { botToken: 't', chatId: 'c' } as ITelegramConfig;
    const result = wireAndStartPoller(tg, fakeHandler, mediator);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.status).toBe('poller-started');
  });
});
