#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command, Option } from 'commander';
import pc from 'picocolors';
import { readBaseline, writeBaseline } from './baseline.js';
import { CONFIG_FILES, loadConfig } from './config.js';
import { renderJson, renderMarkdown, renderSarif } from './report/formats.js';
import { renderHtml } from './report/html.js';
import { badgeMarkdown, upsertBadge } from './report/badge.js';
import { renderTerminal } from './report/terminal.js';
import { RULES, findRule } from './rules.js';
import { applyFixes } from './fix.js';
import { planIndexes, renderIndexScript } from './indexes.js';
import { scan } from './scan.js';
import { SEVERITIES, SEVERITY_RANK, type Severity } from './types.js';
import { VERSION } from './version.js';

const program = new Command();
program
  .name('querydig')
  .description('Find slow, N+1 and unoptimized database queries (MongoDB, SQL) in JS/TS, Python, Go, Java, Ruby and PHP code.')
  .version(VERSION)
  .addHelpText('after', `
Also available:
  VS Code extension   https://marketplace.visualstudio.com/items?itemName=milanKatira.querydig
  Claude Code plugin  claude plugin marketplace add milankatira/querydig
                      claude plugin install querydig@querydig-tools
  GitHub Action       uses: milankatira/querydig@v0
  Rules and guides    https://milankatira.github.io/querydig/rules/`);

program
  .command('scan', { isDefault: true })
  .description('Scan a project for slow query patterns')
  .argument('[path]', 'project root', '.')
  .addOption(new Option('-f, --format <format>', 'output format').choices(['terminal', 'json', 'sarif', 'md', 'html']).default('terminal'))
  .option('-o, --output <file>', 'write report to a file (default for html: querydig-report.html)')
  .addOption(new Option('--fail-on <severity>', 'exit with code 1 if any finding is at or above this severity').choices([...SEVERITIES, 'none']))
  .addOption(new Option('--min-severity <severity>', 'hide findings below this severity').choices(SEVERITIES))
  .option('--baseline <file>', 'ignore findings recorded in this baseline file')
  .option('--update-baseline [file]', 'write all current findings to a baseline file and exit 0')
  .option('--diff <ref>', 'only scan files changed since a git ref (e.g. origin/main)')
  .option('--files <files...>', 'only scan these files (paths relative to the current directory)')
  .option('--include-tests', 'also scan tests, fixtures, migrations, seeds and scripts', false)
  .option('--ignore <globs...>', 'extra glob patterns to ignore')
  .option('--rules <list>', 'only report these rule ids (comma separated)')
  .option('--disable <list>', 'disable these rule ids (comma separated)')
  .option('-c, --config <file>', 'path to a config file')
  .option('--limit <n>', 'max findings shown in terminal (0 = all)', '25')
  .option('--threads <n>', 'worker threads')
  .option('-v, --verbose', 'show confidence, fingerprints and parse errors', false)
  .option('--uri <uri>', 'read-only connection to MongoDB or Postgres for live evidence (or set QUERYDIG_DB_URI)')
  .option('--db <name>', 'MongoDB database name when the URI has none')
  .option('--slow-ms <n>', 'slow-query threshold for profiler / pg_stat_statements', '100')
  .option('--explain-execute', 'run explain with execution stats (executes queries; use a replica)', false)
  .option('--max-explain <n>', 'maximum number of query shapes to explain', '200')
  .option('--live-required', 'fail (exit 2) if the live database cannot be reached', false)
  .option('--fix', 'apply safe automatic fixes (.lean() on read-only Mongoose queries, limit 1 on existence counts, Django .exists())', false)
  .option('--dry-run', 'with --fix: show the changes without writing files', false)
  .option('--emit-indexes [file]', 'with --uri: write every suggested index to a reviewed script (.js for MongoDB, .sql for Postgres)')
  .action(async (path: string, o) => {
    const root = resolve(path);
    if (!existsSync(root)) {
      console.error(pc.red(`querydig: path not found: ${root}`));
      process.exit(2);
    }
    const cfg = loadConfig(root, o.config);
    const rules: Record<string, 'off' | Severity> = { ...(cfg.rules ?? {}) };
    for (const id of splitList(o.disable)) rules[id] = 'off';
    const only = splitList(o.rules);
    if (only.length) for (const r of RULES) if (!only.includes(r.id)) rules[r.id] = 'off';

    const baselinePath = o.baseline ? resolve(o.baseline) : undefined;
    const updating = o.updateBaseline !== undefined;
    const baseline = !updating && baselinePath ? readBaseline(baselinePath) : undefined;
    if (baselinePath && !updating && !baseline) console.error(pc.yellow(`querydig: baseline ${baselinePath} not found — reporting all findings`));

    const uri: string | undefined = o.uri ?? process.env.QUERYDIG_DB_URI;
    const live = uri
      ? { uri, db: o.db, slowMs: Number(o.slowMs) || 100, explainExecute: !!o.explainExecute, maxExplain: Number(o.maxExplain) || 200, timeoutMs: 5000 }
      : undefined;
    const interactive = o.format === 'terminal' && process.stderr.isTTY;
    let last = 0;
    const summary = await scan({
      root,
      ignore: [...(cfg.ignore ?? []), ...(o.ignore ?? [])],
      include: cfg.include,
      includeTests: o.includeTests || cfg.includeTests,
      rules,
      minSeverity: o.minSeverity ?? cfg.minSeverity,
      diff: o.diff,
      files: o.files,
      baseline,
      threads: o.threads ? Number(o.threads) : undefined,
      live,
      onLiveStart: live && process.stderr.isTTY ? () => process.stderr.write(pc.dim('\rconnecting to the database for live evidence…') + '\r') : undefined,
      onProgress: interactive
        ? (d, t) => {
            const now = Date.now();
            if (now - last > 80 || d === t) {
              last = now;
              process.stderr.write(`\r${pc.dim(`scanning ${d}/${t}`)}${d === t ? '\r\x1b[K' : ''}`);
            }
          }
        : undefined,
    });

    if (live && process.stderr.isTTY) process.stderr.write('\x1b[K');
    if (summary.live?.error) {
      console.error(pc.yellow(`querydig: live mode skipped: ${summary.live.error}`));
      if (o.liveRequired) process.exit(2);
    }

    if (o.fix) {
      const res = applyFixes(root, summary.findings, { dryRun: o.dryRun });
      const verb = o.dryRun ? 'would change' : 'changed';
      if (!res.changes.length) {
        console.error(pc.dim('querydig --fix: nothing to fix automatically. Only safe, mechanical edits are applied (.lean() on read-only Mongoose queries, limit 1 on counts compared with 0, Django .exists()); everything else needs review.'));
      } else {
        console.error(pc.bold(`querydig --fix: ${verb} ${res.changes.length} line(s) in ${res.files.length} file(s)${o.dryRun ? ' (dry run, no files written)' : ''}`));
        for (const c of res.changes) {
          console.error(`  ${pc.underline(`${c.file}:${c.line}`)}  ${pc.dim(c.ruleId)} ${c.description}`);
          // a replacement can span several lines: prefix every line of the before/after text
          for (const l of c.before.split('\n')) console.error(pc.red(`  - ${l}`));
          for (const l of c.after.split('\n')) console.error(pc.green(`  + ${l}`));
        }
        if (!o.dryRun) {
          const fixed = new Set(res.applied);
          summary.findings = summary.findings.filter((f) => !fixed.has(f));
          console.error(pc.dim('  Review with git diff and run your tests. N+1 rewrites, limits and projections are never changed automatically.\n'));
        }
      }
    }

    if (o.emitIndexes !== undefined) {
      const plans = planIndexes(summary.findings);
      if (!live) console.error(pc.yellow('querydig: --emit-indexes needs --uri (index suggestions come from live query plans).'));
      else if (!plans.length) console.error(pc.green('querydig: no missing indexes found.'));
      else {
        const ext = plans[0].index.adapter === 'mongodb' ? 'js' : 'sql';
        const file = resolve(typeof o.emitIndexes === 'string' ? o.emitIndexes : `querydig-indexes.${ext}`);
        writeFileSync(file, renderIndexScript(plans, VERSION));
        console.error(pc.green(`querydig: wrote ${plans.length} suggested index(es) to ${file}`));
        for (const p of plans) console.error(`  ${p.index.statement} ${pc.dim(`(${p.reasons.length} finding${p.reasons.length === 1 ? '' : 's'})`)}`);
      }
    }

    if (updating) {
      const file = resolve(typeof o.updateBaseline === 'string' ? o.updateBaseline : baselinePath ?? '.querydig-baseline.json');
      const n = writeBaseline(file, summary.findings);
      console.log(pc.green(`querydig: wrote ${n} finding(s) to ${file}`));
      return;
    }

    let text: string;
    switch (o.format) {
      case 'json': text = renderJson(summary); break;
      case 'sarif': text = renderSarif(summary); break;
      case 'md': text = renderMarkdown(summary); break;
      case 'html': text = renderHtml(summary); break;
      default: text = renderTerminal(summary, { limit: Number(o.limit) || Infinity, verbose: o.verbose, partial: !!(o.diff || o.files) });
    }
    const outFile = o.output ?? (o.format === 'html' ? 'querydig-report.html' : undefined);
    if (outFile) {
      writeFileSync(resolve(outFile), text);
      if (o.format === 'html' || o.format === 'terminal') {
        console.log(renderTerminal(summary, { limit: 0 === Number(o.limit) ? Infinity : 5, partial: !!(o.diff || o.files) }).trimEnd());
      }
      console.error(pc.green(`report written to ${resolve(outFile)}`));
    } else {
      process.stdout.write(text.endsWith('\n') ? text : text + '\n');
    }

    const failOn: Severity | 'none' | undefined = o.failOn ?? cfg.failOn;
    if (failOn && failOn !== 'none') {
      const failing = summary.findings.filter((f) => !f.advisory && SEVERITY_RANK[f.severity] >= SEVERITY_RANK[failOn]);
      if (failing.length) {
        console.error(pc.red(`querydig: ${failing.length} finding(s) at or above "${failOn}" — failing.`));
        process.exitCode = 1;
      }
    }
  });

program
  .command('badge')
  .description('Print a README badge with your query health grade (or write it with --write)')
  .argument('[path]', 'project root', '.')
  .option('--write [file]', 'insert or update the badge in a README (default README.md)')
  .option('--include-tests', 'also scan tests, fixtures, migrations, seeds and scripts', false)
  .option('-c, --config <file>', 'path to a config file')
  .action(async (path: string, o) => {
    const root = resolve(path);
    if (!existsSync(root)) {
      console.error(pc.red(`querydig: path not found: ${root}`));
      process.exit(2);
    }
    const cfg = loadConfig(root, o.config);
    const summary = await scan({
      root, ignore: cfg.ignore ?? [], include: cfg.include, includeTests: o.includeTests || cfg.includeTests,
      rules: cfg.rules, minSeverity: cfg.minSeverity,
    });
    if (!summary.filesScanned) {
      console.error(pc.red(`querydig: no supported source files found in ${root}, so there is no grade to show.`));
      process.exit(2);
    }
    const md = badgeMarkdown(summary);
    if (o.write === undefined) {
      console.log(md);
      console.error(pc.dim(`query health ${summary.grade} (${summary.score}/100) for ${summary.filesScanned} files. Paste the line above into your README, or run with --write.`));
      return;
    }
    const file = resolve(root, typeof o.write === 'string' ? o.write : 'README.md');
    const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
    writeFileSync(file, upsertBadge(before, md));
    console.log(pc.green(`querydig: badge (query health ${summary.grade} ${summary.score}) written to ${file}`));
  });

program
  .command('rules')
  .description('List all rules')
  .action(() => {
    for (const r of RULES) console.log(`${pc.bold(r.id)}  ${r.severity.padEnd(8)} ${pc.dim(r.db.padEnd(7))} ${r.title}`);
  });

program
  .command('explain')
  .description('Explain a rule and how to fix it')
  .argument('<rule>', 'rule id or name, e.g. QD001 or n-plus-one')
  .action((id: string) => {
    const r = findRule(id);
    if (!r) {
      console.error(pc.red(`Unknown rule ${id}. Run \`querydig rules\`.`));
      process.exit(2);
    }
    console.log(`\n${pc.bold(`${r.id} · ${r.title}`)}  ${pc.dim(`(${r.name}, default ${r.severity}, ${r.db})`)}\n`);
    console.log(`${pc.bold('Why it is slow')}\n  ${r.why}\n`);
    console.log(`${pc.bold('How to fix')}\n  ${r.fix}\n`);
    if (r.example) {
      console.log(pc.red('Before'));
      console.log(r.example.bad.replace(/^/gm, '  '));
      console.log(pc.green('\nAfter'));
      console.log(r.example.good.replace(/^/gm, '  ') + '\n');
    }
    console.log(pc.dim(`More: https://milankatira.github.io/querydig/rules/${r.id.toLowerCase()}/\n`));
  });

program
  .command('init')
  .description('Create a querydig.config.json')
  .action(() => {
    const file = resolve(CONFIG_FILES[0]);
    if (existsSync(file)) {
      console.error(pc.yellow(`${file} already exists`));
      return;
    }
    writeFileSync(file, JSON.stringify({ ignore: [], includeTests: false, failOn: 'high', rules: { MQ010: 'off', MQ011: 'off' } }, null, 2) + '\n');
    console.log(pc.green(`created ${file}`));
  });

program
  .command('mcp')
  .description('Start an MCP server (stdio) so AI assistants can find, fix and verify slow queries')
  .action(async () => {
    const { startMcpServer } = await import('./mcp.js');
    await startMcpServer();
  });

function splitList(v?: string): string[] {
  return v ? v.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : [];
}

program.parseAsync().catch((e) => {
  console.error(pc.red(`querydig: ${(e as Error).message}`));
  process.exit(2);
});
