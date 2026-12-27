'use strict';
/**
 * Runs ONLY the Discord bot (no HTTP server) inside a GitHub Actions runner.
 * State (db.json + bot-config.json) is pulled from the private gist on boot and pushed back
 * periodically + on every change, so keys stay consistent with the licence API on Fly.
 *
 * Usage: node src/bot-runner.js
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { LicenseDB } = require('./db');
const { GistStore } = require('./persist');

const DATA_DIR = process.env.DATA_DIR || path.join(os.tmpdir(), 'aeza-bot-data');
const PEPPER = process.env.KEY_PEPPER || 'aeza-chess-pepper-v1';
const adminToken = process.env.ADMIN_TOKEN || '';

(async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const gist = new GistStore({
    gistId: process.env.STATE_GIST_ID || 'none', token: process.env.STATE_GIST_TOKEN || '',
    dataDir: DATA_DIR, files: ['db.json', 'bot-config.json'], log: (...a) => console.log(...a),
  });
  await gist.pull();
  const db = new LicenseDB({ dataDir: DATA_DIR, pepper: PEPPER });
  gist.watch();
  const flush = async () => { try { await gist.pushNow(); } catch { /* ignore */ } };
  process.on('SIGTERM', async () => { await flush(); process.exit(0); });
  process.on('SIGINT', async () => { await flush(); process.exit(0); });

  const { startBot } = require('./bot');
  const bot = startBot({
    db, adminToken, apiBase: process.env.API_BASE || 'https://aeza-chess-license.fly.dev',
    ownerIds: String(process.env.OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  });
  bot.once('clientReady', () => console.log('[bot-runner] connected; hosting on GitHub Actions'));
  // Keep the process alive even if Discord's socket hiccups: log the state every 10 minutes.
  setInterval(async () => {
    try { await gist.pushNow(); } catch { /* ignore */ }
    console.log(`[bot-runner] alive · ws=${bot.ws ? bot.ws.status : '?'} · ping=${bot.ws ? bot.ws.ping : '?'}ms · keys=${db.all().length} · ${new Date().toISOString()}`);
  }, 600000);
  // If the websocket closes unexpectedly, exit non-zero so the workflow restarts us.
  bot.on('shardDisconnect', () => { console.log('[bot-runner] shard disconnected — exiting for restart'); setTimeout(async () => { await flush(); process.exit(2); }, 1500); });
})().catch((e) => { console.error('[bot-runner] fatal', e && e.stack || e); process.exit(1); });
