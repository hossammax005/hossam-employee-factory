'use strict';
const path = require('node:path');
const { ensureE1 } = require('./scripts/create-e1');
const { EmployeeRepository } = require('./src/employees/employee-repository');
const { EmployeeLifecycle } = require('./src/runtime/employee-lifecycle');
const { WhatsAppAdapter } = require('./src/adapters/whatsapp-adapter');
const { GroqClient } = require('./src/adapters/groq-client');
const { DeliveryLedger } = require('./src/delivery-ledger');
async function createLifecycle({ dataDir = process.env.HOSSAM_DATA_DIR || path.join(process.cwd(), 'runtime-data'), ...options } = {}) {
  const repository = new EmployeeRepository(dataDir);
  const deliveryLedger = new DeliveryLedger(dataDir);
  const lifecycle = new EmployeeLifecycle({ repository, adapterFactory: async employee => {
    const sessionDir = path.join(dataDir, 'whatsapp-sessions', employee.id);
    const groqClient = options.groqClient || new GroqClient({ model: employee.config?.groq?.model || process.env.GROQ_MODEL, axios: options.axios, logger: options.logger || console });
    return new WhatsAppAdapter({ employee, sessionDir, groqClient, deliveryLedger, baileys: options.baileys, logger: options.logger || console });
  }});
  return { lifecycle, repository, deliveryLedger };
}
async function main(options = {}) {
  const dataDir = options.dataDir || process.env.HOSSAM_DATA_DIR || path.join(process.cwd(), 'runtime-data');
  const env = options.env || process.env;
  const processLike = options.processLike || process;
  const { employee } = await ensureE1({ dataDir });
  const { lifecycle, deliveryLedger } = await createLifecycle({ ...options, dataDir });
  const deliveryRecovery = await deliveryLedger.recover();
  await lifecycle.recoverInterrupted();
  if (String(env.HOSSAM_AUTO_START || '').toLowerCase() === 'true') await lifecycle.start(employee);
  const shutdown = async () => { try { await lifecycle.stop(employee.id); } finally { processLike.exit?.(0); } };
  processLike.once('SIGINT', shutdown);
  processLike.once('SIGTERM', shutdown);
  return { lifecycle, deliveryLedger, deliveryRecovery, employee };
}
if (require.main === module) main().catch(error => { console.error('Runtime startup failed:', error.message); process.exitCode = 1; });
module.exports = { createLifecycle, main };
