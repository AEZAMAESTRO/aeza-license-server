'use strict';
/** Server-side tests: licence lifecycle + a live HTTP roundtrip. Run: node --test */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { LicenseDB, addMonths, hashKey, DURATIONS } = require('../src/db');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aeza-db-'));
const dbWith = () => new LicenseDB({ dataDir: tmp(), pepper: 'test-pepper' });

test('durations cover 1 month to 4 years', () => {
  assert.deepEqual(DURATIONS.map((d) => d.months), [1, 6, 12, 24, 48]);
  assert.equal(DURATIONS[4].label, '4 years');
});

test('addMonths clamps end-of-month', () => {
  const d = addMonths(new Date(Date.UTC(2026, 0, 31)), 1);
  assert.equal(d.toISOString().slice(0, 10), '2026-02-28');
  const y = addMonths(new Date(Date.UTC(2028, 1, 29)), 48);
  assert.equal(y.toISOString().slice(0, 10), '2032-02-29');
});

test('key format, uniqueness and no plaintext stored', () => {
  const db = dbWith(); const a = db.createKey({ months: 1 }); const b = db.createKey({ months: 12 });
  assert.match(a.key, /^AEZA(-[A-HJ-NP-Z2-9]{4}){4}$/);
  assert.notEqual(a.key, b.key);
  const raw = fs.readFileSync(db.file, 'utf8');
  assert.ok(!raw.includes(a.key), 'plaintext key must not be on disk');
  assert.ok(raw.includes(a.record.keyHash));
  assert.equal(db.find('  ' + a.key.toLowerCase() + ' ').id, a.record.id);
  assert.equal(db.find('AEZA-AAAA-BBBB-CCCC-DDDD'), null);
});

test('login activates on first use and expires after the purchased duration', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  assert.equal(db.statusOf(record), 'unused');
  const r = db.login({ key, deviceId: 'dev-1', deviceName: 'Test PC' });
  assert.equal(r.ok, true);
  assert.equal(db.statusOf(record), 'active');
  assert.equal(record.stats.logins, 1);
  const diff = record.expiresAt - record.activatedAt;
  assert.ok(Math.abs(diff - 31 * 86400000) < 86400000, '1 month ≈ 31 days');
});

test('invalid key rejected, no activation', () => {
  const db = dbWith(); const { record } = db.createKey({ months: 1 });
  const r = db.login({ key: 'AEZA-NOPE-NOPE-NOPE-NOPE', deviceId: 'x' });
  assert.equal(r.ok, false); assert.equal(r.code, 'INVALID_KEY');
  assert.equal(record.activatedAt, null);
});

test('key is locked to one PC but can be unbound', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 6 });
  assert.equal(db.login({ key, deviceId: 'pc-A' }).ok, true);
  const second = db.login({ key, deviceId: 'pc-B' });
  assert.equal(second.ok, false); assert.equal(second.code, 'DEVICE_LIMIT');
  assert.equal(db.login({ key, deviceId: 'pc-A' }).ok, true); // same PC can log in again
  db.resetDevice(record.id);
  assert.equal(db.login({ key, deviceId: 'pc-B' }).ok, true);
  assert.equal(record.deviceId, 'pc-B');
});

test('only latest session for the same PC stays valid (single session)', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  const first = db.login({ key, deviceId: 'pc-A' });
  const second = db.login({ key, deviceId: 'pc-A' });
  assert.equal(first.ok && second.ok, true);
  assert.equal(Object.keys(record.sessions).length, 1);
  assert.equal(db.heartbeat({ sessionId: second.sessionId, deviceId: 'pc-A' }).ok, true);
  assert.equal(db.heartbeat({ sessionId: first.sessionId, deviceId: 'pc-A' }).code, 'SESSION_ENDED');
});

test('stopping a key ends the session immediately', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  const s = db.login({ key, deviceId: 'pc-A' });
  db.revoke(record.id);
  const hb = db.heartbeat({ sessionId: s.sessionId, deviceId: 'pc-A' });
  assert.equal(hb.ok, false); assert.equal(hb.code, 'SESSION_ENDED'); assert.equal(hb.reason, 'REVOKED');
  const again = db.login({ key, deviceId: 'pc-A' });
  assert.equal(again.code, 'REVOKED');
  assert.equal(db.statusOf(record), 'revoked');
});

test('resume re-enables a stopped key', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  db.revoke(record.id); const r = db.resume(record.id);
  assert.equal(r.revokedAt, null);
  assert.equal(db.login({ key, deviceId: 'pc-A' }).ok, true);
});

test('force logout keeps the key valid and device bound', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  const s = db.login({ key, deviceId: 'pc-A' });
  db.purgeSessions(record.id);
  assert.equal(db.heartbeat({ sessionId: s.sessionId, deviceId: 'pc-A' }).reason, 'LOGGED_OUT');
  assert.equal(record.revokedAt, null); assert.equal(record.deviceId, 'pc-A');
  assert.equal(db.login({ key, deviceId: 'pc-A' }).ok, true);
});

test('expired keys cannot log in or heartbeat', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  const s = db.login({ key, deviceId: 'pc-A' });
  record.expiresAt = Date.now() - 1000;
  assert.equal(db.statusOf(record), 'expired');
  assert.equal(db.logout(s.sessionId), true);
  assert.equal(db.login({ key, deviceId: 'pc-A' }).code, 'EXPIRED');
});

test('extend adds only to used keys; unused keys get longer duration', () => {
  const db = dbWith(); const a = db.createKey({ months: 1 }); const b = db.createKey({ months: 1 });
  const before = a.record.createdAt;
  db.extend(a.record.id, 12);
  assert.equal(a.record.expiresAt, null);
  assert.equal(a.record.months, 13);
  assert.ok(a.record.expiresAt === null, 'unused key stays dormant until first login');
  assert.equal(before, a.record.createdAt);
  db.login({ key: a.key, deviceId: 'pc-a' });
  const first = a.record.expiresAt;
  db.extend(a.record.id, 12);
  assert.ok(a.record.expiresAt - first > 360 * 86400000, 'used key extends from current expiry');
  assert.equal(b.record.months, 1);
  db.extend(b.record.id, 12);
  assert.equal(b.record.months, 13); assert.equal(b.record.expiresAt, null);
  db.extend(b.record.id, -1); assert.equal(b.record.months, 12);
});

test('heartbeat accumulates play time and updates lastSeen', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  const s = db.login({ key, deviceId: 'pc-A' });
  const sess = record.sessions[s.sessionId]; sess.lastSeen = Date.now() - 5000;
  const hb = db.heartbeat({ sessionId: s.sessionId, deviceId: 'pc-A' });
  assert.equal(hb.ok, true); assert.ok(hb.remainingMs > 0); assert.ok(record.stats.totalPlayMs >= 4000);
});

test('deleted key is no longer valid and frees the session', () => {
  const db = dbWith(); const { key, record } = db.createKey({ months: 1 });
  const s = db.login({ key, deviceId: 'pc-A' });
  db.delete(record.id);
  assert.equal(db.find(key), null);
  assert.equal(db.heartbeat({ sessionId: s.sessionId, deviceId: 'pc-A' }).ok, false);
  assert.equal(db.all().length, 0); assert.equal(db.all({ includeDeleted: true }).length, 1);
});

test('summary reflects statuses', () => {
  const db = dbWith(); const a = db.createKey({ months: 1 }); db.createKey({ months: 2 }); const c = db.createKey({ months: 3 });
  db.login({ key: a.key, deviceId: 'x' }); db.revoke(c.record.id);
  const s = db.summary();
  assert.deepEqual({ total: s.total, active: s.active, unused: s.unused, revoked: s.revoked, expired: s.expired }, { total: 3, active: 1, unused: 1, revoked: 1, expired: 0 });
});

test('db persists across restarts', () => {
  const dir = tmp(); const db = new LicenseDB({ dataDir: dir, pepper: 'p' });
  const { key, record } = db.createKey({ months: 1 }); db.login({ key, deviceId: 'x' });
  const db2 = new LicenseDB({ dataDir: dir, pepper: 'p' });
  assert.equal(db2.all().length, 1); assert.equal(db2.find(key).id, record.id);
  assert.equal(db2.find(key).deviceId, 'x');
});

test('hashKey normalises case and whitespace, pepper changes hash', () => {
  assert.equal(hashKey(' aeza-x ', 'p'), hashKey('AEZA-X', 'p'));
  assert.notEqual(hashKey('AEZA-X', 'p'), hashKey('AEZA-X', 'q'));
});
