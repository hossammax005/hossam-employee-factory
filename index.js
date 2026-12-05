'use strict';
const path = require('node:path');
const { ensureE1 } = require('./scripts/create-e1');
const { EmployeeRepository } = require('./src/employees/employee-repository');
const { EmployeeLifecycle } = require('./src/runtime/employee-lifecycle');
const { WhatsAppAdapter } = require('./src/adapters/whatsapp-adapter');
const { GroqClient } = require('./src/adapters/groq-client');
const { DeliveryLedger } = require('./src/delivery-ledger');
function parseSenderList(value) {
  if (value === undefined || value === null) return null;
  return String(value).split(',').map(value => value.trim()).filter(Boolean);
}

function applyMessagingEnvironment(employee, env = process.env) {
  const messaging = { ...(employee.config?.messaging || {}) };
  const allowedSenders = parseSenderList(env.HOSSAM_ALLOWED_SENDERS);
  const blockedSenders = parseSenderList(env.HOSSAM_BLOCKED_SENDERS);
  if (allowedSenders !== null) messaging.allowedSenders = allowedSenders;
  if (blockedSenders !== null) messaging.blockedSenders = [...new Set([...(messaging.blockedSenders || []), ...blockedSenders])];
  return { ...employee, config: { ...employee.config, messaging } };
}

async function createLifecycle({ dataDir = process.env.HOSSAM_DATA_DIR || path.join(process.cwd(), 'runtime-data'), ...options } = {}) {
  const repository = new EmployeeRepository(dataDir);
  const deliveryLedger = new DeliveryLedger(dataDir);
  const lifecycle = new EmployeeLifecycle({ repository, adapterFactory: async employee => {
    const sessionDir = path.join(dataDir, 'whatsapp-sessions', employee.id);
    const groqClient = options.groqClient || new GroqClient({
      model: employee.config?.groq?.model || process.env.GROQ_MODEL,
      maxConcurrent: employee.config?.limits?.maxConcurrentAiRequests || 2,
      axios: options.axios,
      logger: options.logger || console
    });
    const runtimeEmployee = applyMessagingEnvironment(employee, options.env || process.env);
    return new WhatsAppAdapter({ employee: runtimeEmployee, sessionDir, groqClient, deliveryLedger, baileys: options.baileys, logger: options.logger || console });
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
  const logger = options.logger || console;
  if (deliveryRecovery.uncertain > 0) logger.warn?.('WhatsApp delivery reconciliation required for ' + deliveryRecovery.uncertain + ' SEND_UNCERTAIN message(s). No automatic resend was attempted.');
  if (deliveryRecovery.processing > 0 || deliveryRecovery.replyReady > 0) logger.warn?.('WhatsApp delivery ledger: ' + deliveryRecovery.processing + ' PROCESSING and ' + deliveryRecovery.replyReady + ' REPLY_READY record(s) remain pending. They will be held for review only when their own employee adapter starts; no historical replies will be sent automatically.');
  if (deliveryRecovery.needsReview > 0) logger.warn?.('WhatsApp delivery ledger: ' + deliveryRecovery.needsReview + ' record(s) already require operator review.');
  // This runtime entry owns E1 only; never rewrite other employees' lifecycle records.
  await lifecycle.recoverInterrupted([employee.id]);
  if (String(env.HOSSAM_AUTO_START || '').toLowerCase() === 'true') await lifecycle.start(employee);
  const shutdown = async () => { try { await lifecycle.stop(employee.id); } finally { processLike.exit?.(0); } };
  processLike.once('SIGINT', shutdown);
  processLike.once('SIGTERM', shutdown);
  return { lifecycle, deliveryLedger, deliveryRecovery, employee };
}
if (require.main === module) main().catch(error => { console.error('Runtime startup failed:', error.message); process.exitCode = 1; });
module.exports = { createLifecycle, main, parseSenderList, applyMessagingEnvironment };
