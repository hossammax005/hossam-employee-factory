'use strict';
const path = require('node:path');
const { EmployeeService } = require('../src/employees/employee-service');
const { EmployeeRepository } = require('../src/employees/employee-repository');
const { createLifecycle: createLifecycleDefault } = require('../index');

function parseOptions(args) {
  const result = { positional: [] };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) {
      const value = args[++i];
      if (!value) throw new Error(token + ' requires a value.');
      const key = token.slice(2);
      if (!['name', 'role', 'prompt', 'model', 'max-ai'].includes(key)) throw new Error('Unknown option: ' + token);
      result[key] = value;
    } else result.positional.push(token);
  }
  return result;
}

function buildEmployeeConfig(options) {
  for (const key of ['name', 'role', 'prompt']) {
    if (typeof options[key] !== 'string' || !options[key].trim()) throw new Error('--' + key + ' is required.');
  }
  const maxConcurrentAiRequests = options['max-ai'] === undefined ? 1 : Number(options['max-ai']);
  if (!Number.isInteger(maxConcurrentAiRequests) || maxConcurrentAiRequests < 1 || maxConcurrentAiRequests > 2) {
    throw new Error('--max-ai must be 1 or 2.');
  }
  return {
    identity: { name: options.name.trim(), role: options.role.trim() },
    instructions: { systemPrompt: options.prompt.trim() },
    groq: { model: options.model?.trim() || process.env.GROQ_MODEL || 'openai/gpt-oss-120b' },
    limits: { maxConcurrentAiRequests }
  };
}

function usage() {
  return [
    'Usage:',
    '  npm run employees -- create <id> --name "Name" --role "Role" --prompt "Instructions" [--model MODEL] [--max-ai 1|2]',
    '  npm run employees -- list',
    '  npm run employees -- pair <id> <phone-to-pair>',
    '  npm run employees -- run <id> [id...]',
    '',
    'Create never starts WhatsApp. Pair connects the account and then keeps the employee running; stop it with Ctrl+C. Run starts already-paired employees.'
  ].join('\n');
}

async function waitForShutdown(processLike) {
  await new Promise(resolve => {
    processLike.once('SIGINT', resolve);
    processLike.once('SIGTERM', resolve);
  });
}

async function main(argv = process.argv.slice(2), dependencies = {}) {
  const dataDir = dependencies.dataDir || process.env.HOSSAM_DATA_DIR || path.join(process.cwd(), 'runtime-data');
  const processLike = dependencies.processLike || process;
  const logger = dependencies.logger || console;
  const createLifecycle = dependencies.createLifecycle || createLifecycleDefault;
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help') {
    (dependencies.stdout || console).log(usage());
    return { command: 'help' };
  }

  const service = new EmployeeService({ dataDir });
  if (command === 'create') {
    const parsed = parseOptions(rest);
    const [id] = parsed.positional;
    if (!id) throw new Error('create requires an employee id.');
    const employee = await service.createEmployee({ id, config: buildEmployeeConfig(parsed) });
    const result = { result: 'EMPLOYEE_CREATED', id: employee.id, name: employee.config.identity.name, lifecycle: employee.lifecycle, configVersion: employee.currentConfigVersion, whatsappStarted: false };
    (dependencies.stdout || console).log(JSON.stringify(result, null, 2));
    return result;
  }

  if (command === 'list') {
    const repository = new EmployeeRepository(dataDir);
    const employees = await repository.listEmployees();
    const result = employees.map(e => ({ id: e.id, name: e.config?.identity?.name, role: e.config?.identity?.role, lifecycle: e.lifecycle, configVersion: e.currentConfigVersion, model: e.config?.groq?.model || process.env.GROQ_MODEL || 'openai/gpt-oss-120b' }));
    (dependencies.stdout || console).log(JSON.stringify(result, null, 2));
    return result;
  }

  if (command === 'pair' || command === 'run') {
    const ids = command === 'pair' ? [rest[0]] : rest;
    const phone = command === 'pair' ? rest[1] : null;
    if (!ids.length || ids.some(id => !id)) throw new Error(command + ' requires an employee id.');
    if (command === 'pair' && (!phone || !/^\+?\d{8,15}$/.test(phone))) throw new Error('pair requires an international phone number with 8-15 digits.');
    const { lifecycle, repository } = await createLifecycle({ dataDir, baileys: dependencies.baileys, axios: dependencies.axios, logger });
    // Recover only the requested employee(s); never rewrite other employees' lifecycle records.
    await lifecycle.recoverInterrupted(ids);
    const started = [];
    try {
      for (const id of ids) {
        const employee = await repository.get(id);
        if (!employee) throw new Error('Employee not found: ' + id);
        await lifecycle.start(employee);
        started.push(id);
      }
      if (command === 'pair') {
        const adapter = lifecycle.instances.get(ids[0])?.adapter;
        const code = await adapter.requestPairingCode(phone);
        (dependencies.stdout || console).log(JSON.stringify({ result: 'PAIRING_CODE_READY', id: ids[0], code, note: 'Enter this code in WhatsApp Linked Devices. After connection, this process stays running and handles messages. Stop it with Ctrl+C.' }, null, 2));
        while (!['CONNECTED', 'LOGGED_OUT', 'ERROR'].includes(lifecycle.getConnectionState(ids[0]))) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        const state = lifecycle.getConnectionState(ids[0]);
        (dependencies.stdout || console).log(JSON.stringify({ id: ids[0], connectionState: state }));
        if (state !== 'CONNECTED') return { id: ids[0], connectionState: state };

        // Do not tear down the socket immediately after the first successful pairing.
        // Keep the newly paired employee online so it can receive and answer messages.
        (dependencies.stdout || console).log(JSON.stringify({
          result: 'EMPLOYEE_PAIRED_AND_RUNNING',
          employees: ids,
          note: 'WhatsApp is connected. The employee is now active; press Ctrl+C only when you want to stop it.'
        }, null, 2));
        await waitForShutdown(processLike);
        return { result: 'STOPPING', employees: ids };
      }
      (dependencies.stdout || console).log(JSON.stringify({ result: 'EMPLOYEES_RUNNING', employees: ids, note: 'WhatsApp connection is asynchronous. Press Ctrl+C to stop all listed employees.' }, null, 2));
      await waitForShutdown(processLike);
      return { result: 'STOPPING', employees: ids };
    } finally {
      for (const id of started.reverse()) await lifecycle.stop(id).catch(error => logger?.error?.('Failed to stop ' + id + ':', error.message));
    }
  }

  throw new Error('Unknown command: ' + command + '\n' + usage());
}
if (require.main === module) {
  main().catch(error => { console.error('Employee manager failed:', error.message); process.exitCode = 1; });
}
module.exports = { main, parseOptions, buildEmployeeConfig, usage };
