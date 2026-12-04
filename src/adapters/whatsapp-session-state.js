'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const SESSION_STATES = Object.freeze({
  FRESH: 'FRESH',
  INCOMPLETE: 'INCOMPLETE',
  PAIRING_RECORDED: 'PAIRING_RECORDED',
  CORRUPT_OR_UNKNOWN: 'CORRUPT_OR_UNKNOWN'
});

const MAX_CREDS_BYTES = 5 * 1024 * 1024;

class SessionNotStartableError extends Error {
  constructor(state, reason) {
    const code = state === SESSION_STATES.INCOMPLETE
      ? 'AUTH_STATE_INCOMPLETE'
      : 'AUTH_STATE_UNKNOWN';
    super(`WhatsApp session is not safe to start: ${code} (${reason}).`);
    this.name = 'SessionNotStartableError';
    this.code = code;
    this.state = state;
    this.reason = reason;
  }
}

function isValidBase64Bytes(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length > 0 && decoded.toString('base64') === value;
}

function isNonEmptyBytes(value) {
  if (value instanceof Uint8Array) return value.length > 0;
  // protobufjs JSON output stores bytes fields as direct Base64 strings.
  if (isValidBase64Bytes(value)) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.type !== 'Buffer') return false;

  // Baileys 6.7.24 BufferJSON serializes Buffer data as Base64 text.
  // Also accept the standard JSON Buffer representation used by older/runtime tooling.
  if (typeof value.data === 'string') return isValidBase64Bytes(value.data);
  if (!Array.isArray(value.data) || value.data.length === 0) return false;
  return value.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255);
}

function isValidAccount(account) {
  if (!account || typeof account !== 'object' || Array.isArray(account)) return false;
  return ['details', 'accountSignatureKey', 'accountSignature', 'deviceSignature']
    .every(field => isNonEmptyBytes(account[field]));
}

function restoreAccountBytes(account) {
  if (!account || typeof account !== 'object' || Array.isArray(account)) {
    throw new TypeError('WhatsApp account identity must be an object.');
  }
  for (const field of ['details', 'accountSignatureKey', 'accountSignature', 'deviceSignature']) {
    const value = account[field];
    if (typeof value === 'string') {
      if (!isValidBase64Bytes(value)) {
        throw new TypeError(`WhatsApp account identity field ${field} is not valid Base64.`);
      }
      // Baileys 6.7.24 persists protobuf byte fields as Base64 strings.
      // Restore the Uint8Array-compatible representation expected at runtime.
      account[field] = Buffer.from(value, 'base64');
    }
  }
  return account;
}

function classifyCreds(creds) {
  if (!creds || typeof creds !== 'object' || Array.isArray(creds)) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'CREDS_NOT_OBJECT' };
  }

  const hasMe = creds.me !== undefined && creds.me !== null;
  const hasAccount = creds.account !== undefined && creds.account !== null;

  if (hasMe && (!creds.me || typeof creds.me !== 'object' || Array.isArray(creds.me) ||
      typeof creds.me.id !== 'string' || !creds.me.id)) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'ME_INVALID' };
  }
  if (hasAccount && !isValidAccount(creds.account)) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'ACCOUNT_INVALID' };
  }
  if (hasAccount && !hasMe) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'ACCOUNT_WITHOUT_ME' };
  }
  if (hasMe && !hasAccount) {
    return { state: SESSION_STATES.INCOMPLETE, reason: 'ME_WITHOUT_ACCOUNT' };
  }
  if (hasMe && hasAccount) {
    return { state: SESSION_STATES.PAIRING_RECORDED, reason: 'ACCOUNT_RECORDED' };
  }
  if (creds.registered === true) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'REGISTERED_WITHOUT_ME' };
  }
  return { state: SESSION_STATES.FRESH, reason: 'NO_PAIRING_DATA' };
}

async function inspectSessionDir(sessionDir, { fsApi = fs, maxBytes = MAX_CREDS_BYTES } = {}) {
  if (typeof sessionDir !== 'string' || !sessionDir) {
    throw new TypeError('sessionDir must be a non-empty string.');
  }

  let directory;
  try {
    directory = await fsApi.stat(sessionDir);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: SESSION_STATES.FRESH, reason: 'NO_SESSION_DIR' };
    }
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'SESSION_DIR_UNREADABLE' };
  }
  if (!directory.isDirectory()) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'NOT_A_DIRECTORY' };
  }

  const credsPath = path.join(sessionDir, 'creds.json');
  let credsFile;
  try {
    credsFile = await fsApi.stat(credsPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'CREDS_UNREADABLE' };
    }
    try {
      const entries = await fsApi.readdir(sessionDir);
      return entries.length === 0
        ? { state: SESSION_STATES.FRESH, reason: 'EMPTY_SESSION_DIR' }
        : { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'CREDS_MISSING_WITH_FILES' };
    } catch {
      return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'SESSION_DIR_UNREADABLE' };
    }
  }

  if (!credsFile.isFile()) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'CREDS_NOT_A_FILE' };
  }
  if (credsFile.size > maxBytes) {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'CREDS_TOO_LARGE' };
  }

  let raw;
  try {
    raw = await fsApi.readFile(credsPath, 'utf8');
  } catch {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'CREDS_UNREADABLE' };
  }

  let creds;
  try {
    creds = JSON.parse(raw);
  } catch {
    return { state: SESSION_STATES.CORRUPT_OR_UNKNOWN, reason: 'CREDS_INVALID_JSON' };
  }
  return classifyCreds(creds);
}

function assertSessionStartable(inspection) {
  if (inspection?.state === SESSION_STATES.FRESH) return { mode: 'pair' };
  if (inspection?.state === SESSION_STATES.PAIRING_RECORDED) return { mode: 'login' };
  if (inspection?.state === SESSION_STATES.INCOMPLETE ||
      inspection?.state === SESSION_STATES.CORRUPT_OR_UNKNOWN) {
    throw new SessionNotStartableError(inspection.state, inspection.reason || 'UNKNOWN');
  }
  throw new TypeError('inspection.state is not a known WhatsApp session state.');
}

function assertPairingAllowed(inspection, creds) {
  if (inspection?.state !== SESSION_STATES.FRESH) {
    throw new Error('Pairing is allowed only for a fresh WhatsApp session.');
  }
  const inMemory = classifyCreds(creds);
  if (inMemory.state !== SESSION_STATES.FRESH) {
    throw new SessionNotStartableError(inMemory.state, inMemory.reason || 'PAIRING_NOT_ALLOWED');
  }
  return true;
}

module.exports = {
  SESSION_STATES,
  SessionNotStartableError,
  classifyCreds,
  restoreAccountBytes,
  inspectSessionDir,
  assertSessionStartable,
  assertPairingAllowed
};
