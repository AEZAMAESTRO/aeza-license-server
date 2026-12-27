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
  gist.onRemoteChange = () => { try { const fresh = new LicenseDB({ dataDir: DATA_DIR, pepper: PEPPER }); db.data = fresh.data; console.log('[bot-runner] db reloaded after remote change (keys=' + db.data.keys.length + ')'); } catch (e) { console.log('[bot-runner] reload failed:', e.message); } };
  gist.watch();
  const flush = async () => { try { await gist.pushNow(); } catch { /* ignore */ } };
  process.on('SIGTERM', async () => { await flush(); process.exit(0); });
  process.on('SIGINT', async () => { await flush(); process.exit(0); });

  const { startBot } = require('./bot');
  const bot = startBot({
    db, adminToken, apiBase: process.env.API_BASE || 'https://aeza-chess-license.fly.dev',
    ownerIds: String(process.env.OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  });
  bot.once('clientReady', async () => {
    console.log('[bot-runner] connected; hosting on GitHub Actions');
    // Heartbeat in the gist so the dashboard/owner can see the bot is alive on a GitHub runner.
    const beat = async () => { try { const f = path.join(DATA_DIR, 'bot-config.json'); let c = {}; try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { c = {}; } c.runnerAliveAt = Date.now(); c.runnerHost = process.env.GITHUB_RUN_ID || 'runner'; fs.writeFileSync(f, JSON.stringify(c, null, 2)); await gist.pushNow(); } catch { /* ignore */ } };
    beat(); setInterval(beat, 120000);
  });
  // Keep the process alive even if Discord's socket hiccups: log the state every 10 minutes.
  setInterval(async () => {
    try { await gist.pushNow(); } catch { /* ignore */ }
    console.log(`[bot-runner] alive \u00B7 ws=${bot.ws ? bot.ws.status : '?'} \u00B7 ping=${bot.ws ? bot.ws.ping : '?'}ms \u00B7 keys=${db.all().length} \u00B7 ${new Date().toISOString()}`);
  }, 600000);
  // If the websocket closes unexpectedly, exit non-zero so the workflow restarts us.
  bot.on('shardDisconnect', () => { console.log('[bot-runner] shard disconnected \u2014 exiting for restart'); setTimeout(async () => { await flush(); process.exit(2); }, 1500); });
})().catch((e) => { console.error('[bot-runner] fatal', e && e.stack || e); process.exit(1); });
