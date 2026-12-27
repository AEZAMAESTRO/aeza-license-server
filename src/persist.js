'use strict';
/**
 * Cloud persistence: mirrors the local data files (db.json, bot-config.json) to a private GitHub Gist.
 * Render's free instances have an ephemeral filesystem, so on every boot we pull the gist first,
 * and whenever a file changes we push it back (debounced). No extra dependencies \u2014 plain fetch.
 */
const fs = require('node:fs');
const path = require('node:path');

class GistStore {
  constructor({ gistId, token, dataDir, files = ['db.json', 'bot-config.json'], log = console.log }) {
    this.gistId = gistId; this.token = token; this.dataDir = dataDir; this.files = files; this.log = log;
    this.mtimes = {}; this.lastPush = 0; this.pushing = false; this.dirtySince = 0; this.timer = null;
  }
  get enabled() { return !!(this.gistId && this.token && this.gistId !== 'none'); }

  async _api(method, body) {
    const res = await fetch(`https://api.github.com/gists/${this.gistId}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'aeza-license-server' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`gist ${method} ${res.status}: ${(await res.text()).slice(0, 160)}`);
    return res.json();
  }

  /** Download the gist into local data files before the DB is opened. */
  async pull() {
    if (!this.enabled) return false;
    try {
      const g = await this._api('GET');
      fs.mkdirSync(this.dataDir, { recursive: true });
      let n = 0;
      for (const f of this.files) {
        const gf = g.files && g.files[f];
        if (!gf) continue;
        let content = gf.content;
        if (gf.truncated && gf.raw_url) { const r = await fetch(gf.raw_url, { headers: { authorization: `Bearer ${this.token}` } }); content = await r.text(); }
        const local = path.join(this.dataDir, f);
        // Cloud is the source of truth on boot; local copy is only a fallback when the gist has nothing yet.
        fs.writeFileSync(local, content, 'utf8');
        n++;
      }
      for (const f of this.files) { try { this.mtimes[f] = fs.statSync(path.join(this.dataDir, f)).mtimeMs; } catch { /* none */ } }
      this.log(`[persist] pulled ${n} file(s) from gist ${this.gistId.slice(0, 8)}\u2026`);
      return true;
    } catch (e) { this.log('[persist] pull failed:', e.message); return false; }
  }

  _changed() {
    for (const f of this.files) {
      try { const m = fs.statSync(path.join(this.dataDir, f)).mtimeMs; if (m !== this.mtimes[f]) return true; } catch { /* missing */ }
    }
    return false;
  }

  /** Start watching local files and pushing changes to the gist. */
  watch(intervalMs = 2000, settleMs = 1200) {
    if (!this.enabled) return;
    this.timer = setInterval(async () => {
      try {
        if (this.pushing || !this._changed()) return;
        if (!this.dirtySince) { this.dirtySince = Date.now(); return; }
        if (Date.now() - this.dirtySince < settleMs) return;
        this.dirtySince = 0;
        await this.pushNow();
      } catch (e) { this.log('[persist] watch error:', e.message); }
    }, intervalMs);
  }

  async pushNow() {
    if (!this.enabled || this.pushing) return;
    this.pushing = true;
    try {
      const files = {};
      for (const f of this.files) {
        const p = path.join(this.dataDir, f);
        if (!fs.existsSync(p)) continue;
        files[f] = { content: fs.readFileSync(p, 'utf8') };
      }
      if (!Object.keys(files).length) return;
      await this._api('PATCH', { files });
      for (const f of this.files) { try { this.mtimes[f] = fs.statSync(path.join(this.dataDir, f)).mtimeMs; } catch { /* none */ } }
      this.lastPush = Date.now();
    } catch (e) {
      this.log('[persist] push failed:', String(e.message || e).replace(/\s+/g, ' ').slice(0, 140));
      // Back off: remember the current file mtimes so we don't hammer the API in a tight loop.
      for (const f of this.files) { try { this.mtimes[f] = fs.statSync(path.join(this.dataDir, f)).mtimeMs; } catch { /* none */ } }
    }
    finally { this.pushing = false; }
  }
}

module.exports = { GistStore };
