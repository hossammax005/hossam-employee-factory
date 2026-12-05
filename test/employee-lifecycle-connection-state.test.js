'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EmployeeLifecycle } = require('../src/runtime/employee-lifecycle');

test('employee RUNNING lifecycle state is distinct from WhatsApp CONNECTED state', async () => {
  const record = { id: 'E1', lifecycle: 'STOPPED', updatedAt: new Date().toISOString() };
  const repository = {
    async withEmployeeLock(id, fn) { return fn(); },
    async get() { return record; },
    async save(value) { Object.assign(record, value); return record; }
  };
  let connectionState = 'CONNECTING';
  const lifecycle = new EmployeeLifecycle({
    repository,
    adapterFactory: async () => ({
      start: async () => {},
      stop: async () => {},
      getConnectionState: () => connectionState
    })
  });
  await lifecycle.start(record);
  assert.equal(lifecycle.getStatus('E1'), 'RUNNING');
  assert.equal(lifecycle.getConnectionState('E1'), 'CONNECTING');
  connectionState = 'CONNECTED';
  assert.equal(lifecycle.getConnectionState('E1'), 'CONNECTED');
});

test('scoped recovery changes only the requested employee lifecycle record', async () => {
  const records = new Map([
    ['E1', { id: 'E1', lifecycle: 'RUNNING', updatedAt: 'old-e1' }],
    ['E2', { id: 'E2', lifecycle: 'STARTING', updatedAt: 'old-e2' }],
    ['E3_KOSHARY', { id: 'E3_KOSHARY', lifecycle: 'RUNNING', updatedAt: 'old-e3' }]
  ]);
  const repository = {
    async withEmployeeLock(id, fn) { return fn(); },
    async get(id) { const value = records.get(id); return value ? { ...value } : null; },
    async save(value) { records.set(value.id, { ...value }); return value; },
    async listEmployees() { return [...records.values()].map(value => ({ ...value })); }
  };
  const lifecycle = new EmployeeLifecycle({
    repository,
    adapterFactory: async () => ({ start: async () => {}, stop: async () => {} })
  });

  const result = await lifecycle.recoverInterrupted(['E3_KOSHARY']);

  assert.deepEqual(result, { interrupted: ['E3_KOSHARY'], autoStarted: [] });
  assert.equal(records.get('E1').lifecycle, 'RUNNING');
  assert.equal(records.get('E2').lifecycle, 'STARTING');
  assert.equal(records.get('E3_KOSHARY').lifecycle, 'INTERRUPTED');
  assert.equal(lifecycle.getStatus('E1'), 'STOPPED');
  assert.equal(lifecycle.getStatus('E2'), 'STOPPED');
  assert.equal(lifecycle.getStatus('E3_KOSHARY'), 'INTERRUPTED');
});
