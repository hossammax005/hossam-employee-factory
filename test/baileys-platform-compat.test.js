'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ensureBaileysMacOSPlatform } = require('../src/adapters/baileys-platform-compat');

function fixture(version = '6.7.24') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-platform-patch-'));
  const lib = path.join(root, 'lib');
  const utils = path.join(lib, 'Utils');
  fs.mkdirSync(utils, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
  const entry = path.join(lib, 'index.js');
  fs.writeFileSync(entry, '');
  const target = path.join(utils, 'validate-connection.js');
  fs.writeFileSync(target, [
    'const getUserAgent = () => ({',
    '  platform: proto.ClientPayload.UserAgent.Platform.WEB,',
    '});'
  ].join('\n'));
  return { root, entry, target };
}

test('Baileys 6.7.24 WEB platform is patched to MACOS exactly once', () => {
  const f = fixture();
  try {
    const first = ensureBaileysMacOSPlatform({ packageEntryPath: f.entry });
    assert.deepEqual(first, { patched: true, platform: 'MACOS', version: '6.7.24' });
    const source = fs.readFileSync(f.target, 'utf8');
  assert.ok(source.includes('proto.ClientPayload.UserAgent.Platform.MACOS'));
  assert.equal(source.includes('proto.ClientPayload.UserAgent.Platform.WEB'), false);
    const second = ensureBaileysMacOSPlatform({ packageEntryPath: f.entry });
    assert.deepEqual(second, { patched: false, platform: 'MACOS', version: '6.7.24' });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('Baileys platform patch refuses unknown dependency versions without changing files', () => {
  const f = fixture('7.0.0');
  try {
    assert.throws(() => ensureBaileysMacOSPlatform({ packageEntryPath: f.entry }), /expects version 6\.7\.24/);
    assert.match(fs.readFileSync(f.target, 'utf8'), /UserAgent\.Platform\.WEB/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});


test('the installed pinned Baileys dependency receives the MACOS platform patch', () => {
  const result = ensureBaileysMacOSPlatform();
  assert.equal(result.platform, 'MACOS');
  assert.equal(result.version, '6.7.24');
  const entry = require.resolve('@whiskeysockets/baileys');
  const target = path.join(path.dirname(entry), 'Utils', 'validate-connection.js');
  const source = fs.readFileSync(target, 'utf8');
  assert.ok(source.includes('proto.ClientPayload.UserAgent.Platform.MACOS'));
  assert.equal(source.includes('proto.ClientPayload.UserAgent.Platform.WEB'), false);
});

test('Baileys platform patch refuses unexpected source instead of guessing', () => {
  const f = fixture();
  try {
    fs.writeFileSync(f.target, 'const source = "different upstream implementation";');
    assert.throws(() => ensureBaileysMacOSPlatform({ packageEntryPath: f.entry }), /did not match the expected 6\.7\.24 source/);
    assert.equal(fs.readFileSync(f.target, 'utf8'), 'const source = "different upstream implementation";');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
