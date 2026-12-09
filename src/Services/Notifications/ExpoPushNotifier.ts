/**
 * Expo push notification channel. Tells the mobile app's registered devices,
 * via the Expo Push API, that something happened, in fixed words only: no
 * bank, account, amount, count or caller text leaves through Expo or shows on
 * a lock screen, and the app reads the details from the portal. Self-noops
 * when no device is registered, and logs (never throws) on failure so a stale
 * token cannot fail an import run.
 */
import { getLogger } from '../../Logger/Index.js';
import { errorMessage } from '../../Utils/Index.js';
import type { IImportSummary } from '../MetricsService.js';
import type DeviceTokenStore from './DeviceTokenStore.js';
import type { INotifier } from './INotifier.js';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

/** The fixed title and body of one push. */
interface IPushText {
  readonly title: string;
  readonly body: string;
}

/** Every push's words; nothing a caller passes is added to them. */
const PUSH_TEXT = {
  importDone: { title: 'Bank import complete', body: 'Open the app for details.' },
  importIssues: { title: 'Bank import finished with issues', body: 'Open the app for details.' },
  error: { title: 'Bank import error', body: 'Check the importer for details.' },
  message: { title: 'Israeli Bank Importer', body: 'You have a new notification.' },
  otp: { title: 'OTP required', body: 'A bank needs a one-time code. Open the app to enter it.' },
} as const satisfies Record<string, IPushText>;

/** A single Expo push message. */
interface IExpoMessage {
  to: string;
  title: string;
  body: string;
  sound: 'default';
  data?: Record<string, string>;
}

/** Sends import notifications to the mobile app via Expo Push. */
export default class ExpoPushNotifier implements INotifier {
  /**
   * Creates an ExpoPushNotifier over the given token store.
   * @param store - Registry of Expo push tokens.
   */
  constructor(private readonly store: DeviceTokenStore) {}

  /**
   * Tells every registered device that an import finished, and whether a bank
   * failed. The counts and bank details stay with the importer.
   * @param summary - The import summary; only whether a bank failed is sent.
   */
  public async sendSummary(summary: IImportSummary): Promise<void> {
    await this.send(summary.failedBanks > 0 ? PUSH_TEXT.importIssues : PUSH_TEXT.importDone);
  }

  /**
   * Tells every registered device that an import error happened. Takes no
   * text: the error stays with the importer.
   */
  public async sendError(): Promise<void> {
    await this.send(PUSH_TEXT.error);
  }

  /**
   * Tells every registered device there is a new notification. Takes no text:
   * the message stays with the importer and its other channels.
   */
  public async sendMessage(): Promise<void> {
    await this.send(PUSH_TEXT.message);
  }

  /**
   * Prompts every registered device for an OTP. The data payload carries only
   * the request id, so the app can open its OTP screen; the app reads which
   * bank asks from the pending request on the portal.
   * @param requestId - The pending OTP request id.
   */
  public async sendOtpRequest(requestId: string): Promise<void> {
    await this.send(PUSH_TEXT.otp, { type: 'otp', requestId });
  }

  /**
   * Reads the registered tokens and posts one message to each via Expo Push.
   * @param text - The push's fixed title and body.
   * @param data - Optional data payload delivered with the notification.
   */
  private async send(text: IPushText, data?: Record<string, string>): Promise<void> {
    const tokens = this.store.list();
    if (tokens.length === 0) return;
    const content = { title: text.title, body: text.body, data };
    const messages = tokens.map(
      (token): IExpoMessage => ExpoPushNotifier.buildMessage(token, content),
    );
    await ExpoPushNotifier.post(messages);
  }

  /**
   * Builds one Expo push message, attaching the data payload only when present.
   * @param token - The device push token.
   * @param content - The message content.
   * @param content.title - Notification title.
   * @param content.body - Notification body.
   * @param content.data - Optional data payload.
   * @returns The Expo push message.
   */
  private static buildMessage(
    token: string, content: { title: string; body: string; data?: Record<string, string> },
  ): IExpoMessage {
    const base: IExpoMessage = { to: token, title: content.title, body: content.body, sound: 'default' };
    return content.data ? { ...base, data: content.data } : base;
  }

  /**
   * Posts the messages to the Expo Push API, logging (not throwing) on failure.
   * @param messages - The Expo push messages to deliver.
   */
  private static async post(messages: IExpoMessage[]): Promise<void> {
    try {
      const response = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(messages),
      });
      if (!response.ok) {
        getLogger().warn(`Expo push failed with status ${String(response.status)}`);
      }
    } catch (error: unknown) {
      getLogger().warn(`Expo push error: ${errorMessage(error)}`);
    }
  }
}
