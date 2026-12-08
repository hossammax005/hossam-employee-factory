'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { main, buildEmployeeConfig, parseOptions, usage } = require('../scripts/manage-employees');

test('employee config keeps identity, prompt, model and concurrency separate without sender restrictions', () => {
  const config = buildEmployeeConfig({ name: 'Restaurant Assistant', role: 'Restaurant Support', prompt: 'Answer menu questions.', model: 'openai/gpt-oss-120b', 'max-ai': '1' });
  assert.equal(config.identity.name, 'Restaurant Assistant');
  assert.equal(config.instructions.systemPrompt, 'Answer menu questions.');
  assert.equal(config.groq.model, 'openai/gpt-oss-120b');
  assert.equal(config.limits.maxConcurrentAiRequests, 1);
  assert.equal(Object.hasOwn(config, 'messaging'), false);
});

test('create makes a stopped employee and never starts WhatsApp', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hx-e2-create-'));
  const output = { lines: [], log(value) { this.lines.push(value); } };
  try {
    const result = await main(['create', 'E2', '--name', 'Restaurant Assistant', '--role', 'Restaurant Support', '--prompt', 'Help customers with menu questions.'], { dataDir, stdout: output });
    assert.equal(result.result, 'EMPLOYEE_CREATED');
    assert.equal(result.lifecycle, 'STOPPED');
    assert.equal(result.whatsappStarted, false);
    const listed = await main(['list'], { dataDir, stdout: output });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'E2');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('sender allowlist options and commands are not part of the employee manager', () => {
  assert.throws(() => parseOptions(['E2', '--allow-sender', '201000000000@s.whatsapp.net']), /Unknown option/);
  assert.match(usage(), /create <id>/);
  assert.doesNotMatch(usage(), /allow-sender/);
});

test('invalid max AI concurrency is rejected', () => {
  assert.throws(() => buildEmployeeConfig({ name: 'X', role: 'Y', prompt: 'Z', 'max-ai': '3' }), /must be 1 or 2/);
});

test('pair keeps the employee running after the first successful connection until shutdown', async () => {
  const { EventEmitter } = require('node:events');
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hx-pair-running-'));
  const processLike = new EventEmitter();
  let started = false;
  let stopped = false;
  const employee = { id: 'E3_KOSHARY_015' };
  const adapter = { requestPairingCode: async phone => {
    assert.equal(phone, '+201515338678');
    return 'ABCD1234';
  } };
  const lifecycle = {
    instances: new Map([[employee.id, { adapter }]]),
    async recoverInterrupted(ids) { assert.deepEqual(ids, [employee.id]); },
    async start(found) { assert.equal(found.id, employee.id); started = true; },
    getConnectionState() { return 'CONNECTED'; },
    async stop(id) { assert.equal(id, employee.id); stopped = true; }
  };
  const repository = { async get(id) { return id === employee.id ? employee : null; } };
  const output = {
    lines: [],
    log(value) {
      this.lines.push(value);
      if (String(value).includes('EMPLOYEE_PAIRED_AND_RUNNING')) {
        setImmediate(() => processLike.emit('SIGINT'));
      }
    }
  };
  try {
    const result = await main(['pair', employee.id, '+201515338678'], {
      dataDir,
      processLike,
      stdout: output,
      logger: { info() {}, warn() {}, error() {} },
      createLifecycle: async () => ({ lifecycle, repository })
    });
    assert.equal(started, true);
    assert.equal(stopped, true);
    assert.equal(result.result, 'STOPPING');
    assert.ok(output.lines.some(line => String(line).includes('EMPLOYEE_PAIRED_AND_RUNNING')));
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
