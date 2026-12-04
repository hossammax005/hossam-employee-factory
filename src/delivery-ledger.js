'use strict';

const { createHash } = require('node:crypto');
const { JsonFileStore } = require('./storage/json-file-store');
const { EMPLOYEE_ID_PATTERN } = require('./employees/employee-repository');

const DELIVERY_STATES = Object.freeze({
  PROCESSING: 'PROCESSING',
  REPLY_READY: 'REPLY_READY',
  SEND_UNCERTAIN: 'SEND_UNCERTAIN',
  SENT_PENDING_SAVE: 'SENT_PENDING_SAVE',
  COMPLETED: 'COMPLETED',
});

class DeliveryLedger {
  constructor(dataDir) {
    if (!dataDir) throw new TypeError('DeliveryLedger requires dataDir.');
    this.store = new JsonFileStore(dataDir);
    this.locks = new Map();
  }

  _assertEmployeeId(employeeId) {
    if (typeof employeeId !== 'string' || !EMPLOYEE_ID_PATTERN.test(employeeId)) {
      throw new TypeError('employeeId may contain only letters, numbers, underscore, and hyphen (1-64 chars).');
    }
  }

  _assertMessageId(messageId) {
    if (typeof messageId !== 'string' || !messageId.trim() || messageId.length > 512) {
      throw new TypeError('A stable WhatsApp message ID is required (1-512 characters).');
    }
  }

  _key(employeeId, messageId) {
    this._assertEmployeeId(employeeId);
    this._assertMessageId(messageId);
    return createHash('sha256').update(messageId).digest('hex');
  }

  _path(employeeId, messageId) {
    return 'delivery-ledger/' + employeeId + '/' + this._key(employeeId, messageId) + '.json';
  }

  async _withLock(key, operation) {
    const previous = this.locks.get(key) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    this.locks.set(key, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }

  async get(employeeId, messageId) {
    const relative = this._path(employeeId, messageId);
    return this._withLock(relative, () => this.store.readJson(relative));
  }

  async begin({ employeeId, messageId, customerId, inboundText }) {
    if (typeof customerId !== 'string' || !customerId.trim()) throw new TypeError('customerId is required.');
    if (typeof inboundText !== 'string' || !inboundText.trim()) throw new TypeError('inboundText is required.');
    const relative = this._path(employeeId, messageId);
    return this._withLock(relative, async () => {
      const existing = await this.store.readJson(relative);
      if (existing) {
        if (existing.customerId !== customerId || existing.inboundText !== inboundText) {
          throw new Error('WhatsApp message ID collision: stored message content does not match.');
        }
        return existing;
      }
      const now = new Date().toISOString();
      const record = {
        schemaVersion: 1,
        employeeId,
        messageId,
        customerId,
        inboundText,
        replyText: null,
        status: DELIVERY_STATES.PROCESSING,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      await this.store.writeJsonExclusive(relative, record);
      return record;
    });
  }

  async saveReply(employeeId, messageId, replyText) {
    if (typeof replyText !== 'string' || !replyText.trim()) throw new TypeError('A non-empty replyText is required.');
    return this._transition(employeeId, messageId, [DELIVERY_STATES.PROCESSING, DELIVERY_STATES.REPLY_READY], DELIVERY_STATES.REPLY_READY, {
      replyText: replyText.trim(),
      lastError: null,
    });
  }

  async markSendUncertain(employeeId, messageId) {
    return this._transition(employeeId, messageId, [DELIVERY_STATES.REPLY_READY], DELIVERY_STATES.SEND_UNCERTAIN, {
      attempts: 'increment',
      lastAttemptAt: new Date().toISOString(),
      lastError: null,
    });
  }

  async markSentPendingSave(employeeId, messageId) {
    return this._transition(employeeId, messageId, [DELIVERY_STATES.SEND_UNCERTAIN], DELIVERY_STATES.SENT_PENDING_SAVE, {
      sentAt: new Date().toISOString(),
      lastError: null,
    });
  }

  async complete(employeeId, messageId) {
    return this._transition(employeeId, messageId, [DELIVERY_STATES.SENT_PENDING_SAVE], DELIVERY_STATES.COMPLETED, {
      completedAt: new Date().toISOString(),
      lastError: null,
    });
  }

  async _transition(employeeId, messageId, allowedFrom, nextState, patch) {
    const relative = this._path(employeeId, messageId);
    return this._withLock(relative, async () => {
      const record = await this.store.readJson(relative);
      if (!record) throw new Error('Delivery ledger record not found for message: ' + messageId);
      if (record.status === nextState) return record;
      if (!allowedFrom.includes(record.status)) {
        throw new Error('Invalid delivery transition: ' + record.status + ' -> ' + nextState + '.');
      }
      const updated = { ...record, status: nextState, updatedAt: new Date().toISOString() };
      for (const [key, value] of Object.entries(patch || {})) {
        updated[key] = value === 'increment' ? (Number(record[key]) || 0) + 1 : value;
      }
      await this.store.writeJson(relative, updated);
      return updated;
    });
  }

  async resolveUncertain(employeeId, messageId, outcome) {
    if (!['confirmed_sent', 'confirmed_not_sent'].includes(outcome)) {
      throw new TypeError('outcome must be confirmed_sent or confirmed_not_sent.');
    }
    const relative = this._path(employeeId, messageId);
    return this._withLock(relative, async () => {
      const record = await this.store.readJson(relative);
      if (!record) throw new Error('Delivery ledger record not found for message: ' + messageId);
      if (record.status !== DELIVERY_STATES.SEND_UNCERTAIN) {
        throw new Error('Only SEND_UNCERTAIN records can be reconciled.');
      }
      const now = new Date().toISOString();
      const updated = outcome === 'confirmed_sent'
        ? { ...record, status: DELIVERY_STATES.COMPLETED, sentAt: now, completedAt: now, reconciledAt: now, reconciliation: outcome, updatedAt: now }
        : { ...record, status: DELIVERY_STATES.REPLY_READY, reconciledAt: now, reconciliation: outcome, updatedAt: now };
      await this.store.writeJson(relative, updated);
      return updated;
    });
  }

  async list(employeeId) {
    this._assertEmployeeId(employeeId);
    const relativeDir = 'delivery-ledger/' + employeeId;
    const entries = await this.store.list(relativeDir);
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      const record = await this.store.readJson(relativeDir + '/' + entry.name);
      if (record) records.push(record);
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async recover() {
    const employees = await this.store.list('delivery-ledger');
    const summary = { completed: 0, uncertain: 0, processing: 0, replyReady: 0 };
    for (const employeeEntry of employees) {
      if (!employeeEntry.isDirectory() || !EMPLOYEE_ID_PATTERN.test(employeeEntry.name)) continue;
      const records = await this.list(employeeEntry.name);
      for (const record of records) {
        if (record.status === DELIVERY_STATES.SENT_PENDING_SAVE) {
          await this.complete(record.employeeId, record.messageId);
          summary.completed++;
        } else if (record.status === DELIVERY_STATES.SEND_UNCERTAIN) {
          summary.uncertain++;
        } else if (record.status === DELIVERY_STATES.PROCESSING) {
          summary.processing++;
        } else if (record.status === DELIVERY_STATES.REPLY_READY) {
          summary.replyReady++;
        }
      }
    }
    return summary;
  }
}

module.exports = { DeliveryLedger, DELIVERY_STATES };
