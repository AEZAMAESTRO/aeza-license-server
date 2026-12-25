#!/usr/bin/env node
/**
 * FPS.ms daily free-server renewal.
 *
 * The free c.pico container ("aeza-license") expires 24 h after each renewal. Once the remaining time
 * drops below 24 h, the billing page offers an "Add 24 hours" button. Clicking it opens a Cloudflare
 * Turnstile check; when it passes the page POSTs /api/client/servers/{uuid}/billing/renew.
 *
 * Env:
 *   FPS_COOKIES        JSON array of Playwright cookies for panel.fps.ms (long-lived remember_web cookie)
 *   FPS_SERVER_UUID    b65cd2c6-e7f6-4350-b4ee-a3b090976fb1
 *   FPS_HEADLESS=1     run headless (CI uses xvfb-run with a headful browser instead — Turnstile prefers it)
 */
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const UUID = process.env.FPS_SERVER_UUID || 'b65cd2c6-e7f6-4350-b4ee-a3b090976fb1';
const BASE = 'https://panel.fps.ms';
const headless = process.env.FPS_HEADLESS === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getExpiry(page) {
  return await page.evaluate(async (uuid) => {
    try {
      const r = await fetch('/api/client/servers/' + uuid, { credentials: 'include', headers: { accept: 'application/json' } });
      if (!r.ok) return null;
      const j = await r.json();
      return { expiresAt: j.attributes.expires_at, autoRenew: j.attributes.auto_renew };
    } catch { return null; }
  }, UUID);
}

async function clickTurnstile(page) {
  // The widget lives in a challenges.cloudflare.com iframe. When it is interactive it has a checkbox.
  for (const f of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
    for (const sel of ['input[type=checkbox]', '#cf-stage', 'body']) {
      try { await f.locator(sel).first().click({ timeout: 800, force: true }); return true; } catch { /* next */ }
    }
  }
  return false;
}

async function attempt(browser, cookies, n) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', timezoneId: 'Europe/Amsterdam' });
  await context.addCookies(cookies);
  const page = await context.newPage();
  const log = (...a) => console.log(`[attempt ${n}]`, ...a);
  try {
    await page.goto(`${BASE}/server/${UUID}/billing`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    const bodyText = await page.locator('body').innerText();
    if (/Sign in with email|Welcome back|Create your account/i.test(bodyText.slice(0, 400)) && !/aeza-license|Free server/i.test(bodyText)) {
      log('! not logged in — the FPS cookie may have expired');
      return { status: 'auth' };
    }
    const before = await getExpiry(page);
    log('before:', JSON.stringify(before));
    const btn = page.getByRole('button', { name: /Add 24 hours/i }).first();
    const open = await btn.isVisible().catch(() => false);
    if (!open) {
      const note = (bodyText.match(/Available in[^\n]*|expires within[^\n]*/i) || [''])[0];
      log('window not open yet —', note);
      return { status: 'closed', before };
    }
    log('window open → clicking "Add 24 hours"');
    const renewed = page.waitForResponse((r) => /\/billing\/renew(\?|$)/.test(r.url()) && r.request().method() === 'POST', { timeout: 120000 });
    await btn.click();
    let done = false;
    const watcher = (async () => {
      for (let i = 0; i < 55 && !done; i++) {
        await sleep(2000);
        if (!done) await clickTurnstile(page).catch(() => {});
      }
    })();
    const resp = await renewed.catch((e) => null);
    done = true;
    await watcher;
    if (!resp) {
      log('no renew response (captcha timeout)');
      return { status: 'captcha-timeout', before };
    }
    const text = await resp.text();
    log('renew response:', resp.status(), text.slice(0, 200));
    await page.waitForTimeout(2000);
    const after = await getExpiry(page);
    log('after:', JSON.stringify(after));
    const ok = resp.ok() && after && before && new Date(after.expiresAt) - new Date(before.expiresAt) >= 12 * 3600 * 1000;
    if (ok) console.log(`RENEWED: ${before.expiresAt} → ${after.expiresAt}`);
    return { status: ok ? 'renewed' : 'failed', before, after, http: resp.status() };
  } finally {
    await context.close().catch(() => {});
  }
}

(async () => {
  if (!process.env.FPS_COOKIES) throw new Error('FPS_COOKIES is not set');
  const cookies = JSON.parse(process.env.FPS_COOKIES).map((c) => ({ ...c, path: c.path || '/', sameSite: c.sameSite || 'Lax' }));
  const browser = await chromium.launch({ headless, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  let result = null;
  try {
    for (let i = 1; i <= 3; i++) {
      result = await attempt(browser, cookies, i);
      if (result.status !== 'failed' && result.status !== 'captcha-timeout') break;
      console.log(`retrying after ${result.status}…`);
      await sleep(5000);
    }
  } finally { await browser.close().catch(() => {}); }
  console.log('RESULT', result && result.status);
  if (!result || ['failed', 'captcha-timeout', 'auth'].includes(result.status)) process.exit(1);
})().catch((e) => { console.error('RENEW ERROR', e); process.exit(1); });
