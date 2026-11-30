// Runs test/suite.cjs inside a throwaway VS Code (temp profile, other extensions disabled)
// against examples/sample-app. Uses an installed VS Code when VSCODE_PATH is set.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, '..');
const settingsDir = join(ext, '..', 'examples', 'sample-app', '.vscode');
const hadSettings = existsSync(settingsDir);
try {
await runTests({
  vscodeExecutablePath: process.env.VSCODE_PATH,
  extensionDevelopmentPath: ext,
  extensionTestsPath: join(here, 'suite.cjs'),
  launchArgs: [join(ext, '..', 'examples', 'sample-app'), '--disable-extensions', '--skip-welcome', '--skip-release-notes',
    `--user-data-dir=${mkdtempSync(join(tmpdir(), 'qd-vscode-'))}`],
});
} finally {
  // the suite toggles a workspace setting; don't leave a .vscode folder in the sample app
  if (!hadSettings) rmSync(settingsDir, { recursive: true, force: true });
}
