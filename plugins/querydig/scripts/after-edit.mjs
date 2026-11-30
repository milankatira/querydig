#!/usr/bin/env node
// PostToolUse hook: after Claude edits a source file, check just that file with querydig.
// High or critical findings go back to Claude (exit 2 + stderr) so it can fix them right away.
// Anything else (unsupported file, querydig unavailable, no findings) exits 0 silently.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve } from 'node:path';

const EXT = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.py', '.go', '.java', '.rb', '.php']);

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
let input;
try { input = JSON.parse(raw); } catch { process.exit(0); }

const cwd = input.cwd || process.cwd();
const fp = input.tool_input?.file_path;
if (!fp || !EXT.has(extname(fp).toLowerCase())) process.exit(0);
const file = isAbsolute(fp) ? fp : resolve(cwd, fp);
if (!existsSync(file) || relative(cwd, file).startsWith('..')) process.exit(0);

let summary;
try {
  const out = execFileSync('npx', ['-y', 'querydig@latest', cwd, '--files', file, '--min-severity', 'high', '--format', 'json'], {
    cwd, encoding: 'utf8', timeout: 80_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
  });
  summary = JSON.parse(out);
} catch {
  process.exit(0); // never block the session on a querydig problem
}

const findings = summary?.findings ?? [];
if (!findings.length) process.exit(0);

const lines = [`querydig found ${findings.length} high/critical database query issue(s) in ${relative(cwd, file)}:`];
for (const f of findings.slice(0, 10)) {
  lines.push(`- ${f.severity.toUpperCase()} ${f.ruleId} ${f.title} at line ${f.line}: ${f.message}`);
  if (f.fix) lines.push(`  fix: ${f.fix}`);
}
lines.push('Rewrite the query so it keeps the same behavior (batch with IN/$in, include/select_related/Preload, bulk writes, limits), or add a `querydig-ignore <RULE>` comment with a reason if it is intentional.');
process.stderr.write(lines.join('\n') + '\n');
process.exit(2);
