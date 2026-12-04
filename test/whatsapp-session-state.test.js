'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  SESSION_STATES: S,
  classifyCreds,
  restoreAccountBytes,
  inspectSessionDir,
  assertSessionStartable,
  assertPairingAllowed
} = require('../src/adapters/whatsapp-session-state');

const fresh = () => ({ registered: false });
const incomplete = () => ({ registered: false, me: { id: '15550000001@s.whatsapp.net' } });
const bytes = () => ({ type: 'Buffer', data: [0, 1, 2] });
const base64Bytes = () => ({ type: 'Buffer', data: Buffer.from([0, 1, 2]).toString('base64') });
const directBase64Bytes = () => Buffer.from([0, 1, 2]).toString('base64');
const validAccount = (bufferFactory = bytes) => ({
  details: bufferFactory(),
  accountSignatureKey: bufferFactory(),
  accountSignature: bufferFactory(),
  deviceSignature: bufferFactory()
});
const recorded = (bufferFactory = bytes) => ({
  registered: false,
  me: { id: '15550000001@s.whatsapp.net' },
  account: validAccount(bufferFactory)
});

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hossam-session-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('classifies a new auth state as FRESH', () => {
  assert.deepEqual(classifyCreds(fresh()), { state: S.FRESH, reason: 'NO_PAIRING_DATA' });
});

test('classifies me without account as INCOMPLETE regardless of registered=false', () => {
  assert.deepEqual(classifyCreds(incomplete()), { state: S.INCOMPLETE, reason: 'ME_WITHOUT_ACCOUNT' });
});

test('classifies me plus account as PAIRING_RECORDED with array-backed Buffer data', () => {
  assert.deepEqual(classifyCreds(recorded()), { state: S.PAIRING_RECORDED, reason: 'ACCOUNT_RECORDED' });
});

test('classifies Baileys 6.7.24 Base64 BufferJSON credentials as PAIRING_RECORDED', () => {
  assert.deepEqual(classifyCreds(recorded(base64Bytes)), { state: S.PAIRING_RECORDED, reason: 'ACCOUNT_RECORDED' });
});

test('classifies Baileys protobuf JSON direct Base64 account fields as PAIRING_RECORDED', () => {
  assert.deepEqual(classifyCreds(recorded(directBase64Bytes)), { state: S.PAIRING_RECORDED, reason: 'ACCOUNT_RECORDED' });
});

test('restores direct Base64 account fields to Buffer-compatible byte arrays', () => {
  const account = validAccount(directBase64Bytes);
  const restored = restoreAccountBytes(account);
  for (const field of ['details', 'accountSignatureKey', 'accountSignature', 'deviceSignature']) {
    assert.ok(Buffer.isBuffer(restored[field]), field);
    assert.deepEqual(restored[field], Buffer.from([0, 1, 2]), field);
  }
});

test('rejects empty, malformed, or incomplete Baileys account identity fields', () => {
  const me = { id: '15550000001@s.whatsapp.net' };
  const valid = validAccount();
  for (const account of [
    {},
    { details: bytes() },
    { ...valid, deviceSignature: { type: 'Buffer', data: [] } },
    { ...valid, accountSignature: { type: 'Buffer', data: '' } },
    { ...valid, accountSignature: { type: 'Buffer', data: 'AA?=' } },
    { ...valid, accountSignature: { type: 'Buffer', data: 'not-base64' } },
    { ...valid, accountSignature: 'not-base64' }
  ]) {
    assert.equal(classifyCreds({ registered: false, me, account }).state, S.CORRUPT_OR_UNKNOWN);
  }
});

test('rejects malformed or contradictory credentials as CORRUPT_OR_UNKNOWN', () => {
  for (const value of [null, [], 'text', { registered: true }, { account: {} }, { me: { id: '' } }]) {
    assert.equal(classifyCreds(value).state, S.CORRUPT_OR_UNKNOWN);
  }
});

test('missing and empty auth directories are FRESH', () => withTempDir(async root => {
  assert.equal((await inspectSessionDir(path.join(root, 'missing'))).state, S.FRESH);
  assert.equal((await inspectSessionDir(root)).state, S.FRESH);
}));

test('reads only creds.json and detects incomplete auth without modifying it', () => withTempDir(async dir => {
  const file = path.join(dir, 'creds.json');
  await fs.writeFile(file, JSON.stringify(incomplete()));
  const before = await fs.readFile(file, 'utf8');
  const result = await inspectSessionDir(dir);
  assert.deepEqual(result, { state: S.INCOMPLETE, reason: 'ME_WITHOUT_ACCOUNT' });
  assert.equal(await fs.readFile(file, 'utf8'), before);
}));

test('reads Baileys Base64 BufferJSON credentials from creds.json as a recorded pairing', () => withTempDir(async dir => {
  const file = path.join(dir, 'creds.json');
  await fs.writeFile(file, JSON.stringify(recorded(base64Bytes)));
  assert.deepEqual(await inspectSessionDir(dir), { state: S.PAIRING_RECORDED, reason: 'ACCOUNT_RECORDED' });
}));

test('reads Baileys protobuf JSON direct Base64 account fields from creds.json', () => withTempDir(async dir => {
  const file = path.join(dir, 'creds.json');
  await fs.writeFile(file, JSON.stringify(recorded(directBase64Bytes)));
  assert.deepEqual(await inspectSessionDir(dir), { state: S.PAIRING_RECORDED, reason: 'ACCOUNT_RECORDED' });
}));

test('unknown files without creds.json are never treated as a fresh session', () => withTempDir(async dir => {
  await fs.writeFile(path.join(dir, 'pre-key-1.json'), '{}');
  assert.deepEqual(await inspectSessionDir(dir), { state: S.CORRUPT_OR_UNKNOWN, reason: 'CREDS_MISSING_WITH_FILES' });
}));

test('invalid creds JSON is refused', () => withTempDir(async dir => {
  await fs.writeFile(path.join(dir, 'creds.json'), '{bad json');
  assert.deepEqual(await inspectSessionDir(dir), { state: S.CORRUPT_OR_UNKNOWN, reason: 'CREDS_INVALID_JSON' });
}));

test('only FRESH and fully recorded sessions may start; pairing is FRESH-only', () => {
  assert.deepEqual(assertSessionStartable({ state: S.FRESH }), { mode: 'pair' });
  assert.deepEqual(assertSessionStartable({ state: S.PAIRING_RECORDED }), { mode: 'login' });
  assert.throws(() => assertSessionStartable({ state: S.INCOMPLETE }), /AUTH_STATE_INCOMPLETE/);
  assertPairingAllowed({ state: S.FRESH }, fresh());
  assert.throws(() => assertPairingAllowed({ state: S.PAIRING_RECORDED }, recorded()), /Pairing is allowed only/);
  assert.throws(() => assertPairingAllowed({ state: S.FRESH }, incomplete()), /AUTH_STATE_INCOMPLETE/);
});
