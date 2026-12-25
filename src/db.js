'use strict';
/**
 * Aeza Chess licence database. Small, atomic, dependency-free JSON store.
 * All mutations go through this module so the HTTP API and Discord bot stay consistent.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
const DURATIONS = [
  { id: '1m', label: '1 month', months: 1 },
  { id: '6m', label: '6 months', months: 6 },
  { id: '1y', label: '1 year', months: 12 },
  { id: '2y', label: '2 years', months: 24 },
  { id: '4y', label: '4 years', months: 48 },
];

function randomString(len) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function hashKey(key, pepper = '') {
  return crypto.createHash('sha256').update(`${pepper}:${String(key).trim().toUpperCase()}`).digest('hex');
}

function maskKey(key) {
  const k = String(key || '').trim().toUpperCase();
  const parts = k.split('-');
  if (parts.length === 5) return `AEZA-\u2022\u2022\u2022\u2022-\u2022\u2022\u2022\u2022-\u2022\u2022\u2022\u2022-${parts[4]}`;
  return k.length > 8 ? `${k.slice(0, 4)}\u2022\u2022\u2022\u2022${k.slice(-4)}` : '\u2022\u2022\u2022\u2022';
}

function addMonths(date, months) {
  const d = new Date(date instanceof Date ? date.getTime() : Number(date));
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

const durationMonths = (idOrMonths) => {
  const d = DURATIONS.find((x) => x.id === idOrMonths || x.months === Number(idOrMonths));
  return d ? d.months : null;
};

function durationLabel(months) {
  if (months % 12 === 0) return `${months / 12} year${months === 12 ? '' : 's'}`;
  return `${months} month${months === 1 ? '' : 's'}`;
}

class LicenseDB {
  constructor({ dataDir, pepper = '' }) {
    this.dataDir = dataDir;
    this.pepper = pepper;
    this.file = path.join(dataDir, 'db.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = this._load();
    this._saveTimer = null;
    this.listeners = new Set();
  }

  _load() {
    const fixMask = (m) => { const tail = String(m || '').replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase() || '????'; return 'AEZA-\u2022\u2022\u2022\u2022-\u2022\u2022\u2022\u2022-\u2022\u2022\u2022\u2022-' + tail; };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object') throw new Error('corrupt');
      const data = { keys: [], audit: [], panel: null, links: {}, config: {}, ...raw };
      // Repair any masked keys written by older builds whose source file was not UTF-8 safe.
      for (const k of data.keys || []) { if (!k || typeof k.keyMasked !== 'string' || /[^\x20-\x7E]/.test(k.keyMasked) || !k.keyMasked.startsWith('AEZA-')) k.keyMasked = fixMask(k.keyMasked); }
      return data;
    } catch {
      return { keys: [], audit: [], panel: null, links: {}, config: {} };
    }
  }

  _saveNow() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; try { this._saveNow(); } catch (e) { console.error('[db] save failed', e.message); } }, 120);
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _changed(evt) { for (const fn of this.listeners) { try { fn(evt); } catch { /* ignore */ } } }

  audit(type, detail, actor) {
    this.data.audit.unshift({ at: Date.now(), type, detail, actor: actor || 'system' });
    this.data.audit = this.data.audit.slice(0, 500);
    this.save();
  }

  /** Create a new, unassigned licence key. Returns { record, key } (plaintext only returned here). */
  createKey({ months, label = '', createdBy = 'owner' } = {}) {
    const m = Number(months);
    if (!Number.isInteger(m) || m < 1 || m > 48) throw new Error('Duration must be 1\u201348 months');
    const now = Date.now();
    const key = `AEZA-${randomString(4)}-${randomString(4)}-${randomString(4)}-${randomString(4)}`;
    const record = {
      id: crypto.randomUUID(), keyHash: hashKey(key, this.pepper), keyMasked: maskKey(key),
      createdAt: now, createdBy, months: m, durationLabel: durationLabel(m),
      activatedAt: null, expiresAt: null, revokedAt: null, revokedBy: null, deletedAt: null,
      label: String(label || '').slice(0, 80), note: '', maxDevices: 1,
      deviceId: null, deviceName: null, sessions: {}, stats: { logins: 0, lastLoginAt: null, lastSeenAt: null, totalPlayMs: 0 },
    };
    this.data.keys.push(record);
    this.audit('key.create', `${record.keyMasked} \u00B7 ${record.durationLabel}${label ? ' \u00B7 ' + label : ''}`, createdBy);
    this._saveNow();
    this._changed({ type: 'create', id: record.id });
    return { record, key };
  }

  find(key) {
    if (!key) return null;
    const h = hashKey(key, this.pepper);
    return this.data.keys.find((k) => k.keyHash === h && !k.deletedAt) || null;
  }

  byId(id) { return this.data.keys.find((k) => k.id === id && !k.deletedAt) || null; }

  all({ includeDeleted = false } = {}) { return this.data.keys.filter((k) => includeDeleted || !k.deletedAt); }

  /** Effective status: 'unused' | 'active' | 'expired' | 'revoked'. */
  statusOf(k, now = Date.now()) {
    if (k.revokedAt) return 'revoked';
    if (k.expiresAt && k.expiresAt <= now) return 'expired';
    if (!k.deviceId) return 'unused';
    return 'active';
  }

  infoOf(k, now = Date.now()) {
    const status = this.statusOf(k, now);
    return {
      id: k.id, status, masked: k.keyMasked, label: k.label, months: k.months, durationLabel: k.durationLabel,
      createdAt: k.createdAt, activatedAt: k.activatedAt, expiresAt: k.expiresAt, remainingMs: k.expiresAt ? Math.max(0, k.expiresAt - now) : null,
      deviceName: k.deviceName, deviceId: k.deviceId ? k.deviceId.slice(0, 10) : null, hasDevice: !!k.deviceId,
      sessions: Object.keys(k.sessions).length, online: this.isOnline(k, now), revokedAt: k.revokedAt, revokedBy: k.revokedBy,
      lastSeenAt: k.stats.lastSeenAt, logins: k.stats.logins, createdBy: k.createdBy, note: k.note,
    };
  }

  isOnline(k, now = Date.now()) {
    return Object.values(k.sessions || {}).some((s) => now - s.lastSeen < 15000);
  }

  /**
   * Validate a key for login. On success activates the licence on first use and binds the device.
   * @returns {{ok:boolean, code?:string, message?:string, key?:object, sessionId?:string}}
   */
  login({ key, deviceId, deviceName = 'Windows PC', maxDevices = 1 }) {
    const now = Date.now();
    const k = this.find(key);
    if (!k) return { ok: false, code: 'INVALID_KEY', message: 'This key was not recognised.' };
    if (k.revokedAt) return { ok: false, code: 'REVOKED', message: 'This key has been stopped by Aeza.' };
    if (k.expiresAt && k.expiresAt <= now) return { ok: false, code: 'EXPIRED', message: 'This key has expired.' };
    if (!deviceId) return { ok: false, code: 'BAD_DEVICE', message: 'Device could not be identified.' };
    if (!k.activatedAt) { k.activatedAt = now; k.expiresAt = addMonths(now, k.months).getTime(); }
    k.maxDevices = Math.max(1, Math.min(3, Number(maxDevices) || 1));
    if (!k.deviceId) { k.deviceId = deviceId; k.deviceName = String(deviceName).slice(0, 60); }
    else if (k.deviceId !== deviceId) {
      return { ok: false, code: 'DEVICE_LIMIT', message: `This key is locked to another PC (${k.deviceName || 'unknown'}). Ask Aeza to reset the device to move it.` };
    }
    // Sessions: keep one active session per device unless maxDevices allows more; replace older ones.
    const sid = crypto.randomBytes(24).toString('hex');
    // If another live session exists for this key/device, evict the oldest (last login wins = clean).
    const limit = k.maxDevices;
    const existing = Object.entries(k.sessions).sort((a, b) => a[1].createdAt - b[1].createdAt);
    if (existing.length >= limit) { for (const [old] of existing.slice(0, existing.length - limit + 1)) delete k.sessions[old]; }
    k.sessions[sid] = { deviceId, deviceName: String(deviceName).slice(0, 60), createdAt: now, lastSeen: now };
    k.stats.logins += 1; k.stats.lastLoginAt = now; k.stats.lastSeenAt = now;
    this.audit('key.login', `${k.keyMasked} \u00B7 ${deviceName}`, 'api');
    this._saveNow();
    this._changed({ type: 'login', id: k.id });
    return { ok: true, key: k, sessionId: sid };
  }

  /** Heartbeat: returns current session state. */
  heartbeat({ sessionId, deviceId }) {
    const now = Date.now();
    const k = this.data.keys.find((x) => x.sessions && x.sessions[sessionId]);
    if (!k || k.deletedAt) return { ok: false, code: 'SESSION_ENDED', reason: 'LOGGED_OUT' };
    if (k.revokedAt) { delete k.sessions[sessionId]; this.save(); return { ok: false, code: 'SESSION_ENDED', reason: 'REVOKED', message: 'Your Aeza key was stopped by an admin.' }; }
    if (k.expiresAt && k.expiresAt <= now) { delete k.sessions[sessionId]; this.save(); return { ok: false, code: 'SESSION_ENDED', reason: 'EXPIRED', message: 'Your Aeza key has expired.' }; }
    const s = k.sessions[sessionId];
    if (s.deviceId !== deviceId) return { ok: false, code: 'SESSION_ENDED', reason: 'LOGGED_OUT' };
    const delta = Math.min(30000, Math.max(0, now - s.lastSeen));
    k.stats.totalPlayMs = (k.stats.totalPlayMs || 0) + delta;
    s.lastSeen = now; k.stats.lastSeenAt = now;
    this.save();
    return { ok: true, sessionId, remainingMs: Math.max(0, k.expiresAt - now), expiresAt: k.expiresAt, status: this.statusOf(k, now) };
  }

  logout(sessionId) {
    const k = this.data.keys.find((x) => x.sessions && x.sessions[sessionId]);
    if (!k) return false;
    delete k.sessions[sessionId];
    this.save();
    this._changed({ type: 'logout', id: k.id });
    return true;
  }

  /** Revoke a key: invalidates it and logs out every live session immediately. */
  revoke(id, actor = 'owner') {
    const k = this.byId(id); if (!k) return null;
    if (k.revokedAt) return k;
    // Keep session records until each client's next heartbeat acknowledges the stop; all are rejected immediately.
    k.revokedAt = Date.now(); k.revokedBy = actor;
    this.audit('key.stop', k.keyMasked, actor); this._saveNow();
    this._changed({ type: 'revoke', id: k.id });
    return k;
  }

  /** Undo a stop (key must not have expired). */
  resume(id, actor = 'owner') {
    const k = this.byId(id); if (!k) return { error: 'not-found' };
    if (!k.revokedAt) return k;
    if (k.expiresAt && k.expiresAt <= Date.now()) return { error: 'expired' };
    k.revokedAt = null; k.revokedBy = null;
    this.audit('key.resume', k.keyMasked, actor); this._saveNow();
    this._changed({ type: 'resume', id: k.id });
    return k;
  }

  /** Extend (or shorten) a licence. Extends from the later of now/current expiry. */
  extend(id, months, actor = 'owner') {
    const k = this.byId(id); if (!k) return null;
    const m = Number(months);
    if (!Number.isInteger(m) || m === 0 || Math.abs(m) > 48) return null;
    const now = Date.now();
    if (!k.expiresAt) { k.months = Math.max(1, k.months + m); k.durationLabel = durationLabel(k.months); }
    else { const base = Math.max(now, k.expiresAt); k.expiresAt = addMonths(new Date(base), m).getTime(); }
    this.audit('key.extend', `${k.keyMasked} \u00B7 ${m > 0 ? '+' : ''}${m} months`, actor); this._saveNow();
    this._changed({ type: 'extend', id: k.id });
    return k;
  }

  /** Log out live sessions but keep the key valid. */
  purgeSessions(id, actor = 'owner') {
    const k = this.byId(id); if (!k) return null;
    k.sessions = {};
    this.audit('key.logout', k.keyMasked, actor); this._saveNow();
    this._changed({ type: 'logout', id: k.id });
    return k;
  }

  /** Unbind hardware so the key can be activated on a different PC. Also ends old sessions. */
  resetDevice(id, actor = 'owner') {
    const k = this.byId(id); if (!k) return null;
    k.deviceId = null; k.deviceName = null; k.sessions = {};
    this.audit('key.unbind', k.keyMasked, actor); this._saveNow();
    this._changed({ type: 'unbind', id: k.id });
    return k;
  }

  update(id, patch = {}, actor = 'owner') {
    const k = this.byId(id); if (!k) return null;
    if (typeof patch.label === 'string') k.label = patch.label.slice(0, 80);
    if (typeof patch.note === 'string') k.note = patch.note.slice(0, 200);
    if (Number.isInteger(patch.maxDevices)) k.maxDevices = Math.max(1, Math.min(3, patch.maxDevices));
    this.audit('key.update', k.keyMasked, actor); this._saveNow();
    this._changed({ type: 'update', id: k.id });
    return k;
  }

  delete(id, actor = 'owner') {
    const k = this.byId(id); if (!k) return false;
    k.deletedAt = Date.now(); k.sessions = {};
    this.audit('key.delete', k.keyMasked, actor); this._saveNow();
    this._changed({ type: 'delete', id: k.id });
    return true;
  }

  /** Drop expired sessions occasionally (housekeeping). */
  prune(now = Date.now()) {
    let changed = false;
    for (const k of this.data.keys) {
      for (const [sid, s] of Object.entries(k.sessions || {})) {
        if (now - s.lastSeen > 1000 * 60 * 60 * 24 * 14) { delete k.sessions[sid]; changed = true; }
      }
    }
    if (changed) this.save();
  }

  summary(now = Date.now()) {
    const all = this.all();
    const s = { total: all.length, active: 0, unused: 0, expired: 0, revoked: 0, online: 0 };
    for (const k of all) { const st = this.statusOf(k, now); s[st] = (s[st] || 0) + 1; if (this.isOnline(k, now) && st === 'active') s.online++; }
    return s;
  }

  // Discord membership links: { discordId, keyId, linkedAt, notified: {...} }
  linkDiscord(discordId, keyId) {
    const k = this.byId(keyId); if (!k) return null;
    this.data.links[discordId] = { discordId, keyId, linkedAt: Date.now(), notified: {} };
    this.save(); this._changed({ type: 'link', id: keyId });
    return k;
  }

  unlinkDiscord(discordId) { const l = this.data.links[discordId]; delete this.data.links[discordId]; this.save(); return l || null; }
  linksFor(discordId) { return Object.values(this.data.links).filter((l) => !discordId || l.discordId === discordId); }
}

module.exports = { LicenseDB, DURATIONS, durationMonths, durationLabel, addMonths, hashKey, maskKey, randomString };
