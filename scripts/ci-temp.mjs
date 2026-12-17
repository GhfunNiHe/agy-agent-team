import { appendFileSync, mkdtempSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function isAbsoluteSingleLine(value) {
  return Boolean(value && !/[\r\n]/.test(value) && path.isAbsolute(value)
    // A Windows path like \temp is rooted but still depends on the current drive.
    && (process.platform !== 'win32' || path.parse(value).root.length > 1));
}

for (const key of ['RUNNER_TEMP', 'GITHUB_ENV']) {
  if (!isAbsoluteSingleLine(process.env[key])) {
    throw new Error(`${key} must be an absolute single-line path`);
  }
}

// Unlike the JS realpathSync implementation, the native call expands Windows 8.3 aliases.
const runnerTemp = realpathSync.native(process.env.RUNNER_TEMP);
const directory = realpathSync.native(mkdtempSync(path.join(runnerTemp, 'agent-team-ci-')));
if (!isAbsoluteSingleLine(directory) || path.dirname(directory) !== runnerTemp) {
  throw new Error('CI temp must be an absolute single-line path directly under RUNNER_TEMP');
}

// Verify that subsequent steps can create and remove files using the long path.
const probe = path.join(directory, 'write-probe');
writeFileSync(probe, 'CI temp probe', { flag: 'wx' });
unlinkSync(probe);

appendFileSync(process.env.GITHUB_ENV, ['TEMP', 'TMP', 'TMPDIR']
  .map((key) => `${key}=${directory}\n`).join(''), 'utf8');
