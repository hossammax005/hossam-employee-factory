'use strict';
const path = require('node:path');
const { ensureE1 } = require('./scripts/create-e1');
const { EmployeeRepository } = require('./src/employees/employee-repository');
const { EmployeeLifecycle } = require('./src/runtime/employee-lifecycle');
const { WhatsAppAdapter } = require('./src/adapters/whatsapp-adapter');
const { GroqClient } = require('./src/adapters/groq-client');

async function createLifecycle({ dataDir = process.env.HOSSAM_DATA_DIR || path.join(process.cwd(), 'runtime-data'), ...options } = {}) {
  const repository = new EmployeeRepository(dataDir);
  const lifecycle = new EmployeeLifecycle({ repository, adapterFactory: async employee => {
    const sessionDir = path.join(dataDir, 'whatsapp-sessions', employee.id);
    const groqClient = options.groqClient || new GroqClient({ model: employee.config?.groq?.model || process.env.GROQ_MODEL });
    return new WhatsAppAdapter({ employee, sessionDir, groqClient, baileys: options.baileys, logger: options.logger || console });
  }});
  return { lifecycle, repository };
}

async function main() {
  const dataDir = process.env.HOSSAM_DATA_DIR || path.join(process.cwd(), 'runtime-data');
  const { employee } = await ensureE1({ dataDir });
  const { lifecycle, repository } = await createLifecycle({ dataDir });
  await lifecycle.recoverInterrupted();
  if (String(process.env.HOSSAM_AUTO_START).toLower === 'true') await lifecycle.start(employee);
  if (process.once) {
    process.once('SIGINT', async () => { await lifecycle.stop(employee.id); process.exit(0); });
  }
}

if (require.main === module) main().catch(error => { console.error('Runtime startup failed:', error.message); process.exitCode = 1; });
module.exports = { createLifecycle, main };
