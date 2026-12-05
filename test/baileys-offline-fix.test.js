'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { applyBaileysOfflineFix } = require('../scripts/apply-baileys-offline-fix');

test('Baileys 6.7.24 patch corrects string booleans and adds a bounded initial-buffer fallback', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hossam-baileys-patch-'));
  const packageRoot = path.join(root, 'node_modules', '@whiskeysockets', 'baileys');
  const socketDir = path.join(packageRoot, 'lib', 'Socket');
  fs.mkdirSync(socketDir, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@whiskeysockets/baileys', version: '6.7.24' }));

  const receivePath = path.join(socketDir, 'messages-recv.js');
  fs.writeFileSync(receivePath, [
    'const isOffline = !!node.attrs.offline;',
    "await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify');",
    'offline: !!attrs.offline,',
    'offline: !!attrs.offline,'
  ].join('\n'));

  const socketPath = path.join(socketDir, 'socket.js');
  fs.writeFileSync(socketPath, [
    'let didStartBuffer = false;',
    'process.nextTick(() => {',
    '\t\tev.buffer();',
    '\t\tdidStartBuffer = true;',
    '});',
    'if (didStartBuffer) {',
    '\t\t\tev.flush();',
    "\t\t\tlogger.trace('flushed events for initial buffer');",
    '\t\t}'
  ].join('\n'));

  try {
    assert.deepEqual(applyBaileysOfflineFix(root), { version: '6.7.24', patchedFiles: 2, timeoutMs: 60000 });
    const receive = fs.readFileSync(receivePath, 'utf8');
    assert.match(receive, /node\.attrs\.offline === '1' \|\| node\.attrs\.offline === 'true'/);
    assert.match(receive, /offline: attrs\.offline === '1' \|\| attrs\.offline === 'true'/);
    assert.doesNotMatch(receive, /!!node\.attrs\.offline|!!attrs\.offline/);

    const socket = fs.readFileSync(socketPath, 'utf8');
    assert.match(socket, /initialSyncFlushTimer = setTimeout/);
    assert.match(socket, /ev\.flush\(\);[\s\S]*logger\.warn\('Initial WhatsApp event buffer timed out/);
    assert.match(socket, /clearTimeout\(initialSyncFlushTimer\)/);

    const once = { receive, socket };
    applyBaileysOfflineFix(root);
    assert.equal(fs.readFileSync(receivePath, 'utf8'), once.receive);
    assert.equal(fs.readFileSync(socketPath, 'utf8'), once.socket);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Baileys patch refuses an unreviewed dependency version', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hossam-baileys-version-'));
  const packageRoot = path.join(root, 'node_modules', '@whiskeysockets', 'baileys');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ version: '7.0.1' }));
  try {
    assert.throws(() => applyBaileysOfflineFix(root), /Expected @whiskeysockets\/baileys 6\.7\.24/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('installed Baileys package contains the applied compatibility patch', () => {
  const packageRoot = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
  const installed = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(installed.version, '6.7.24');

  const receive = fs.readFileSync(path.join(packageRoot, 'lib', 'Socket', 'messages-recv.js'), 'utf8');
  assert.match(receive, /const isOffline = node\.attrs\.offline === '1' \|\| node\.attrs\.offline === 'true';/);
  assert.doesNotMatch(receive, /const isOffline = !!node\.attrs\.offline;/);
  assert.doesNotMatch(receive, /node\.attrs\.offline \? 'append' : 'notify'/);
  assert.doesNotMatch(receive, /offline: !!attrs\.offline/);

  const socket = fs.readFileSync(path.join(packageRoot, 'lib', 'Socket', 'socket.js'), 'utf8');
  assert.match(socket, /initialSyncFlushTimer = setTimeout/);
  assert.match(socket, /closed \|\| !didStartBuffer/);
  assert.match(socket, /clearTimeout\(initialSyncFlushTimer\)/);
});
