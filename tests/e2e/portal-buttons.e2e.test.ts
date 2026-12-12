/**
 * Portal buttons E2E — per-button validation for the manifest-driven config
 * portal, covering interactions NOT already exercised by portal-ui /
 * portal-google / portal-mobile.
 *
 * A real Camoufox (Firefox) browser drives the real served SPA against the real
 * in-process portal server, so every assertion reflects what a user actually
 * sees and what is persisted to disk. Each test seeds its own portal, opens its
 * own browser context, and tears everything down in `finally`.
 *
 * Buttons / interactions covered (one focused test each):
 *  1. Enter key in #pw logs in (app.js binds keydown Enter → login()).
 *  2. A target row's "Remove target" button shrinks the targets array.
 *  3. The per-bank `select[data-add-field]` adds an optional catalog field.
 *  4. A list field's "+ Add" / "✕" buttons add and remove an item.
 *  5. A `list` section's "+ Add" primary button and a card's "Remove" button.
 *  6. A secret input's reveal toggle flips type password ⇄ text.
 *  7. A section `doc` renders a safe external "Read the documentation" link.
 *  8. Add-bank happy path: click an addable master-list row + fill required +
 *     valid target UUID + Save persists the bank with its secret split into
 *     credentials.json.
 *  9. Clicking an already-added bank row re-selects it (no duplicate card) and
 *     the search box filters the master list.
 * 10. Saving an incomplete bank surfaces a per-field problem list, flags the
 *     offending inputs (aria-invalid), and persists nothing.
 * 11. Changing a bank password persists the NEW secret to credentials.json.
 * 12. The Telegram "Allowed user ids" list's "+ Add" button persists a typed id.
 * 13. Saving a webhook-only config from the Alerts page writes no empty
 *     Telegram block, although the page renders the Telegram group.
 *
 * Design notes / no skips: every gap has real manifest support, so nothing is
 * skipped. For test 4 the representative non-Google list field is the OBJECT
 * list `categorization.translations` (reachable directly in the Categories
 * section). The pure-scalar lists are the Google-only `allowedEmails` (hidden
 * unless authMode is google), `spendingWatch.watchPayees` (nested in the
 * section-list already covered by test 5) and the Telegram `allowedUserIds`
 * (test 12). The add/remove buttons share one code path (`listFieldNode` /
 * `listItemNode`) for scalar and object lists, so the object list fully
 * exercises the buttons under test.
 */

import { readFileSync, rmSync } from 'node:fs';

import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  fakeBankConfig, fakeBankTarget, fakeImporterConfig, fakeTelegramConfig,
} from '../helpers/factories.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { addBank, gotoBanks, selectBank } from './helpers/banksPom.js';
import {
  type IPortalServer, launchPortalBrowser, PORTAL_PASSWORD, setValue, startSeededPortal,
} from './helpers/portalHarness.js';

/** Base GitHub docs URL the portal builds every section doc link from. */
const DOC_BASE =
  'https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/';

const DISCOUNT_PASSWORD = 'discount-secret-xyz';
const TARGET_A = '11111111-1111-4111-8111-111111111111';
const TARGET_B = '22222222-2222-4222-8222-222222222222';
const HEBREW_PAYEE = 'מכולת השכונה';
const ENGLISH_PAYEE = 'Neighborhood Grocery';
const TELEGRAM_USER_ID = '123456789';
const WEBHOOK_URL = 'https://example.com/importer-webhook';

/** Minimal typed view of the split config file on disk (settings half). */
interface ISplitFile {
  banks?: Record<string, {
    targets?: unknown[];
    twoFactorTimeout?: number;
    username?: string;
    password?: string;
  }>;
  spendingWatch?: { alertFromAmount?: number; numOfDayToCount?: number }[];
  categorization?: { translations?: { fromPayee?: string; toPayee?: string }[] };
  notifications?: {
    telegram?: { allowedUserIds?: unknown[] };
    webhook?: { format?: string };
  };
}

let browser: Browser;

beforeAll(async () => { browser = await launchPortalBrowser(); }, 120_000);
afterAll(async () => { await browser?.close(); });

// Guarantee plaintext credentials regardless of any CREDENTIALS_ENCRYPTION_PASSWORD
// picked up from .env.e2e or a prior test (settings reads stay unaffected either way).
// The original value is snapshotted and restored so this file never leaks env state
// into another suite sharing the same worker.
const ORIGINAL_ENCRYPTION_PASSWORD = process.env.CREDENTIALS_ENCRYPTION_PASSWORD;
beforeEach(() => { delete process.env.CREDENTIALS_ENCRYPTION_PASSWORD; });
afterEach(() => {
  if (ORIGINAL_ENCRYPTION_PASSWORD === undefined) delete process.env.CREDENTIALS_ENCRYPTION_PASSWORD;
  else process.env.CREDENTIALS_ENCRYPTION_PASSWORD = ORIGINAL_ENCRYPTION_PASSWORD;
});

/**
 * Builds a deterministic seed: one known "discount" bank with a single target.
 * @returns An importer config with a pinned secret + target.
 */
function seedConfig(): IImporterConfig {
  return fakeImporterConfig({
    banks: {
      discount: fakeBankConfig({
        password: DISCOUNT_PASSWORD,
        daysBack: 10,
        targets: [fakeBankTarget({ actualAccountId: TARGET_A })],
      }),
    },
  });
}

/**
 * Builds a seed whose discount bank carries two valid Actual targets.
 * @returns An importer config used by the target-removal flow.
 */
function seedTwoTargets(): IImporterConfig {
  return fakeImporterConfig({
    banks: {
      discount: fakeBankConfig({
        password: DISCOUNT_PASSWORD,
        daysBack: 10,
        targets: [
          fakeBankTarget({ actualAccountId: TARGET_A }),
          fakeBankTarget({ actualAccountId: TARGET_B }),
        ],
      }),
    },
  });
}

/**
 * Builds a seed whose alerts go to a Telegram group chat with no allowlist yet.
 * @returns An importer config with Telegram notifications enabled.
 */
function seedTelegramGroup(): IImporterConfig {
  return { ...seedConfig(), notifications: { enabled: true, telegram: fakeTelegramConfig() } };
}

/**
 * Builds a seed whose only alert channel is a webhook. The Alerts page still
 * renders the Telegram group, with an empty allowlist the user never fills in.
 * @returns An importer config with webhook-only notifications.
 */
function seedWebhookOnly(): IImporterConfig {
  return {
    ...seedConfig(),
    notifications: { enabled: true, webhook: { url: WEBHOOK_URL, format: 'plain' } },
  };
}

/**
 * Reads and parses the split settings JSON file from disk.
 * @param path - Absolute path to config.json.
 * @returns The parsed structure typed as {@link ISplitFile}.
 */
function readSplit(path: string): ISplitFile {
  return JSON.parse(readFileSync(path, 'utf8')) as ISplitFile;
}

/**
 * Locates a field control by its manifest dotted path (data-path attribute).
 * @param page - Active page.
 * @param path - Dotted config path, e.g. "banks.discount.password".
 * @returns A locator for that field's input/select.
 */
function byPath(page: Page, path: string): Locator {
  return page.locator(`[data-path="${path}"]`);
}

/**
 * Waits until the status bar reports a fresh successful save.
 *
 * Matches the success class (set only on completion) so a stale "Saved" left by
 * an earlier save in the same test cannot satisfy the wait prematurely.
 * @param page - Active page.
 */
async function expectSaved(page: Page): Promise<void> {
  await page.waitForSelector('#status.ok:has-text("Saved")', { timeout: 15_000 });
}

/**
 * Clicks the global Save button and waits for a fresh success status.
 *
 * The status bar is reset before the click so the wait observes THIS save's
 * completion, never a prior save's leftover "Saved" state (which would let the
 * subsequent disk read race the new write).
 * @param page - Active page on the authed app.
 */
async function save(page: Page): Promise<void> {
  await page.locator('#status').evaluate((el) => {
    el.textContent = '';
    el.setAttribute('class', 'status');
  });
  await page.click('#save');
  await expectSaved(page);
}

/**
 * Switches to a manifest section via the sidebar nav.
 * @param page - Active page.
 * @param key - Section key (e.g. "banks"; "" for General).
 */
async function gotoSection(page: Page, key: string): Promise<void> {
  await page.click(`#nav button[data-section="${key}"]`);
}

/**
 * Opens a fresh desktop context + page parked on the visible login form.
 * @param server - The running portal server.
 * @returns The new context and page on the login screen.
 */
async function openLogin(server: IPortalServer): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  // Destructive actions (remove target/list item/section card) are confirm()-guarded;
  // auto-accept so removal flows proceed (Playwright dismisses dialogs otherwise).
  page.on('dialog', (dialog) => { dialog.accept().catch((_err: unknown) => { /* already handled */ }); });
  await page.goto(server.baseUrl);
  await page.waitForSelector('#pw', { state: 'visible' });
  return { context, page };
}

/**
 * Submits the password login form and waits for the authed app shell.
 * @param page - Active page on the login screen.
 * @param password - Password to submit.
 */
async function loginOk(page: Page, password: string): Promise<void> {
  await page.fill('#pw', password);
  await page.click('#pw-btn');
  await page.waitForSelector('#app', { state: 'visible' });
}

/**
 * Opens a fresh context and logs in with the portal password.
 * @param server - The running portal server.
 * @returns The authed context + page on the app shell.
 */
async function authedPage(server: IPortalServer): Promise<{ context: BrowserContext; page: Page }> {
  const opened = await openLogin(server);
  await loginOk(opened.page, PORTAL_PASSWORD);
  return opened;
}

/**
 * Tears down a context + server and removes the seeded temp dir. Both handles
 * are optional so a test that failed during setup can still call teardown safely.
 * @param server - The running portal server, if it started.
 * @param context - The browser context to close, if it opened.
 */
async function teardown(
  server: IPortalServer | undefined, context: BrowserContext | undefined,
): Promise<void> {
  if (context) await context.close();
  if (server) {
    await server.app.close();
    rmSync(server.dir, { recursive: true, force: true });
  }
}

/**
 * Clicks the translations "+ Add" button and fills the new item's payees.
 * @param page - Active page on the Categories section.
 */
async function addTranslation(page: Page): Promise<void> {
  await page.click('[data-add="categorization.translations"]');
  await byPath(page, 'categorization.translations.0.fromPayee').fill(HEBREW_PAYEE);
  await byPath(page, 'categorization.translations.0.toPayee').fill(ENGLISH_PAYEE);
}

/**
 * Asserts exactly one persisted translation matching the given payees.
 * @param server - The running portal server.
 * @param fromPayee - Expected source (Hebrew) payee.
 * @param toPayee - Expected target (English) payee.
 */
function expectTranslation(server: IPortalServer, fromPayee: string, toPayee: string): void {
  const translations = readSplit(server.configPath).categorization?.translations;
  expect(translations).toHaveLength(1);
  expect(translations?.[0]?.fromPayee).toBe(fromPayee);
  expect(translations?.[0]?.toPayee).toBe(toPayee);
}

/**
 * Clicks "+ Add Watch" and fills the new rule's required amount + day window.
 * @param page - Active page on the spending-watch section.
 */
async function addSpendingWatch(page: Page): Promise<void> {
  await page.click('[data-add="spendingWatch"]');
  await byPath(page, 'spendingWatch.0.alertFromAmount').fill('500');
  await byPath(page, 'spendingWatch.0.numOfDayToCount').fill('7');
}

/**
 * Asserts exactly one persisted spending-watch rule with the expected values.
 * @param server - The running portal server.
 * @param alertFromAmount - Expected alert threshold.
 * @param numOfDayToCount - Expected day window.
 */
function expectSpendingWatch(
  server: IPortalServer, alertFromAmount: number, numOfDayToCount: number,
): void {
  const rules = readSplit(server.configPath).spendingWatch;
  expect(rules).toHaveLength(1);
  expect(rules?.[0]?.alertFromAmount).toBe(alertFromAmount);
  expect(rules?.[0]?.numOfDayToCount).toBe(numOfDayToCount);
}

describe('Portal buttons E2E', () => {
  it('logs in when Enter is pressed in the password field', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await page.locator('#pw').fill(PORTAL_PASSWORD);
      await page.locator('#pw').press('Enter');
      await page.waitForSelector('#app', { state: 'visible' });
      expect(await page.locator('#app').isVisible()).toBe(true);
    } finally {
      await teardown(server, context);
    }
  }, 90_000);

  it('removes a bank target and persists the smaller targets array', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedTwoTargets());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoBanks(page);
      const targets = page.locator('[data-bank="discount"] .target');
      expect(await targets.count()).toBe(2);

      await targets.last().locator('button:has-text("Remove target")').click();
      await byPath(page, 'banks.discount.targets.1').waitFor({ state: 'detached' });
      expect(await targets.count()).toBe(1);

      await save(page);
      expect(readSplit(server.configPath).banks?.discount?.targets).toHaveLength(1);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('adds an optional bank field via the add-field dropdown and persists it', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoBanks(page);
      const field = byPath(page, 'banks.discount.twoFactorTimeout');
      expect(await field.count()).toBe(0);

      await page.selectOption('select[data-add-field="discount"]', 'twoFactorTimeout');
      await field.waitFor({ state: 'visible' });
      await setValue(field, '120');

      await save(page);
      expect(readSplit(server.configPath).banks?.discount?.twoFactorTimeout).toBe(120);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('adds then removes a translation list item, persisting each change', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoSection(page, 'categorization');
      const items = page.locator('[data-path="categorization.translations"] .list-item');
      expect(await items.count()).toBe(0);

      await addTranslation(page);
      expect(await items.count()).toBe(1);
      await save(page);
      expectTranslation(server, HEBREW_PAYEE, ENGLISH_PAYEE);

      await items.first().locator('button.danger').click();
      await byPath(page, 'categorization.translations.0.fromPayee').waitFor({ state: 'detached' });
      expect(await items.count()).toBe(0);

      await save(page);
      expect(readSplit(server.configPath).categorization?.translations ?? []).toHaveLength(0);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('adds then removes a spendingWatch section card, persisting each change', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoSection(page, 'spendingWatch');
      const cards = page.locator('[data-item^="spendingWatch."]');
      expect(await cards.count()).toBe(0);

      await addSpendingWatch(page);
      await save(page);
      expectSpendingWatch(server, 500, 7);

      await page.locator('[data-item="spendingWatch.0"] .card-head button').click();
      await page.locator('[data-item="spendingWatch.0"]').waitFor({ state: 'detached' });
      expect(await cards.count()).toBe(0);

      await save(page);
      expect(readSplit(server.configPath).spendingWatch ?? []).toHaveLength(0);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('toggles a bank secret input between hidden and revealed', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoBanks(page);
      const secret = byPath(page, 'banks.discount.password');
      const reveal = page.locator('[data-bank="discount"] .secret')
        .filter({ has: secret }).locator('button.reveal');

      expect(await secret.getAttribute('type')).toBe('password');
      await reveal.click();
      expect(await secret.getAttribute('type')).toBe('text');
      await reveal.click();
      expect(await secret.getAttribute('type')).toBe('password');
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('renders a documentation link with safe external-link attributes', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoBanks(page);
      const doc = page.locator('#view a.doc');
      await doc.waitFor({ state: 'visible' });

      expect(await doc.getAttribute('target')).toBe('_blank');
      expect(await doc.getAttribute('rel')).toBe('noopener');
      const href = await doc.getAttribute('href');
      expect(href?.startsWith(DOC_BASE)).toBe(true);
      expect(href?.endsWith('configuration/banks.md')).toBe(true);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('adds a bank via the dropdown, fills its fields + target, and persists it (secret split out)',
    async () => {
      let server: IPortalServer | undefined;
      let context: BrowserContext | undefined;
      try {
        server = await startSeededPortal(seedConfig());
        const opened = await authedPage(server);
        context = opened.context;
        const { page } = opened;
        await gotoBanks(page);
        expect(await page.locator('[data-bank="leumi"]').count()).toBe(0);

        await addBank(page, 'leumi');

        await byPath(page, 'banks.leumi.username').fill('leumi-user');
        await byPath(page, 'banks.leumi.password').fill('leumi-secret-42');
        await byPath(page, 'banks.leumi.targets.0.actualAccountId').fill(TARGET_B);

        await save(page);

        // The settings half keeps the bank + target but NOT the plaintext secret.
        const settings = readSplit(server.configPath);
        expect(settings.banks?.leumi?.targets).toHaveLength(1);
        expect(settings.banks?.leumi?.password).toBeUndefined();
        // The secret is split out into the credentials half.
        expect(readSplit(server.credsPath).banks?.leumi?.password).toBe('leumi-secret-42');
      } finally {
        await teardown(server, context);
      }
    }, 120_000);

  it('selects an already-added bank row without creating a duplicate card', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoBanks(page);

      // The seeded discount bank shows as added; clicking its row re-selects it
      // (for review/edit) rather than templating a second card.
      const discountRow = page.locator('[data-bank-row="discount"]');
      expect(await discountRow.getAttribute('data-bank-added')).toBe('true');
      await selectBank(page, 'discount');
      expect(await page.locator('.card[data-bank]').count()).toBe(1);
      expect(await page.locator('[data-bank="discount"]').count()).toBe(1);

      // The search box narrows the master list to matching rows.
      await page.fill('#bank-search', 'discount');
      await page.locator('[data-bank-row="leumi"]').waitFor({ state: 'detached' });
      expect(await page.locator('[data-bank-row="discount"]').count()).toBe(1);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('surfaces which fields are missing when an incomplete bank is saved, persisting nothing',
    async () => {
      let server: IPortalServer | undefined;
      let context: BrowserContext | undefined;
      try {
        server = await startSeededPortal(seedConfig());
        const opened = await authedPage(server);
        context = opened.context;
        const { page } = opened;
        await gotoBanks(page);
        await addBank(page, 'leumi');

        // Save with leumi's required credentials + target account left empty.
        await page.locator('#status').evaluate((node) => {
          node.textContent = '';
          node.setAttribute('class', 'status');
        });
        await page.click('#save');
        await page.waitForSelector('#status.err', { timeout: 15_000 });

        // A readable per-problem list is shown, not one opaque semicolon line.
        expect(await page.locator('#status .error-list li').count()).toBeGreaterThan(0);
        // The empty required inputs + target account are flagged for the user.
        expect(await byPath(page, 'banks.leumi.username').getAttribute('aria-invalid')).toBe('true');
        expect(await byPath(page, 'banks.leumi.targets.0.actualAccountId')
          .getAttribute('aria-invalid')).toBe('true');

        // Nothing persisted: disk still carries only the seeded discount bank.
        const settings = readSplit(server.configPath);
        expect(settings.banks?.leumi).toBeUndefined();
        expect(settings.banks?.discount).toBeDefined();
      } finally {
        await teardown(server, context);
      }
    }, 120_000);

  it('persists a changed bank password as the new secret in credentials.json', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoBanks(page);
      await byPath(page, 'banks.discount.password').fill('NEW-password-123');
      await save(page);
      expect(readSplit(server.credsPath).banks?.discount?.password).toBe('NEW-password-123');
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('adds a Telegram allowed user id and persists it', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedTelegramGroup());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoSection(page, 'notifications');
      await page.click('[data-add="notifications.telegram.allowedUserIds"]');
      await byPath(page, 'notifications.telegram.allowedUserIds.0').fill(TELEGRAM_USER_ID);

      await save(page);
      expect(readSplit(server.configPath).notifications?.telegram?.allowedUserIds)
        .toEqual([TELEGRAM_USER_ID]);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('saves a webhook-only config from the Alerts page without an empty Telegram block', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedWebhookOnly());
      const opened = await authedPage(server);
      context = opened.context;
      const { page } = opened;
      await gotoSection(page, 'notifications');
      await byPath(page, 'notifications.telegram.allowedUserIds').waitFor({ state: 'visible' });

      await save(page);
      const notifications = readSplit(server.configPath).notifications;
      expect(notifications).not.toHaveProperty('telegram');
      expect(notifications?.webhook?.format).toBe('plain');
    } finally {
      await teardown(server, context);
    }
  }, 120_000);
});
