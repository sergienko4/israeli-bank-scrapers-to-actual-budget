import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import StorageError from '../../src/Errors/StorageError.js';
import TimeoutError from '../../src/Errors/TimeoutError.js';
import { getLogger } from '../../src/Logger/Index.js';
import type DeviceTokenStore from '../../src/Services/Notifications/DeviceTokenStore.js';
import ExpoPushNotifier from '../../src/Services/Notifications/ExpoPushNotifier.js';
import AppOtpPrompter from '../../src/Services/TwoFactor/AppOtpPrompter.js';
import OtpRequestStore from '../../src/Services/TwoFactor/OtpRequestStore.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import FakeFileSystem from '../storage/FakeFileSystem.js';

let dir: string;
let store: OtpRequestStore;

/** A push sender that records every prompt it is asked to send. */
interface IRecordingPush {
  readonly pushed: { requestId: string }[];
  sendOtpRequest(requestId: string): Promise<void>;
}

/**
 * Builds a push sender that records what it sends.
 * @returns The recording sender.
 */
function recordingPush(): IRecordingPush {
  const pushed: { requestId: string }[] = [];
  return {
    pushed,
    sendOtpRequest: async (requestId: string): Promise<void> => {
      pushed.push({ requestId });
    },
  };
}

/**
 * Reads every file left in the directory.
 * @returns The contents of each file.
 */
function contentsLeft(): string[] {
  return readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8'));
}

describe('AppOtpPrompter', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'otp-prompter-'));
    store = new OtpRequestStore(createNodeFileSystem(), join(dir, 'otp-requests.json'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates a request, pushes it, and resolves once a code is submitted', async () => {
    const push = recordingPush();
    const prompter = new AppOtpPrompter(store, push, { defaultTimeoutSeconds: 300, pollIntervalMs: 5 });

    const codePromise = prompter.createOtpRetriever('leumi', 5)();

    await vi.waitFor(() => { expect(push.pushed).toHaveLength(1); });
    expect(store.pending().map(({ id, bankId }) => ({ id, bankId })))
      .toEqual([{ id: push.pushed[0].requestId, bankId: 'leumi' }]);
    expect(store.submit(push.pushed[0].requestId, '123456')).toBe(true);

    await expect(codePromise).resolves.toBe('123456');
    expect(store.pending()).toEqual([]);
    expect(contentsLeft().filter((text) => text.includes('123456'))).toEqual([]);
    expect(store.submit(push.pushed[0].requestId, '654321')).toBe(false);
  });

  it('names the app in the log line for the wait', async () => {
    const push = recordingPush();
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    try {
      const prompter = new AppOtpPrompter(store, push, { defaultTimeoutSeconds: 300, pollIntervalMs: 5 });
      const codePromise = prompter.createOtpRetriever('leumi', 5)();
      await vi.waitFor(() => { expect(push.pushed).toHaveLength(1); });
      store.submit(push.pushed[0].requestId, '123456');
      await codePromise;
      const logged = info.mock.calls.map((args) => String(args[0]));
      expect(logged).toContain('  🔐 Waiting for app OTP for leumi...');
    } finally {
      info.mockRestore();
    }
  });

  it('throws TimeoutError when no code is submitted before the deadline, refusing a later one', async () => {
    const push = recordingPush();
    const prompter = new AppOtpPrompter(store, push, { defaultTimeoutSeconds: 300, pollIntervalMs: 5 });

    await expect(prompter.createOtpRetriever('hapoalim', 0.02)()).rejects.toBeInstanceOf(TimeoutError);
    expect(store.pending()).toEqual([]);
    expect(store.submit(push.pushed[0].requestId, '123456')).toBe(false);
  });

  it('waits for the configured default timeout when the bank sets none', async () => {
    const prompter = new AppOtpPrompter(store, recordingPush(), { defaultTimeoutSeconds: 0.02, pollIntervalMs: 5 });

    await expect(prompter.createOtpRetriever('leumi')()).rejects.toThrow('App OTP wait timed out after 0.02s');
  });

  it('re-polls the store once per interval until the code arrives', async () => {
    vi.useFakeTimers();
    try {
      const push = recordingPush();
      const prompter = new AppOtpPrompter(store, push, { defaultTimeoutSeconds: 300, pollIntervalMs: 1000 });
      const pollSpy = vi.spyOn(store, 'poll');

      const codePromise = prompter.createOtpRetriever('leumi', 60)();
      await vi.advanceTimersByTimeAsync(0);
      const pollsAtStart = pollSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(999);
      const pollsBeforeInterval = pollSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      const pollsAfterInterval = pollSpy.mock.calls.length;
      expect(store.submit(push.pushed[0].requestId, '246810')).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(codePromise).resolves.toBe('246810');
      expect({ pollsAtStart, pollsBeforeInterval, pollsAfterInterval, total: pollSpy.mock.calls.length })
        .toEqual({ pollsAtStart: 1, pollsBeforeInterval: 1, pollsAfterInterval: 2, total: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never sends the bank the code is for to Expo', async () => {
    const posted: string[] = [];
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      posted.push(String(init?.body));
      return Promise.resolve({ ok: true, status: 200 } as Response);
    }));
    const devices = { list: () => ['ExponentPushToken[a]'] } as unknown as DeviceTokenStore;
    const prompter = new AppOtpPrompter(store, new ExpoPushNotifier(devices), { pollIntervalMs: 5 });

    await expect(prompter.createOtpRetriever('discount', 0.02)()).rejects.toBeInstanceOf(TimeoutError);

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(posted.map((body): unknown => JSON.parse(body))).toEqual([[{
      to: 'ExponentPushToken[a]',
      title: 'OTP required',
      body: 'A bank needs a one-time code. Open the app to enter it.',
      sound: 'default',
      data: { type: 'otp', requestId: expect.stringMatching(uuid) },
    }]]);
    expect(posted[0]).not.toContain('discount');
  });

  it('reports a failure to record the expiry as a storage failure, not a timeout', async () => {
    const fileSystem = new FakeFileSystem();
    fileSystem.seedDirectory('/data');
    fileSystem.failOnCall('publishExclusive', 2, 'EPERM');
    const failing = new OtpRequestStore(fileSystem, '/data/otp-requests.json');
    const prompter = new AppOtpPrompter(failing, recordingPush(), { pollIntervalMs: 5 });

    await expect(prompter.createOtpRetriever('leumi', 0.02)()).rejects.toBeInstanceOf(StorageError);
    expect(failing.pending()).toEqual([]);
  });

  it('reports an answer it cannot read at the deadline as a storage failure, not a timeout', async () => {
    // A timeout would make FallbackOtpPrompter reroute the OTP to Telegram,
    // although the unreadable answer may hold the code the user submitted.
    const fileSystem = new FakeFileSystem();
    fileSystem.seedDirectory('/data');
    const failing = new OtpRequestStore(fileSystem, '/data/otp-requests.json');
    const answerThenLockOut = {
      sendOtpRequest: async (requestId: string): Promise<void> => {
        failing.submit(requestId, '123456');
        fileSystem.forcedFailures.set('openForRead', 'EACCES');
      },
    };
    const prompter = new AppOtpPrompter(failing, answerThenLockOut, { pollIntervalMs: 5 });

    await expect(prompter.createOtpRetriever('leumi', 0.02)()).rejects.toBeInstanceOf(StorageError);
  });

  it('never pushes a prompt for a request it could not save', async () => {
    const fileSystem = new FakeFileSystem();
    fileSystem.seedDirectory('/data');
    fileSystem.forcedFailures.set('publishExclusive', 'EXDEV');
    const push = recordingPush();
    const prompter = new AppOtpPrompter(new OtpRequestStore(fileSystem, '/data/otp-requests.json'), push);

    await expect(prompter.createOtpRetriever('leumi', 5)()).rejects.toThrow(/EXDEV/);
    expect(push.pushed).toEqual([]);
  });
});
