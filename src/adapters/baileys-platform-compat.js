'use strict';
const fs = require('node:fs');
const path = require('node:path');

const EXPECTED_BAILEYS_VERSION = '6.7.24';
const WEB_PLATFORM_LINE = 'platform: proto.ClientPayload.UserAgent.Platform.WEB,';
const MACOS_PLATFORM_LINE = 'platform: proto.ClientPayload.UserAgent.Platform.MACOS,';

/**
 * Baileys 6.7.24 advertises UserAgent.Platform.WEB, which WhatsApp currently
 * rejects for fresh device registration with 405. Apply the narrowly-scoped
 * upstream-compatible MACOS platform change before the package is first loaded.
 *
 * This is intentionally version-pinned and fail-closed: a future Baileys update
 * must be reviewed rather than silently patched against unknown source.
 */
function ensureBaileysMacOSPlatform({ packageEntryPath = require.resolve('@whiskeysockets/baileys') } = {}) {
  const libDirectory = path.dirname(packageEntryPath);
  const packageRoot = path.resolve(libDirectory, '..');
  const packageJsonPath = path.join(packageRoot, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

  if (packageJson.version !== EXPECTED_BAILEYS_VERSION) {
    throw new Error(
      'Baileys macOS compatibility patch expects version ' + EXPECTED_BAILEYS_VERSION +
      '; found ' + packageJson.version + '. Refusing an unreviewed dependency patch.'
    );
  }

  const targetPath = path.join(libDirectory, 'Utils', 'validate-connection.js');
  const source = fs.readFileSync(targetPath, 'utf8');
  const webCount = source.split(WEB_PLATFORM_LINE).length - 1;
  const macOSCount = source.split(MACOS_PLATFORM_LINE).length - 1;

  if (webCount === 0 && macOSCount === 1) {
    return { patched: false, platform: 'MACOS', version: packageJson.version };
  }
  if (webCount !== 1 || macOSCount !== 0) {
    throw new Error('Baileys validate-connection.js did not match the expected 6.7.24 source; refusing to modify it.');
  }

  const updated = source.replace(WEB_PLATFORM_LINE, MACOS_PLATFORM_LINE);
  const temporaryPath = targetPath + '.hossam-' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temporaryPath, updated, { mode: fs.statSync(targetPath).mode, flag: 'wx' });
    fs.renameSync(temporaryPath, targetPath);
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch {}
    throw new Error('Could not safely apply the Baileys macOS compatibility patch: ' + error.message);
  }

  return { patched: true, platform: 'MACOS', version: packageJson.version };
}

module.exports = { ensureBaileysMacOSPlatform, EXPECTED_BAILEYS_VERSION };
