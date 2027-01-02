import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import fg from 'fast-glob';
import ignore from 'ignore';
import { DEFAULT_IGNORE, TEST_IGNORE, type QuerydigConfig } from './config.js';
import { linkCallGraph } from './callgraph.js';
import { unsupportedGuess } from './relations.js';
import { GRAPH_LANGS, analyzeFile } from './fileAnalyzer.js';
import { gradeFor } from './grade.js';
import { SUPPORTED_EXTENSIONS, langForFile } from './languages.js';
import { createResolver } from './resolve.js';
import { SEVERITIES, SEVERITY_RANK, type FileResult, type Finding, type ScanSummary, type Severity } from './types.js';
import { VERSION } from './version.js';
import type { LiveOptions } from './live/types.js';
import type { LiveSummary, QueryShape } from './types.js';

export interface ScanOptions extends QuerydigConfig {
  root: string;
  files?: string[];
  diff?: string;
  baseline?: Set<string> | Map<string, number>;
  threads?: number;
  onProgress?: (done: number, total: number) => void;
  /** connect to a live database for evidence (--uri) */
  live?: LiveOptions;
  onLiveStart?: () => void;
}

export async function listFiles(opts: ScanOptions): Promise<string[]> {
  const root = resolve(opts.root);
  const patterns = opts.include?.length ? opts.include : [`**/*{${SUPPORTED_EXTENSIONS.join(',')}}`];
  const ignorePatterns = [...DEFAULT_IGNORE, ...(opts.includeTests ? [] : TEST_IGNORE), ...(opts.ignore ?? [])];
  let files = await fg(patterns, { cwd: root, ignore: ignorePatterns, dot: false, onlyFiles: true, followSymbolicLinks: false });
  const gi = join(root, '.gitignore');
  if (existsSync(gi)) {
    const ig = ignore().add(readFileSync(gi, 'utf8'));
    files = files.filter((f) => !ig.ignores(f));
  }
  if (opts.diff) {
    const changed = new Set(gitChanged(root, opts.diff));
    files = files.filter((f) => changed.has(f));
  }
  if (opts.files?.length) {
    const only = new Set(opts.files.map((f) => relative(root, resolve(f)).split(sep).join('/')));
    files = files.filter((f) => only.has(f));
  }
  return files.sort();
}

function gitChanged(root: string, ref: string): string[] {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' }).trim();
  const out = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', `${ref}...HEAD`], { cwd: root, encoding: 'utf8' });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--full-name'], { cwd: root, encoding: 'utf8' });
  const staged = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return [...out.split('\n'), ...untracked.split('\n'), ...staged.split('\n')]
    .filter(Boolean)
    .map((f) => relative(realpathSync.native(root), join(top, f)).split(sep).join('/')); // git prints the real path of a symlinked root
}

/**
 * Lines changed since `ref` per file ('all' for untracked files), including uncommitted edits.
 * Line numbers match the working tree, which is what gets scanned.
 */
function changedLines(root: string, ref: string): Map<string, 'all' | [number, number][]> {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const top = git('rev-parse', '--show-toplevel').trim();
  const real = realpathSync.native(root);
  const rel = (f: string) => relative(real, join(top, f)).split(sep).join('/');
  const out = new Map<string, 'all' | [number, number][]>();
  let current: [number, number][] = [];
  const base = git('merge-base', ref, 'HEAD').trim();
  for (const l of git('-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-U0', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=ACMR', base).split('\n')) {
    if (l.startsWith('+++ b/')) out.set(rel(l.slice(6).replace(/\t$/, '')), (current = []));
    const h = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h && h[2] !== '0') current.push([Number(h[1]), Number(h[1]) + Number(h[2] ?? 1) - 1]);
  }
  for (const f of git('ls-files', '--others', '--exclude-standard', '--full-name').split('\n')) if (f) out.set(rel(f), 'all');
  return out;
}

/**
 * QD006: queries reached from a loop through function calls. With --diff, a path is reported when its
 * loop is in a scanned file, or when the change touched a later step (a query added to a helper that
 * an unchanged file already calls in a loop).
 */
function callPathFindings(root: string, opts: ScanOptions, allFiles: string[], targets: Set<string>, results: FileResult[]): Finding[] {
  const graphs = results.flatMap((r) => (r?.graph ? [r.graph] : []));
  // QD004 is also found per file, when the code shows the relation without its model
  const known = new Set(results.flatMap((r) => r?.findings ?? []).filter((f) => f.ruleId === 'QD004').map((f) => `${f.file}|${f.message.split('`')[1]}`));
  const found = linkCallGraph(graphs, createResolver(root, allFiles)).filter((f) => f.ruleId !== 'QD004' || !known.has(`${f.file}|${f.message.split('`')[1]}`));
  let changed: ReturnType<typeof changedLines> | undefined;
  return found.filter((f) => {
    if (targets.has(f.file)) return true;
    if (!opts.diff || opts.files?.length) return false;
    changed ??= changedLines(root, opts.diff);
    return !!f.trace?.some((s) => {
      const c = changed!.get(s.file);
      return c === 'all' || !!c?.some(([a, b]) => s.line >= a && s.line <= b);
    });
  });
}

/** Indexing the whole project is only worth it when one of its findings could be shown. */
function wantsCallGraph(opts: ScanOptions): boolean {
  const min = SEVERITY_RANK[opts.minSeverity ?? 'info'];
  return (['QD004', 'QD006', 'QD008'] as const).some((id) => {
    const rule = opts.rules?.[id];
    return rule !== 'off' && SEVERITY_RANK[rule ?? (id === 'QD004' || opts.live ? 'high' : 'medium')] >= min;
  });
}

async function runPool(root: string, files: string[], threads: number, callGraph: boolean, onProgress?: (d: number, t: number) => void): Promise<FileResult[]> {
  const workerUrl = new URL('./worker.js', import.meta.url);
  const canUseWorkers = workerUrl.protocol === 'file:' && existsSync(fileURLToPath(workerUrl));
  const results: FileResult[] = new Array(files.length);
  let done = 0;

  if (!canUseWorkers || threads <= 1 || files.length < 64) {
    let next = 0;
    const lanes = Array.from({ length: Math.min(8, files.length) }, async () => {
      while (next < files.length) {
        const i = next++;
        results[i] = await analyzeFile(root, files[i], callGraph);
        onProgress?.(++done, files.length);
      }
    });
    await Promise.all(lanes);
    return results;
  }

  const n = Math.min(threads, Math.ceil(files.length / 32));
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, () => new Promise<void>((resolveLane, reject) => {
      const w = new Worker(workerUrl);
      const send = () => {
        if (next >= files.length) {
          void w.terminate();
          resolveLane();
          return;
        }
        const id = next++;
        w.postMessage({ id, root, file: files[id], callGraph });
      };
      w.on('message', (m: { id: number; result: FileResult }) => {
        results[m.id] = m.result;
        onProgress?.(++done, files.length);
        send();
      });
      w.on('error', reject);
      send();
    })),
  );
  return results;
}

export { gradeFor } from './grade.js';

export async function scan(opts: ScanOptions): Promise<ScanSummary> {
  const started = Date.now();
  const root = resolve(opts.root);
  const files = await listFiles({ ...opts, root });
  const threads = opts.threads ?? Math.max(1, availableParallelism() - 1);
  const callGraph = wantsCallGraph(opts);
  // calls cross files, so --diff and --files still need the rest of the project indexed
  const partial = !!(opts.diff || opts.files?.length);
  const allFiles = callGraph && partial ? await listFiles({ ...opts, root, diff: undefined, files: undefined }) : files;
  const targets = new Set(files);
  const indexed = partial ? [...files, ...allFiles.filter((f) => !targets.has(f) && GRAPH_LANGS.has(langForFile(f)!))] : files;
  const results = await runPool(root, indexed, threads, callGraph, opts.onProgress);

  let findings: Finding[] = [];
  const shapes: QueryShape[] = [];
  const errors: { file: string; error: string }[] = [];
  for (const r of results) {
    if (!r || !targets.has(r.file)) continue;
    if (r.error) errors.push({ file: r.file, error: r.error });
    findings.push(...r.findings);
    if (r.shapes) shapes.push(...r.shapes);
  }

  /** queries outside the scanned files that a QD006 path ends in: explained, but not reported on their own */
  const extraShapes = new Set<string>();
  if (callGraph) {
    const paths = callPathFindings(root, opts, allFiles, targets, results);
    const unsupported = unsupportedGuess(results.flatMap((r) => (r?.graph ? [r.graph] : [])));
    findings = findings.filter((f) => !unsupported(f));
    findings.push(...paths);
    const have = new Set(shapes.map((s) => s.id));
    const need = new Set(paths.map((f) => f.shapeId));
    for (const r of results) for (const s of r?.shapes ?? []) {
      if (!need.has(s.id) || have.has(s.id)) continue;
      shapes.push(s);
      extraShapes.add(s.id);
    }
  }

  let live: LiveSummary | undefined;
  if (opts.live) {
    opts.onLiveStart?.();
    const { runLive } = await import('./live/index.js');
    const res = await runLive(findings, shapes, opts.live);
    findings = res.findings.filter((f) => !(f.ruleId.startsWith('LV') && f.shapeId && extraShapes.has(f.shapeId)));
    live = res.summary;
  }

  // rule overrides
  if (opts.rules) {
    findings = findings.flatMap((f) => {
      const o = opts.rules![f.ruleId];
      if (o === 'off') return [];
      // choosing a severity for an advisory rule opts in to counting it
      return o ? [{ ...f, severity: o, advisory: undefined }] : [f];
    });
  }
  if (opts.minSeverity) findings = findings.filter((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[opts.minSeverity!]);

  // baseline: fingerprint -> allowed count
  let suppressedByBaseline = 0;
  if (opts.baseline) {
    const remaining = new Map<string, number>();
    if (opts.baseline instanceof Map) for (const [k, v] of opts.baseline) remaining.set(k, v);
    else for (const k of opts.baseline) remaining.set(k, (remaining.get(k) ?? 0) + 1);
    findings = findings.filter((f) => {
      const c = remaining.get(f.fingerprint) ?? 0;
      if (c > 0) {
        remaining.set(f.fingerprint, c - 1);
        suppressedByBaseline++;
        return false;
      }
      return true;
    });
  }

  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.file.localeCompare(b.file) || a.line - b.line);

  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  const byRule: Record<string, number> = {};
  for (const f of findings) {
    bySeverity[f.severity]++;
    byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1;
  }
  const { grade, score } = gradeFor(findings.filter((f) => !f.advisory), files.length);
  return {
    root, filesScanned: files.length, durationMs: Date.now() - started, findings, bySeverity, byRule, grade, score,
    suppressedByBaseline, errors, version: VERSION, ...(live ? { live } : {}),
  };
}
