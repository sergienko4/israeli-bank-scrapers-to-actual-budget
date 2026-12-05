/**
 * Portal auth-affordance E2E — regression coverage for two reported bugs:
 *
 *  1. "Log out does not work": POST /auth/logout used to be sent with an empty
 *     body AND a content-type of application/json, tripping Fastify's empty-JSON
 *     guard (400), so the session cookie was never cleared. The frontend fix only
 *     declares a JSON content-type when a body exists; this test proves logout
 *     returns 200 and the session is actually gone (a fresh visit lands back on
 *     the login form instead of auto-loading the app).
 *  2. "Google config showed before it was selected": the manifest now gates the
 *     Google OAuth group behind `showWhen: authMode in {google, both}`, so the
 *     group must be hidden under password auth and appear only once the user
 *     switches the auth mode to Google (and hide again when switched back).
 *
 * A real Camoufox (Firefox) browser drives the real served SPA against the real
 * in-process portal server. Always runs — never skipped.
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';

import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { fakeBankConfig, fakeBankTarget, fakeImporterConfig } from '../helpers/factories.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import {
  type IPortalServer, launchPortalBrowser, PORTAL_PASSWORD, startSeededPortal,
} from './helpers/portalHarness.js';

let browser: Browser;

beforeAll(async () => { browser = await launchPortalBrowser(); }, 120_000);
afterAll(async () => { await browser?.close(); });

/**
 * Builds a deterministic, offline-valid seed whose portal section starts in
 * password auth mode, so the Google OAuth group is hidden until selected.
 * @returns An importer config the password-mode portal can serve.
 */
function seedConfig(): IImporterConfig {
  return fakeImporterConfig({
    banks: { discount: fakeBankConfig({ targets: [fakeBankTarget()] }) },
    portal: {
      enabled: true, host: '127.0.0.1', port: 8080,
      authMode: 'password', sessionSecret: 'seed-portal-session-secret-0123456789',
    },
  });
}

/**
 * Locates a manifest field/group by its dotted data-path attribute.
 * @param page - Active page.
 * @param path - Dotted config path (e.g. "portal.google.clientId").
 * @returns A locator for that node.
 */
function byPath(page: Page, path: string): Locator {
  return page.locator(`[data-path="${path}"]`);
}

/**
 * Opens a fresh desktop context + page parked on the visible login form.
 * @param server - The running portal server.
 * @returns The new context and page.
 */
async function openLogin(server: IPortalServer): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  await page.goto(server.baseUrl);
  await page.waitForSelector('#pw', { state: 'visible' });
  return { context, page };
}

/**
 * Submits the password login form and waits for the authed app shell to render.
 * @param page - Active page on the login screen.
 */
async function loginOk(page: Page): Promise<void> {
  await page.fill('#pw', PORTAL_PASSWORD);
  await page.click('#pw-btn');
  await page.waitForSelector('#app', { state: 'visible' });
}

/**
 * Navigates to a manifest section via the sidebar nav.
 * @param page - Active page.
 * @param key - Section key (e.g. "portal").
 */
async function gotoSection(page: Page, key: string): Promise<void> {
  await page.click(`#nav button[data-section="${key}"]`);
}

/**
 * Tears down whatever setup produced, removing the seeded temp dir.
 *
 * Both arguments may be undefined when a test failed partway through setup; the
 * guards keep teardown a no-op for resources that were never created.
 * @param server - The running portal server, when one was started.
 * @param context - The browser context to close, when one was opened.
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

describe('Portal auth-affordance E2E', () => {
  it('password mode shows the password field and hides the Google button', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      // A1 gating: password auth must offer ONLY the password factor.
      expect(await page.locator('#pw').isVisible()).toBe(true);
      expect(await page.locator('#google-btn').isHidden()).toBe(true);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('logs out cleanly (200) and clears the session', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page);

      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/auth/logout')),
        page.click('#logout'),
      ]);
      expect(res.status()).toBe(200);

      // app.js reloads the page after a successful logout; that reload is itself
      // the fresh, cookie-cleared visit we assert on. Waiting for it (rather than
      // racing it with a second page.goto, which aborts as NS_BINDING_ABORTED)
      // lands on the login form — a still-valid cookie would auto-load the app
      // shell instead of the password prompt.
      await page.waitForSelector('#pw', { state: 'visible' });
      expect(await page.locator('#app').isHidden()).toBe(true);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('rejects a copied session after logout and clears the browser cookie', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page);

      const copied = (await context.cookies())
        .find((cookie) => cookie.name === 'portal_session');
      if (!copied) throw new Error('portal_session cookie was not set');

      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/auth/logout')),
        page.click('#logout'),
      ]);
      expect(res.status()).toBe(200);
      await page.waitForSelector('#pw', { state: 'visible' });

      const afterLogout = (await context.cookies())
        .find((cookie) => cookie.name === 'portal_session');
      expect(afterLogout).toBeUndefined();

      const replay = await fetch(`${server.baseUrl}/api/config`, {
        headers: { cookie: `portal_session=${copied.value}` },
      });
      expect(replay.status).toBe(401);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);

  it('keeps the cookie when logout cannot persist either store', async () => {
    const epochPath = process.env.SESSION_EPOCH_PATH ?? '';
    const revocationsPath = process.env.SESSION_REVOCATIONS_PATH ?? '';
    let epochBackup: string | undefined;
    let revocationsBackup: string | undefined;
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      epochBackup = readFileSync(epochPath, 'utf8');
      revocationsBackup = readFileSync(revocationsPath, 'utf8');
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page);

      writeFileSync(epochPath, 'not-json{');
      writeFileSync(revocationsPath, 'not-json{');
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/auth/logout')),
        page.click('#logout'),
      ]);
      expect(res.status()).toBe(500);
      const toast = page.locator('.toast');
      await toast.waitFor({ state: 'visible' });
      expect(await toast.textContent()).toContain('Logout could not');
      const cookie = (await context.cookies())
        .find((entry) => entry.name === 'portal_session');
      expect(cookie).toBeDefined();
    } finally {
      if (epochBackup !== undefined) writeFileSync(epochPath, epochBackup);
      if (revocationsBackup !== undefined) writeFileSync(revocationsPath, revocationsBackup);
      await teardown(server, context);
    }
  }, 120_000);

  it('hides the Google OAuth group until auth mode is Google', async () => {
    let server: IPortalServer | undefined;
    let context: BrowserContext | undefined;
    try {
      server = await startSeededPortal(seedConfig());
      const opened = await openLogin(server);
      context = opened.context;
      const { page } = opened;
      await loginOk(page);
      await gotoSection(page, 'portal');
      await byPath(page, 'portal.authMode').waitFor({ state: 'visible' });

      // Password mode: the Google group and its fields are not rendered at all.
      expect(await byPath(page, 'portal.google').count()).toBe(0);
      expect(await byPath(page, 'portal.google.clientId').count()).toBe(0);

      // Switch to Google: the group and its client-id field appear.
      await byPath(page, 'portal.authMode').selectOption('google');
      await byPath(page, 'portal.google.clientId').waitFor({ state: 'visible' });
      expect(await byPath(page, 'portal.google').count()).toBe(1);

      // Switch back to password: the group detaches again.
      await byPath(page, 'portal.authMode').selectOption('password');
      await byPath(page, 'portal.google').waitFor({ state: 'detached' });
      expect(await byPath(page, 'portal.google.clientId').count()).toBe(0);
    } finally {
      await teardown(server, context);
    }
  }, 120_000);
});
