/**
 * Portal UI E2E — validates the manifest-driven config portal "as a user uses
 * it in real time".
 *
 * A real Camoufox (Firefox) browser drives the real served SPA against the real
 * in-process portal server. The entire UI is rendered from the server's Config
 * Manifest, so these flows also prove the single-source-of-truth design: nav,
 * fields, bank cards, targets and a manifest-only field (delayBetweenBanks) all
 * render + persist with no UI-specific code.
 *
 * Always runs — never skipped. The browser is the product's own Camoufox build.
 */

import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';

import Fastify, { type FastifyInstance } from 'fastify';
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { fakeBankConfig, fakeBankTarget, fakeImporterConfig } from '../helpers/factories.js';
import openDeviceTokenStore from '../../src/Services/Notifications/DeviceTokenStoreWiring.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { addBank, gotoBanks, removeBank, selectBank } from './helpers/banksPom.js';
import {
  type IPortalServer, launchPortalBrowser, PORTAL_PASSWORD, setValue, startSeededPortal,
} from './helpers/portalHarness.js';

const DISCOUNT_PASSWORD = 'discount-secret-xyz';
const DISCOUNT_TARGET_ID = '11111111-1111-4111-8111-111111111111';
const NEW_TARGET_ID = '22222222-2222-4222-8222-222222222222';
const LEUMI_TARGET_ID = '33333333-3333-4333-8333-333333333333';
const PHONE_TOKEN = 'ExponentPushToken[e2ePortalUiPhone]';
const PHONE_ID = createHash('sha256').update(PHONE_TOKEN).digest('hex').slice(0, 12);

/** Minimal typed view of the split config/credentials files on disk. */
interface ISplitFile {
  encrypted?: boolean;
  delayBetweenBanks?: number;
  banks?: Record<string, {
    daysBack?: number;
    username?: string;
    password?: string;
    targets?: unknown[];
  }>;
}

let browser: Browser;

beforeAll(async () => { browser = await launchPortalBrowser(); }, 120_000);
afterAll(async () => { await browser?.close(); });

// Guarantee plaintext credentials for non-encryption tests regardless of any
// CREDENTIALS_ENCRYPTION_PASSWORD picked up from .env.e2e or a prior test, then
// restore the original so this suite never pollutes sibling E2E suites.
const ORIGINAL_ENCRYPTION_PASSWORD = process.env.CREDENTIALS_ENCRYPTION_PASSWORD;
beforeEach(() => { delete process.env.CREDENTIALS_ENCRYPTION_PASSWORD; });
afterEach(() => {
  if (ORIGINAL_ENCRYPTION_PASSWORD === undefined) delete process.env.CREDENTIALS_ENCRYPTION_PASSWORD;
  else process.env.CREDENTIALS_ENCRYPTION_PASSWORD = ORIGINAL_ENCRYPTION_PASSWORD;
});

/**
 * Builds a deterministic, offline-valid seed: one known "discount" bank.
 * @returns An importer config with pinned secret + target values.
 */
function seedConfig(): IImporterConfig {
  return fakeImporterConfig({
    banks: {
      discount: fakeBankConfig({
        password: DISCOUNT_PASSWORD,
        daysBack: 10,
        targets: [fakeBankTarget({ actualAccountId: DISCOUNT_TARGET_ID })],
      }),
    },
  });
}

/**
 * Reads and parses a split config/credentials JSON file from disk.
 * @param path - Absolute path to the JSON file.
 * @returns The parsed structure typed as {@link ISplitFile}.
 */
function readSplit(path: string): ISplitFile {
  return JSON.parse(readFileSync(path, 'utf8')) as ISplitFile;
}

/**
 * Locates a field input by its manifest dotted path (data-path attribute).
 * @param page - Active page.
 * @param path - Dotted config path, e.g. "banks.discount.daysBack".
 * @returns A locator for that field's input/select.
 */
function byPath(page: Page, path: string): Locator {
  return page.locator(`[data-path="${path}"]`);
}

/**
 * Waits for an input to render, then asserts its current value.
 * @param locator - Locator resolving to a single input.
 * @param value - Expected input value.
 */
async function expectValue(locator: Locator, value: string): Promise<void> {
  await locator.waitFor({ state: 'visible' });
  expect(await locator.inputValue()).toBe(value);
}

/**
 * Asserts a secret field renders in its masked "keep current" state: an empty
 * input carrying the unchanged-secret placeholder. The server never sends the
 * real secret to the browser; leaving the field blank preserves it on save
 * (the preserved value is separately asserted from disk).
 * @param locator - Locator resolving to the secret input.
 */
async function expectMaskedSecret(locator: Locator): Promise<void> {
  await locator.waitFor({ state: 'visible' });
  expect(await locator.inputValue()).toBe('');
  expect(await locator.getAttribute('placeholder')).toContain('unchanged');
}

/**
 * Waits until the status bar reports a successful save.
 * @param page - Active page.
 */
async function expectSaved(page: Page): Promise<void> {
  await page.waitForSelector('#status:has-text("Saved")', { timeout: 15_000 });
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
 * Clicks a bank card's "+ Add target" and fills the new target's account id.
 * @param page - Active page.
 * @param bankId - Bank id whose card receives the target.
 * @param accountId - Valid UUID to write into the new target.
 */
async function addTarget(page: Page, bankId: string, accountId: string): Promise<void> {
  const card = page.locator(`[data-bank="${bankId}"]`);
  await card.locator(`[data-add-target="${bankId}"]`).click();
  await card.locator('.target').last()
    .locator('input[data-path$=".actualAccountId"]').fill(accountId);
}

/**
 * Opens a fresh desktop browser context + page pointed at the portal login.
 * @param server - The running portal server.
 * @returns The new context and page (page parked on the visible login form).
 */
async function openLogin(server: IPortalServer): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  // Destructive actions (remove bank/target/list item) are confirm()-guarded;
  // auto-accept so removal flows proceed (Playwright dismisses dialogs otherwise).
  page.on('dialog', (dialog) => { dialog.accept().catch((_err: unknown) => { /* already handled */ }); });
  await page.goto(server.baseUrl);
  await page.waitForSelector('#pw', { state: 'visible' });
  return { context, page };
}

/**
 * Fills + submits the login form without waiting for success.
 * @param page - Active page on the login screen.
 * @param password - Password to submit.
 */
async function fieldLogin(page: Page, password: string): Promise<void> {
  await page.fill('#pw', password);
  await page.click('#pw-btn');
}

/**
 * Submits the password login form and waits for the authed app shell to render.
 * @param page - Active page on the login screen.
 * @param password - Password to submit.
 */
async function loginOk(page: Page, password: string): Promise<void> {
  await fieldLogin(page, password);
  await page.waitForSelector('#app', { state: 'visible' });
}

/**
 * Re-opens the portal in the same browser context (the session cookie persists),
 * simulating a user returning to the page. Uses a fresh navigation rather than
 * page.reload(), which does not reliably commit in headless Camoufox/Firefox.
 * @param page - Active page.
 * @param server - The running portal server.
 */
async function reopen(page: Page, server: IPortalServer): Promise<void> {
  await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#app', { state: 'visible' });
}

/**
 * Starts a page on another port of the portal's host that frames the portal
 * next to a control frame of its own. The host is the same, so the browser
 * treats the page as same-site and sends the portal's session cookie into the
 * frame: only the portal's own headers can keep it out.
 * @param portalUrl - Base URL of the running portal.
 * @returns The framing server and the URL of its page.
 */
async function startFramer(portalUrl: string): Promise<{ framer: FastifyInstance; url: string }> {
  const framer = Fastify({ logger: false });
  const page = `<iframe id="control-frame" src="/inner"></iframe><iframe id="portal-frame" src="${portalUrl}/"></iframe>`;
  framer.get('/', (_req, reply) => reply.type('text/html').send(page));
  framer.get('/inner', (_req, reply) => reply.type('text/html').send('<p id="inner">framed</p>'));
  const url = await framer.listen({ host: '127.0.0.1', port: 0 });
  return { framer, url };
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

describe('Portal UI E2E', () => {
  it('logs in, edits a field, adds a bank + target, saves, and persists', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page, PORTAL_PASSWORD);
      await gotoBanks(page);
      await expectMaskedSecret(byPath(page, 'banks.discount.password'));

      await setValue(byPath(page, 'banks.discount.daysBack'), '30');
      await addTarget(page, 'discount', NEW_TARGET_ID);

      await addBank(page, 'leumi');
      await byPath(page, 'banks.leumi.username').fill('leumi-user');
      await byPath(page, 'banks.leumi.password').fill('leumi-secret');
      await byPath(page, 'banks.leumi.targets.0.actualAccountId').fill(LEUMI_TARGET_ID);

      await page.click('#save');
      await expectSaved(page);

      await reopen(page, server);
      await gotoBanks(page);
      await expectValue(byPath(page, 'banks.discount.daysBack'), '30');
      await expectMaskedSecret(byPath(page, 'banks.discount.password'));
      // leumi round-trips as an added master-list row; selecting it re-renders
      // its detail card (only the selected bank's card is present at a time).
      expect(await page.locator('[data-bank-row="leumi"][data-bank-added="true"]').count()).toBe(1);
      await selectBank(page, 'leumi');

      const cfg = readSplit(server.configPath);
      const creds = readSplit(server.credsPath);
      expect(cfg.banks?.discount?.daysBack).toBe(30);
      expect(cfg.banks?.discount?.password).toBeUndefined();
      expect(cfg.banks?.leumi).toBeDefined();
      expect(cfg.banks?.discount?.targets).toHaveLength(2);
      expect(creds.banks?.discount?.password).toBe(DISCOUNT_PASSWORD);
      expect(creds.banks?.leumi?.password).toBe('leumi-secret');
      expect(creds.banks?.leumi?.username).toBe('leumi-user');
      expect(cfg.banks?.leumi?.username).toBeUndefined();
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('renders + persists a manifest-only field added with no UI changes', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page, PORTAL_PASSWORD);

      await gotoSection(page, '');
      await byPath(page, 'delayBetweenBanks').fill('7000');
      await page.click('#save');
      await expectSaved(page);

      await reopen(page, server);
      await gotoSection(page, '');
      await expectValue(byPath(page, 'delayBetweenBanks'), '7000');

      expect(readSplit(server.configPath).delayBetweenBanks).toBe(7000);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('rejects an incorrect password and keeps the app hidden', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await fieldLogin(page, 'wrong-password');
      await page.waitForSelector('#login-err:has-text("Invalid")', { timeout: 15_000 });
      expect(await page.locator('#app').isHidden()).toBe(true);
    } finally {
      await teardown(server, context);
    }
  }, 90_000);

  it('encrypts credentials.json when CREDENTIALS_ENCRYPTION_PASSWORD is set', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page, PORTAL_PASSWORD);
      await gotoBanks(page);
      await setValue(byPath(page, 'banks.discount.daysBack'), '21');

      process.env.CREDENTIALS_ENCRYPTION_PASSWORD = 'e2e-encrypt-pass';
      try {
        await page.click('#save');
        await expectSaved(page);
      } finally {
        delete process.env.CREDENTIALS_ENCRYPTION_PASSWORD;
      }

      const creds = readSplit(server.credsPath);
      const cfg = readSplit(server.configPath);
      expect(creds.encrypted).toBe(true);
      expect(creds.banks).toBeUndefined();
      expect(cfg.banks?.discount?.daysBack).toBe(21);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('removes a bank and persists its deletion', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page, PORTAL_PASSWORD);
      await gotoBanks(page);

      await addBank(page, 'hapoalim');
      await removeBank(page, 'hapoalim');
      expect(await page.locator('[data-bank="hapoalim"]').count()).toBe(0);

      await page.click('#save');
      await expectSaved(page);

      const cfg = readSplit(server.configPath);
      expect(cfg.banks?.hapoalim).toBeUndefined();
      expect(cfg.banks?.discount).toBeDefined();
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('lists a registered phone under Portal and removes it from the registry', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page, PORTAL_PASSWORD);
      const registered = await page.request.post(`${server.baseUrl}/api/devices`, {
        data: { token: PHONE_TOKEN },
      });
      expect(registered.status()).toBe(200);
      // The importer pushes to exactly what this registry lists.
      expect(openDeviceTokenStore().list()).toContain(PHONE_TOKEN);

      await gotoSection(page, 'portal');
      const row = page.locator(`[data-device="${PHONE_ID}"]`);
      await row.getByRole('button', { name: `Remove push device ${PHONE_ID}` }).click();
      await row.waitFor({ state: 'detached' });

      expect(openDeviceTokenStore().list()).not.toContain(PHONE_TOKEN);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('refuses to show the signed-in portal inside a frame on another port of its host', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    let framer: FastifyInstance | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page, PORTAL_PASSWORD);
      const started = await startFramer(server.baseUrl);
      framer = started.framer;
      const portalPage = `${server.baseUrl}/`;

      const [answer] = await Promise.all([
        page.waitForResponse((res) => res.url() === portalPage),
        page.goto(started.url, { waitUntil: 'load' }),
      ]);
      const sent = await answer.request().allHeaders();

      // The sign-in already loaded this page, so the browser may revalidate it.
      expect([200, 304]).toContain(answer.status());
      expect(sent.cookie).toContain('portal_session=');
      expect(await page.frameLocator('#control-frame').locator('#inner').count()).toBe(1);
      expect(await page.frameLocator('#portal-frame').locator('#app').count()).toBe(0);
    } finally {
      await framer?.close();
      await teardown(server, context);
    }
  }, 120_000);
});
