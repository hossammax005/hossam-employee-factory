'use strict';

const fs = require('node:fs');
const path = require('node:path');

const EXPECTED_BAILEYS_VERSION = '6.7.24';
const INITIAL_SYNC_FLUSH_TIMEOUT_MS = 60_000;

function replaceExactlyOnce(source, before, after, label) {
  if (source.includes(after)) return source;
  const first = source.indexOf(before);
  if (first === -1 || source.indexOf(before, first + before.length) !== -1) {
    throw new Error('Baileys compatibility patch could not safely locate exactly one ' + label + ' anchor.');
  }
  return source.slice(0, first) + after + source.slice(first + before.length);
}

function patchMessagesReceive(file) {
  let source = fs.readFileSync(file, 'utf8');
  source = replaceExactlyOnce(source, 'const isOffline = !!node.attrs.offline;',
    "const isOffline = node.attrs.offline === '1' || node.attrs.offline === 'true';", 'offline queue routing');
  source = replaceExactlyOnce(source, "await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify');",
    "await upsertMessage(msg, node.attrs.offline === '1' || node.attrs.offline === 'true' ? 'append' : 'notify');",
    'message upsert classification');
  const callOfflineBefore = 'offline: !!attrs.offline,';
  const callOfflineAfter = "offline: attrs.offline === '1' || attrs.offline === 'true',";
  if (source.includes(callOfflineBefore)) {
    source = source.split(callOfflineBefore).join(callOfflineAfter);
  } else if (!source.includes(callOfflineAfter)) {
    throw new Error('Baileys compatibility patch could not locate call offline classification anchors.');
  }
  fs.writeFileSync(file, source);
}

function patchSocket(file) {
  let source = fs.readFileSync(file, 'utf8');
  if (!source.includes('let initialSyncFlushTimer;')) {
    source = replaceExactlyOnce(source, 'let didStartBuffer = false;',
      'let didStartBuffer = false;\n\tlet initialSyncFlushTimer;', 'initial event buffer timer declaration');
  }

  if (!source.includes('initialSyncFlushTimer = setTimeout')) {
    const timerCode = [
      'didStartBuffer = true;',
      '\t\t\tinitialSyncFlushTimer = setTimeout(() => {',
      '\t\t\t\tif (closed || !didStartBuffer) return;',
      '\t\t\t\tdidStartBuffer = false;',
      '\t\t\t\tev.flush();',
      "\t\t\t\tlogger.warn('Initial WhatsApp event buffer timed out; flushed without offline marker');",
      '\t\t\t}, ' + INITIAL_SYNC_FLUSH_TIMEOUT_MS + ');',
      '\t\t\tinitialSyncFlushTimer.unref?.();'
    ].join('\n');
    source = replaceExactlyOnce(source, 'didStartBuffer = true;', timerCode, 'initial event buffer timeout');
  }

  const offlineFlushPattern = /if\s*\(didStartBuffer\)\s*\{\s*ev\.flush\(\);?\s*logger\.trace\(['"]flushed events for initial buffer['"]\);?\s*\}/;
  if (!source.includes('clearTimeout(initialSyncFlushTimer)')) {
    const matches = source.match(offlineFlushPattern);
    if (!matches) throw new Error('Baileys compatibility patch could not locate the offline marker buffer flush block.');
    source = source.replace(offlineFlushPattern, [
      'if (didStartBuffer) {',
      '  ev.flush();',
      '  didStartBuffer = false;',
      "  logger.trace('flushed events for initial buffer');",
      '}',
      'if (initialSyncFlushTimer) {',
      '  clearTimeout(initialSyncFlushTimer);',
      '  initialSyncFlushTimer = undefined;',
      '}'
    ].join('\n'));
  }
  fs.writeFileSync(file, source);
}

function applyBaileysOfflineFix(projectRoot = process.cwd()) {
  const packageRoot = path.join(projectRoot, 'node_modules', '@whiskeysockets', 'baileys');
  const packageJsonPath = path.join(packageRoot, 'package.json');
  if (!fs.existsSync(packageJsonPath)) throw new Error('Baileys is not installed; cannot apply the WhatsApp compatibility patch.');
  const installed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (installed.version !== EXPECTED_BAILEYS_VERSION) {
    throw new Error('Expected @whiskeysockets/baileys ' + EXPECTED_BAILEYS_VERSION +
      ' but found ' + String(installed.version) + '. Review the patch before changing the pinned version.');
  }
  const receiveFile = path.join(packageRoot, 'lib', 'Socket', 'messages-recv.js');
  const socketFile = path.join(packageRoot, 'lib', 'Socket', 'socket.js');
  for (const file of [receiveFile, socketFile]) {
    if (!fs.existsSync(file)) throw new Error('Expected Baileys 6.7.24 file is missing: ' + file);
  }
  patchMessagesReceive(receiveFile);
  patchSocket(socketFile);
  return { version: installed.version, patchedFiles: 2, timeoutMs: INITIAL_SYNC_FLUSH_TIMEOUT_MS };
}

if (require.main === module) {
  try {
    const result = applyBaileysOfflineFix();
    process.stdout.write('[HOSSAM-X] Baileys offline-event compatibility patch ready: ' + JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write('[HOSSAM-X] Baileys compatibility patch failed safely: ' + error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = { applyBaileysOfflineFix, patchMessagesReceive, patchSocket };
