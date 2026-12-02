'use strict';
const SESSION_OWNERS = new Map();
function claimSession(employeeId, sessionDir) {
  const key = String(sessionDir);
  const existing = SESSION_OWNERS.get(key);
  if (existing && existing !== employeeId) throw new Error(`WhatsApp session directory is already owned by employee ${existing}.`);
  for (const [dir, owner] of SESSION_OWNERS) {
    if (owner === employeeId && dir !== key) throw new Error(`WhatsApp session for employee ${employeeId} is already owned at ${dir}.`);
  }
  if (existing === employeeId) throw new Error(`WhatsApp session is already owned by employee ${employeeId}.`);
  SESSION_OWNERS.set(key, employeeId);
  return key;
}
function releaseSession(employeeId, sessionDir) {
  const key = String(sessionDir);
  if (SESSION_OWNERS.get(key) === employeeId) SESSION_OWNERS.delete(key);
}
module.exports = { claimSession, releaseSession, SESSION_OWNERS };
