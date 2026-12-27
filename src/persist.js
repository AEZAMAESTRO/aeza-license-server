'use strict';
/**
 * Cloud persistence: keeps the local data files (db.json, bot-config.json) in sync with a private GitHub Gist.
 *
 * IMPORTANT: two processes write this state (the licence API on Fly and the Discord bot on a GitHub runner).
 * Earlier versions blindly overwrote the gist with their local copy, so whoever pushed last erased the other's
 * new keys / sessions ("key was not recognised", random sign-outs). Now every sync is a MERGE:
 *   - keys are unioned by id, and for the same id the most advanced state wins (revoked / activated / expiry / sessions)
 *   - deletions and revocations are remembered in a small tombstone list (`tombstones`) so they survive merges
 *   - audit entries, links and config are unioned
 * Both pull (on boot) and push (on change) merge before writing, so neither writer can lose the other's data.
 */
const fs = require('node:fs');
const path = require('node:path');

/** Deterministic JSON (sorted keys) for cheap equality checks. */
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

/** Stable projection of the data that actually matters for sync (ignores heartbeat noise). */
function signature(f, obj) {
  if (f === 'db.json') {
    const o = obj || {};
    return JSON.stringify({
      keys: (o.keys || []).map((k) => ({ id: k.id, keyHash: k.keyHash, months: k.months, durationLabel: k.durationLabel, createdAt: k.createdAt, createdBy: k.createdBy, activatedAt: k.activatedAt || null, expiresAt: k.expiresAt || null, revokedAt: k.revokedAt || null, revokedBy: k.revokedBy || null, deletedAt: k.deletedAt || null, label: k.label || '', note: k.note || '', deviceId: k.deviceId || null, deviceName: k.deviceName || null, sessions: Object.keys(k.sessions || {}).sort() })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      tombstones: (o.tombstones || []).map((t) => t.keyId + '@' + t.at).sort(),
      links: o.links || {}, config: o.config || {}, panel: o.panel || null,
    });
  }
  const c = { ...(obj || {}) }; delete c.runnerAliveAt; delete c.runnerHost;
  return JSON.stringify(c);
}

const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);

/** Merge two db.json objects (remote = cloud, local = this process). Returns a new merged object. */
function mergeDb(remote, local) {
  const r = remote && typeof remote === 'object' ? remote : {};
  const l = local && typeof local === 'object' ? local : {};
  const out = { ...r, ...l };
  out.keys = []; out.audit = []; out.links = {}; out.tombstones = [];

  // ---- tombstones: { keyId: timestamp } ----
  const tomb = {};
  for (const src of [r.tombstones, l.tombstones]) { if (Array.isArray(src)) for (const t of src) { if (t && t.keyId) tomb[t.keyId] = Math.max(num(tomb[t.keyId]), num(t.at) || 1); } }
  // deleted keys still present in one copy are converted into tombstones
  const all = new Map();
  for (const k of [...(r.keys || []), ...(l.keys || [])]) { if (k && k.id) all.set(k.id, all.get(k.id) ? mergeKey(all.get(k.id), k) : k); }
  for (const [id, k] of [...all.entries()]) { if (k.deletedAt) { tomb[id] = Math.max(num(tomb[id]), num(k.deletedAt)); all.delete(id); } }
  // A tombstone (delete) removes the key from BOTH copies, even if the other one still lists it.
  for (const id of Object.keys(tomb)) { if (all.has(id)) all.delete(id); }
  out.tombstones = Object.entries(tomb).map(([keyId, at]) => ({ keyId, at }));
  out.keys = [...all.values()];
  // If this copy recently resurrected a key by creating it again (new createdAt after the tombstone) keep it. (ids are uuids, so this is only defensive.)

  // ---- audit: union by signature ----
  const seen = new Set(); const audit = [];
  for (const a of [...(l.audit || []), ...(r.audit || [])]) { if (!a) continue; const sig = `${num(a.at)}|${a.type}|${a.detail}|${a.actor}`; if (seen.has(sig)) continue; seen.add(sig); audit.push(a); }
  audit.sort((x, y) => num(y.at) - num(x.at));
  out.audit = audit.slice(0, 500);

  // ---- links: merge per discordId, newest wins ----
  for (const src of [r.links, l.links]) { for (const [id, ln] of Object.entries(src || {})) { if (!ln) continue; if (!out.links[id] || num(ln.linkedAt) > num(out.links[id].linkedAt)) out.links[id] = ln; } }

  // ---- config: local overrides remote, but keep flags either side learned (e.g. panelMsgDeleted) ----
  out.config = { ...(r.config || {}), ...(l.config || {}) };
  return out;
}

/** Merge two versions of the same key record. The "most advanced" state wins. */
function mergeKey(a, b) {
  const out = { ...a, ...b };
  // A secret can never be re-shown; keep whichever hash exists.
  out.keyHash = a.keyHash || b.keyHash;
  // Revocation is sticky.
  const revAt = Math.max(num(a.revokedAt), num(b.revokedAt));
  out.revokedAt = revAt || null;
  out.revokedBy = revAt ? (num(a.revokedAt) === revAt ? (a.revokedBy || b.revokedBy) : (b.revokedBy || a.revokedBy)) : null;
  // Activation/expiry: the first activation wins (a key activates once).
  out.activatedAt = num(a.activatedAt) && num(b.activatedAt) ? Math.min(a.activatedAt, b.activatedAt) : (a.activatedAt || b.activatedAt || null);
  out.expiresAt = Math.max(num(a.expiresAt), num(b.expiresAt)) || null;
  if (out.expiresAt && num(b.expiresAt) > num(a.expiresAt)) out.months = b.months || a.months;
  // Device lock: keep the first device that ever locked it.
  if (!out.deviceId) out.deviceId = a.deviceId || b.deviceId || null;
  if (!out.deviceName) out.deviceName = a.deviceName || b.deviceName || null;
  // Sessions: union (a session revoked elsewhere is removed explicitly below).
  out.sessions = { ...(a.sessions || {}), ...(b.sessions || {}) };
  for (const sid of Object.keys(out.sessions)) {
    // keep the record with the newest lastSeen for that session
    const sa = a.sessions && a.sessions[sid]; const sb = b.sessions && b.sessions[sid];
    if (sa && sb) out.sessions[sid] = num(sb.lastSeen) >= num(sa.lastSeen) ? sb : sa;
  }
  // Stats: keep the largest counters / newest timestamps.
  const sa = a.stats || {}; const sb = b.stats || {};
  out.stats = {
    logins: Math.max(num(sa.logins), num(sb.logins)),
    lastLoginAt: Math.max(num(sa.lastLoginAt), num(sb.lastLoginAt)) || null,
    lastSeenAt: Math.max(num(sa.lastSeenAt), num(sb.lastSeenAt)) || null,
    totalPlayMs: Math.max(num(sa.totalPlayMs), num(sb.totalPlayMs)),
  };
  // Scalar metadata: prefer the non-empty value; labels/notes prefer the newer-looking (b if set).
  out.label = b.label || a.label || '';
  out.note = b.note || a.note || '';
  out.deletedAt = Math.max(num(a.deletedAt), num(b.deletedAt)) || null;
  return out;
}

class GistStore {
  constructor({ gistId, token, dataDir, files = ['db.json', 'bot-config.json'], log = console.log }) {
    this.gistId = gistId; this.token = token; this.dataDir = dataDir; this.files = files; this.log = log;
    this.mtimes = {}; this.lastPush = 0; this.pushing = false; this.dirtySince = 0; this.timer = null;
    this.dbFile = 'db.json';
    // Called after a merged pull writes a newer remote db into the local files (so an in-memory LicenseDB can reload).
    this.onRemoteChange = null;
  }
  get enabled() { return !!(this.gistId && this.token && this.gistId !== 'none'); }

  async _apiOnce(method, body) {
    const res = await fetch(`https://api.github.com/gists/${this.gistId}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'aeza-license-server' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) { const err = new Error(`gist ${method} ${res.status}: ${(await res.text()).slice(0, 140)}`); err.status = res.status; throw err; }
    return res.json();
  }

  /** Retry transient errors (GitHub secondary rate limits / 5xx) with backoff. */
  async _api(method, body) {
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try { return await this._apiOnce(method, body); } catch (e) {
        lastErr = e; const st = e && e.status;
        if (attempt < 3 && (st === 403 || st === 429 || st === 502 || st === 503 || !st)) { await new Promise((r) => setTimeout(r, 2500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw lastErr;
  }

  async _fetchGist() {
    const g = await this._api('GET');
    const out = {};
    for (const f of this.files) {
      const gf = g.files && g.files[f];
      if (!gf) continue;
      let content = gf.content;
      if (gf.truncated && gf.raw_url) { const r = await fetch(gf.raw_url, { headers: { authorization: `Bearer ${this.token}` } }); content = await r.text(); }
      out[f] = content;
    }
    return out;
  }

  _readLocal(f) { try { return fs.readFileSync(path.join(this.dataDir, f), 'utf8'); } catch { return null; } }
  _writeLocal(f, content) { fs.mkdirSync(this.dataDir, { recursive: true }); const p = path.join(this.dataDir, f); const tmp = p + '.tmp'; fs.writeFileSync(tmp, content, 'utf8'); fs.renameSync(tmp, p); }

  /** Merge remote gist into the local files (never loses local data). Returns true if local changed. */
  async _mergeFromRemote(remoteFiles, pushBack = false) {
    let changed = false;
    // db.json
    const remoteDbRaw = remoteFiles[this.dbFile];
    if (remoteDbRaw != null) {
      let remoteDb = null; try { remoteDb = JSON.parse(remoteDbRaw); } catch { remoteDb = null; }
      if (remoteDb) {
        let localDb = null; try { localDb = JSON.parse(this._readLocal(this.dbFile) || 'null'); } catch { localDb = null; }
        const merged = mergeDb(localDb ? remoteDb : null, localDb || remoteDb);
        const mergedStr = JSON.stringify(merged, null, 2);
        const before = this._readLocal(this.dbFile);
        if (before !== mergedStr) { this._writeLocal(this.dbFile, mergedStr); changed = true; }
        if (pushBack && before !== mergedStr) { /* caller pushes */ }
      }
    }
    // other files (bot-config.json): local keys win, remote keys fill gaps
    for (const f of this.files) {
      if (f === this.dbFile || remoteFiles[f] == null) continue;
      const localRaw = this._readLocal(f);
      if (!localRaw) { this._writeLocal(f, remoteFiles[f]); changed = true; continue; }
      try {
        const remoteObj = JSON.parse(remoteFiles[f]); const localObj = JSON.parse(localRaw);
        const mergedObj = { ...remoteObj, ...localObj };
        const str = JSON.stringify(mergedObj, null, 2);
        if (localRaw !== str) { this._writeLocal(f, str); changed = true; }
      } catch { /* keep local */ }
    }
    for (const f of this.files) { try { this.mtimes[f] = fs.statSync(path.join(this.dataDir, f)).mtimeMs; } catch { /* none */ } }
    // Does the remote copy already match our merged local copy? (If yes, a PATCH would be a no-op.)
    this._remoteInSync = true;
    for (const f of this.files) { if (remoteFiles[f] == null) { this._remoteInSync = false; continue; } try { const mine = JSON.parse(this._readLocal(f)); const theirs = JSON.parse(remoteFiles[f]); if (signature(f, mine) !== signature(f, theirs)) this._remoteInSync = false; } catch { if ((this._readLocal(f) || '') !== remoteFiles[f]) this._remoteInSync = false; } }
    return changed;
  }

  /** Download + merge the gist into local data files (called before the DB is opened). */
  async pull() {
    if (!this.enabled) return false;
    try {
      const remote = await this._fetchGist();
      await this._mergeFromRemote(remote, false);
      this.log(`[persist] merged ${Object.keys(remote).length} file(s) from gist ${this.gistId.slice(0, 8)}\u2026`);
      this._pulledAt = Date.now();
      return true;
    } catch (e) { this.log('[persist] pull failed:', e.message); return false; }
  }

  /** Periodic: pick up changes written by the other host (bot <-> API). */
  async syncFromRemote() {
    if (!this.enabled || this.pushing) return;
    try {
      const remote = await this._fetchGist();
      this.pushing = true;
      const changed = await this._mergeFromRemote(remote, false);
      this.pushing = false;
      if (changed) { this.log('[persist] picked up remote changes'); if (typeof this.onRemoteChange === 'function') { try { this.onRemoteChange(); } catch (e) { this.log('[persist] onRemoteChange failed:', e.message); } } }
    } catch (e) { this.pushing = false; /* quiet: retried next cycle */ }
  }

  _changed() {
    for (const f of this.files) {
      try { const m = fs.statSync(path.join(this.dataDir, f)).mtimeMs; if (m !== this.mtimes[f]) return true; } catch { /* missing */ }
    }
    return false;
  }

  /** Watch local files: push changes (merged) and periodically pick up remote changes. */
  watch(intervalMs = 2000, settleMs = 4000) {
    if (!this.enabled) return;
    this.timer = setInterval(async () => {
      try {
        if (this.pushing) return;
        if (this._changed()) {
          if (!this.dirtySince) { this.dirtySince = Date.now(); return; }
          if (Date.now() - this.dirtySince < settleMs) return;
          if (this.lastPush && Date.now() - this.lastPush < 12000) return; // trailing push: dirtySince stays set, retried next tick
          this.dirtySince = 0;
          await this.pushNow();
        }
      } catch (e) { this.log('[persist] watch error:', e.message); }
    }, intervalMs);
    // pull-merge every 5 s so keys/sessions created on the other host appear here quickly
    this.pullTimer = setInterval(() => { this.syncFromRemote().catch(() => {}); }, 7000);
  }

  /** Merge the gist with local, write the merged copy locally, then PATCH the gist. */
  async pushNow() {
    if (!this.enabled || this.pushing) return;
    this.pushing = true;
    try {
      let remote = {};
      try { remote = await this._fetchGist(); } catch (e) { remote = {}; this.log('[persist] pre-push fetch failed:', String(e.message || e).slice(0, 80)); }
      if (Object.keys(remote).length) await this._mergeFromRemote(remote, true);
      if (Object.keys(remote).length && this._remoteInSync) { for (const f of this.files) { try { this.mtimes[f] = fs.statSync(path.join(this.dataDir, f)).mtimeMs; } catch { /* none */ } } return; }
      const files = {};
      for (const f of this.files) {
        const p = path.join(this.dataDir, f);
        if (!fs.existsSync(p)) continue;
        files[f] = { content: fs.readFileSync(p, 'utf8') };
      }
      if (!Object.keys(files).length) return;
      await this._api('PATCH', { files });
      this._remoteInSync = true;
      for (const f of this.files) { try { this.mtimes[f] = fs.statSync(path.join(this.dataDir, f)).mtimeMs; } catch { /* none */ } }
      this.lastPush = Date.now();
    } catch (e) {
      this.log('[persist] push failed:', String(e.message || e).replace(/\s+/g, ' ').slice(0, 140));
      // Back off: remember the current mtimes so we don't hammer the API in a tight loop.
      for (const f of this.files) { try { this.mtimes[f] = fs.statSync(path.join(this.dataDir, f)).mtimeMs; } catch { /* none */ } }
    }
    finally { this.pushing = false; }
  }
}

module.exports = { GistStore, mergeDb, mergeKey };
