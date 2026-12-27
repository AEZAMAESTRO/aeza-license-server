'use strict';
/**
 * Aeza Chess \u2014 licence API + Discord bot host.
 */
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env'), quiet: true });
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const express = require('express');
const { LicenseDB } = require('./db');
const { GistStore } = require('./persist');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const PEPPER = process.env.KEY_PEPPER || 'aeza-chess-pepper-v1';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const adminToken = process.env.ADMIN_TOKEN || '';

// Cloud persistence: on Render (ephemeral disk) mirror data files to a private gist so keys survive restarts.
const gist = new GistStore({
  gistId: process.env.STATE_GIST_ID || 'none', token: process.env.STATE_GIST_TOKEN || '',
  dataDir: DATA_DIR, files: ['db.json', 'bot-config.json'], log: (...a) => console.log(...a),
});
let db = null;
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));
app.set('trust proxy', true);

const nowMs = () => Date.now();
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// Simple per-IP rate limiter for login attempts (brute-force protection).
const attempts = new Map();
function limited(ip, limit = 20, windowMs = 60000) {
  const now = nowMs(); const a = attempts.get(ip) || { n: 0, reset: now + windowMs };
  if (now > a.reset) { a.n = 0; a.reset = now + windowMs; }
  a.n++; attempts.set(ip, a);
  return a.n > limit;
}

function registerRoutes() {
// ---- Public API (used by the Aeza Chess exe) ------------------------------------------------
app.get('/health', (_req, res) => res.json({ ok: true, service: 'aeza-chess-license', time: nowMs() }));

app.get('/v1/ping', (_req, res) => res.json({ ok: true, name: 'Aeza Chess', time: nowMs() }));
app.post('/v1/ping', (_req, res) => res.json({ ok: true, name: 'Aeza Chess', time: nowMs() }));

app.post('/v1/login', (req, res) => {
  const { key, deviceId, deviceName, appVersion } = req.body || {};
  if (limited(clientIp(req))) return res.status(429).json({ ok: false, code: 'RATE_LIMITED', message: 'Too many attempts. Wait a minute and try again.' });
  if (!key || typeof key !== 'string' || key.length > 64) return res.status(400).json({ ok: false, code: 'INVALID_KEY', message: 'Please enter your Aeza key.' });
  if (!deviceId || typeof deviceId !== 'string' || deviceId.length > 128) return res.status(400).json({ ok: false, code: 'BAD_DEVICE', message: 'Device could not be identified.' });
  const r = db.login({ key, deviceId, deviceName: String(deviceName || 'Windows PC').slice(0, 60) });
  if (!r.ok) return res.status(r.code === 'INVALID_KEY' ? 401 : 403).json(r);
  res.json({
    ok: true, sessionId: r.sessionId, keyMasked: r.key.keyMasked, expiresAt: r.key.expiresAt, remainingMs: Math.max(0, r.key.expiresAt - nowMs()),
    durationLabel: r.key.durationLabel, message: 'Key accepted. Welcome to Aeza Chess.', appVersion: appVersion || null,
  });
});

app.post('/v1/heartbeat', (req, res) => {
  const { sessionId, deviceId } = req.body || {};
  if (!sessionId || !deviceId) return res.status(400).json({ ok: false, code: 'BAD_REQUEST', message: 'sessionId and deviceId required' });
  const r = db.heartbeat({ sessionId, deviceId });
  if (!r.ok) return res.status(401).json(r);
  res.json(r);
});

app.post('/v1/logout', (req, res) => {
  const { sessionId } = req.body || {};
  if (sessionId) db.logout(sessionId);
  res.json({ ok: true });
});

// ---- Admin API (used by the Discord bot; protected by a shared admin token) ----------------
function requireAdmin(req, res, next) {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!adminToken || t !== adminToken) return res.status(401).json({ ok: false, code: 'UNAUTHORIZED' });
  next();
}
function adminCreate(req, res) {
  try {
    const { months, label, actor } = req.body || {};
    const { record, key } = db.createKey({ months, label, createdBy: actor || 'discord' });
    res.json({ ok: true, key, record: db.infoOf(record) });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
}
app.post('/admin/keys', requireAdmin, adminCreate);
app.get('/admin/keys', requireAdmin, (_req, res) => res.json({ ok: true, keys: db.all().map((k) => db.infoOf(k)), summary: db.summary() }));
app.get('/admin/keys/:id', requireAdmin, (req, res) => { const k = db.byId(req.params.id); if (!k) return res.status(404).json({ ok: false }); res.json({ ok: true, key: db.infoOf(k) }); });
app.post('/admin/keys/:id/revoke', requireAdmin, (req, res) => { const k = db.revoke(req.params.id, req.body?.actor || 'admin'); res.json({ ok: !!k, key: k ? db.infoOf(k) : null }); });
app.post('/admin/keys/:id/resume', requireAdmin, (req, res) => { const r = db.resume(req.params.id, req.body?.actor || 'admin'); if (!r || r.error) return res.status(400).json({ ok: false, error: r ? r.error : 'not-found' }); res.json({ ok: true, key: db.infoOf(r) }); });
app.post('/admin/keys/:id/extend', requireAdmin, (req, res) => { const k = db.extend(req.params.id, req.body?.months, req.body?.actor || 'admin'); if (!k) return res.status(400).json({ ok: false, error: 'invalid duration' }); res.json({ ok: true, key: db.infoOf(k) }); });
app.post('/admin/keys/:id/logout', requireAdmin, (req, res) => { const k = db.purgeSessions(req.params.id, req.body?.actor || 'admin'); res.json({ ok: !!k, key: k ? db.infoOf(k) : null }); });
app.post('/admin/keys/:id/unbind', requireAdmin, (req, res) => { const k = db.resetDevice(req.params.id, req.body?.actor || 'admin'); res.json({ ok: !!k, key: k ? db.infoOf(k) : null }); });
app.patch('/admin/keys/:id', requireAdmin, (req, res) => { const k = db.update(req.params.id, req.body || {}, req.body?.actor || 'admin'); res.json({ ok: !!k, key: k ? db.infoOf(k) : null }); });
app.delete('/admin/keys/:id', requireAdmin, (req, res) => { res.json({ ok: db.delete(req.params.id, req.body?.actor || 'admin') }); });
app.get('/admin/audit', requireAdmin, (_req, res) => res.json({ ok: true, audit: db.data.audit.slice(0, 80) }));
app.get('/admin/overview', requireAdmin, (_req, res) => res.json({ ok: true, summary: db.summary(), recent: db.all().sort((a, b) => b.createdAt - a.createdAt).slice(0, 8).map((k) => db.infoOf(k)) }));


}

// ---- Start ------------------------------------------------------------------------------------
let server = null, bot = null;
async function bootstrap() {
  const pulled = await gist.pull();
  db = new LicenseDB({ dataDir: DATA_DIR, pepper: PEPPER });
  // The Discord bot (GitHub runner) shares this DB through the same gist. When a merged pull brings in changes made
  // elsewhere (new keys, stops, logouts), reload the in-memory copy so this API sees them immediately.
  gist.onRemoteChange = () => { try { const fresh = new LicenseDB({ dataDir: DATA_DIR, pepper: PEPPER }); db.data = fresh.data; console.log('[persist] db reloaded after remote change (keys=' + db.data.keys.length + ')'); } catch (e) { console.log('[persist] reload failed:', e.message); } };
  registerRoutes();

server = app.listen(PORT, HOST, () => {
  console.log(`[api] Aeza licence API on http://${HOST}:${PORT}`);
  if (!adminToken) console.log('[api] WARNING: ADMIN_TOKEN is not set \u2014 admin routes are locked.');
});

// Discord bot is optional at boot: the API still works without a token.
bot = null;
if (process.env.DISCORD_TOKEN && process.env.BOT_DISABLED !== '1') {
  try {
    const { startBot } = require('./bot');
    bot = startBot({ db, adminToken, apiBase: `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`, ownerIds: String(process.env.OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean) });
  } catch (e) { console.error('[bot] failed to start:', e.message); }
} else {
  console.log('[bot] DISCORD_TOKEN not set \u2014 bot not started (API only).');
}

const shutdown = () => { try { bot?.destroy(); } catch { /* ignore */ } server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);


  gist.watch();
  // flush any pending change before the dyno sleeps / restarts
  const flush = async () => { try { await gist.pushNow(); } catch { /* ignore */ } };
  process.on('SIGTERM', flush); process.on('SIGINT', flush);
}
bootstrap().catch((e) => { console.error('[boot] failed:', e); process.exit(1); });

module.exports = { app, db: () => db, server: () => server };
