'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DeliveryLedger, DELIVERY_STATES } = require('../src/delivery-ledger');

async function fixture() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hossam-delivery-ledger-'));
  return { dataDir, ledger: new DeliveryLedger(dataDir), cleanup: () => fs.rm(dataDir, { recursive: true, force: true }) };
}

test('begin persists PROCESSING and deduplicates the same inbound message across ledger instances', async () => {
  const f = await fixture();
  try {
    const input = { employeeId: 'E1', messageId: 'wamid-001', customerId: '123@s.whatsapp.net', inboundText: 'Hello' };
    const first = await f.ledger.begin(input);
    const second = await new DeliveryLedger(f.dataDir).begin(input);
    assert.equal(first.status, DELIVERY_STATES.PROCESSING);
    assert.deepEqual(second, first);
    assert.equal((await f.ledger.list('E1')).length, 1);
  } finally { await f.cleanup(); }
});

test('rejects a message ID collision with different inbound content', async () => {
  const f = await fixture();
  try {
    await f.ledger.begin({ employeeId: 'E1', messageId: 'same-id', customerId: 'a', inboundText: 'first' });
    await assert.rejects(
      () => f.ledger.begin({ employeeId: 'E1', messageId: 'same-id', customerId: 'b', inboundText: 'second' }),
      /collision/
    );
  } finally { await f.cleanup(); }
});

test('enforces PROCESSING -> REPLY_READY -> SEND_UNCERTAIN -> SENT_PENDING_SAVE -> COMPLETED', async () => {
  const f = await fixture();
  try {
    await f.ledger.begin({ employeeId: 'E1', messageId: 'wamid-002', customerId: 'c', inboundText: 'Hi' });
    await assert.rejects(() => f.ledger.markSendUncertain('E1', 'wamid-002'), /Invalid delivery transition/);
    await f.ledger.saveReply('E1', 'wamid-002', 'Hello back');
    await f.ledger.markSendUncertain('E1', 'wamid-002');
    await f.ledger.markSentPendingSave('E1', 'wamid-002');
    await f.ledger.complete('E1', 'wamid-002');
    const record = await f.ledger.get('E1', 'wamid-002');
    assert.equal(record.status, DELIVERY_STATES.COMPLETED);
    assert.equal(record.replyText, 'Hello back');
    assert.equal(record.attempts, 1);
  } finally { await f.cleanup(); }
});

test('recovery completes SENT_PENDING_SAVE but never retries SEND_UNCERTAIN', async () => {
  const f = await fixture();
  try {
    for (const messageId of ['wamid-sent', 'wamid-uncertain']) {
      await f.ledger.begin({ employeeId: 'E1', messageId, customerId: 'c', inboundText: 'Hi' });
      await f.ledger.saveReply('E1', messageId, 'Reply');
      await f.ledger.markSendUncertain('E1', messageId);
    }
    await f.ledger.markSentPendingSave('E1', 'wamid-sent');
    const summary = await f.ledger.recover();
    assert.deepEqual(summary, { completed: 1, uncertain: 1, processing: 0, replyReady: 0 });
    assert.equal((await f.ledger.get('E1', 'wamid-sent')).status, DELIVERY_STATES.COMPLETED);
    assert.equal((await f.ledger.get('E1', 'wamid-uncertain')).status, DELIVERY_STATES.SEND_UNCERTAIN);
  } finally { await f.cleanup(); }
});

test('uncertain delivery requires explicit reconciliation before retry or completion', async () => {
  const f = await fixture();
  try {
    await f.ledger.begin({ employeeId: 'E1', messageId: 'wamid-reconcile', customerId: 'c', inboundText: 'Hi' });
    await f.ledger.saveReply('E1', 'wamid-reconcile', 'Reply');
    await f.ledger.markSendUncertain('E1', 'wamid-reconcile');
    await assert.rejects(() => f.ledger.complete('E1', 'wamid-reconcile'), /Invalid delivery transition/);
    const ready = await f.ledger.resolveUncertain('E1', 'wamid-reconcile', 'confirmed_not_sent');
    assert.equal(ready.status, DELIVERY_STATES.REPLY_READY);
    await f.ledger.markSendUncertain('E1', 'wamid-reconcile');
    const done = await f.ledger.resolveUncertain('E1', 'wamid-reconcile', 'confirmed_sent');
    assert.equal(done.status, DELIVERY_STATES.COMPLETED);
  } finally { await f.cleanup(); }
});

test('requires safe employee IDs and stable message IDs', async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.ledger.begin({ employeeId: '../outside', messageId: 'm', customerId: 'c', inboundText: 'x' }), /employeeId/);
    await assert.rejects(() => f.ledger.begin({ employeeId: 'E1', messageId: '', customerId: 'c', inboundText: 'x' }), /stable WhatsApp message ID/);
  } finally { await f.cleanup(); }
});
