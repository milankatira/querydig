import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import * as vscode from 'vscode';
import { analyzeWithParser } from '../../src/analyzer.js';
import { loadConfig, TEST_IGNORE, type QuerydigConfig } from '../../src/config.js';
import { filterFindings, ignoreComment, ruleMarkdown } from '../../src/editor.js';
import { QUICK_FILTER } from '../../src/fileAnalyzer.js';
import { gradeFor } from '../../src/grade.js';
import { langForFile } from '../../src/languages.js';
import { findRule } from '../../src/rules.js';
import { listFiles } from '../../src/scan.js';
import type { Finding, LangId, Severity } from '../../src/types.js';
import { createParsers } from './parser.js';

const RULES_URL = 'https://github.com/milankatira/querydig#rules';
const SEVERITY: Record<Severity, vscode.DiagnosticSeverity> = {
  critical: vscode.DiagnosticSeverity.Error,
  high: vscode.DiagnosticSeverity.Warning,
  medium: vscode.DiagnosticSeverity.Information,
  low: vscode.DiagnosticSeverity.Hint,
  info: vscode.DiagnosticSeverity.Hint,
};

interface QDiagnostic extends vscode.Diagnostic { finding?: Finding; lang?: LangId }

export function activate(context: vscode.ExtensionContext): void {
  const parserFor = createParsers(join(context.extensionPath, 'dist', 'wasm'));
  const diagnostics = vscode.languages.createDiagnosticCollection('querydig');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'querydig.scanWorkspace';
  status.text = '$(database) querydig';
  status.tooltip = 'Scan the workspace for N+1 and slow database queries';
  status.show();
  context.subscriptions.push(diagnostics, status);

  const settings = () => vscode.workspace.getConfiguration('querydig');
  const configs = new Map<string, QuerydigConfig>();
  const ignores = new Map<string, Ignore>();
  function projectFor(uri: vscode.Uri): { root: string; cfg: QuerydigConfig; ig: Ignore } | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const root = folder?.uri.fsPath;
    if (!root) return undefined;
    let cfg = configs.get(root);
    if (!cfg) {
      try { cfg = loadConfig(root); } catch { cfg = {}; }
      configs.set(root, cfg);
    }
    const includeTests = settings().get<boolean>('includeTests') || cfg.includeTests;
    const key = `${root}\0${includeTests}`;
    let ig = ignores.get(key);
    if (!ig) ignores.set(key, (ig = ignore().add([...(cfg.ignore ?? []), ...(includeTests ? [] : TEST_IGNORE)])));
    return { root, cfg, ig };
  }

  function editorOptions(cfg: QuerydigConfig) {
    const min = settings().get<Severity>('minSeverity') ?? 'low';
    return { minSeverity: min === 'low' ? cfg.minSeverity ?? 'low' : min };
  }

  async function analyzeText(text: string, file: string, uri: vscode.Uri): Promise<{ findings: Finding[]; lang: LangId } | undefined> {
    const lang = langForFile(file);
    if (!lang || !QUICK_FILTER.test(text) && !/\b(all|get|where|each|first)\b/.test(text)) return lang ? { findings: [], lang } : undefined;
    const project = projectFor(uri);
    const rel = project ? relative(project.root, file).split(sep).join('/') : file;
    if (project && !rel.startsWith('..') && project.ig.ignores(rel)) return { findings: [], lang };
    const parser = await parserFor(lang);
    const { findings } = analyzeWithParser(parser, text, { relPath: rel, lang });
    return { findings: filterFindings(findings, project?.cfg ?? {}, editorOptions(project?.cfg ?? {})), lang };
  }

  function toDiagnostics(doc: vscode.TextDocument, findings: Finding[], lang: LangId): QDiagnostic[] {
    return findings.map((f) => {
      const line = Math.min(Math.max(f.line - 1, 0), doc.lineCount - 1);
      const text = doc.lineAt(line);
      const start = Math.min(Math.max(f.column - 1, text.firstNonWhitespaceCharacterIndex), text.range.end.character);
      const d: QDiagnostic = new vscode.Diagnostic(
        new vscode.Range(line, start, line, Math.max(start + 1, text.range.end.character)),
        `${f.title}: ${f.message}${f.fix ? `\nFix: ${f.fix}` : ''}`,
        SEVERITY[f.severity],
      );
      d.source = 'querydig';
      d.code = { value: f.ruleId, target: vscode.Uri.parse(RULES_URL) };
      d.finding = f;
      d.lang = lang;
      return d;
    });
  }

  async function check(doc: vscode.TextDocument): Promise<void> {
    if (!settings().get<boolean>('enable') || doc.uri.scheme !== 'file') return;
    try {
      const res = await analyzeText(doc.getText(), doc.uri.fsPath, doc.uri);
      if (!res) return;
      diagnostics.set(doc.uri, toDiagnostics(doc, res.findings, res.lang));
    } catch (e) {
      console.error('querydig:', e);
    }
  }

  const timers = new Map<string, NodeJS.Timeout>();
  function schedule(doc: vscode.TextDocument, ms: number) {
    const key = doc.uri.toString();
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => { timers.delete(key); void check(doc); }, ms));
  }

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((d) => schedule(d, 50)),
    vscode.workspace.onDidSaveTextDocument((d) => schedule(d, 0)),
    vscode.workspace.onDidChangeTextDocument((e) => { if (settings().get('runOn') === 'type') schedule(e.document, 400); }),
    vscode.workspace.onDidCloseTextDocument((d) => diagnostics.delete(d.uri)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('querydig')) return;
      ignores.clear();
      if (!settings().get('enable')) diagnostics.clear();
      vscode.workspace.textDocuments.forEach((d) => schedule(d, 0));
    }),
    vscode.workspace.onDidSaveTextDocument((d) => {
      if (/(^|[\\/])(querydig\.config\.json|\.querydigrc(\.json)?)$/.test(d.fileName)) {
        configs.clear(); ignores.clear();
        vscode.workspace.textDocuments.forEach((x) => schedule(x, 0));
      }
    }),
  );
  vscode.workspace.textDocuments.forEach((d) => schedule(d, 0));

  // ---------- quick fixes ----------
  context.subscriptions.push(vscode.languages.registerCodeActionsProvider(
    ['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'python', 'go', 'java', 'ruby', 'php'],
    {
      provideCodeActions(doc, _range, ctx) {
        const actions: vscode.CodeAction[] = [];
        for (const d of ctx.diagnostics as QDiagnostic[]) {
          const f = d.finding;
          if (d.source !== 'querydig' || !f) continue;
          if (f.autofix) {
            const a = new vscode.CodeAction(`querydig: ${f.autofix.description}`, vscode.CodeActionKind.QuickFix);
            a.edit = new vscode.WorkspaceEdit();
            const start = doc.positionAt(f.autofix.offset);
            a.edit.replace(doc.uri, new vscode.Range(start, doc.positionAt(f.autofix.offset + (f.autofix.deleteLength ?? 0))), f.autofix.insert);
            a.diagnostics = [d];
            a.isPreferred = true;
            actions.push(a);
          }
          const line = doc.lineAt(d.range.start.line);
          const indent = line.text.slice(0, line.firstNonWhitespaceCharacterIndex);
          const ign = new vscode.CodeAction(`querydig: Ignore ${f.ruleId} on this line`, vscode.CodeActionKind.QuickFix);
          ign.edit = new vscode.WorkspaceEdit();
          ign.edit.insert(doc.uri, new vscode.Position(line.lineNumber, 0), ignoreComment(d.lang!, f.ruleId, indent));
          ign.diagnostics = [d];
          actions.push(ign);
          const explain = new vscode.CodeAction(`querydig: Explain ${f.ruleId}`, vscode.CodeActionKind.Empty);
          explain.command = { command: 'querydig.explainRule', title: 'Explain', arguments: [f.ruleId] };
          actions.push(explain);
        }
        return actions;
      },
    },
    { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
  ));

  // ---------- commands ----------
  context.subscriptions.push(vscode.commands.registerCommand('querydig.explainRule', async (id?: string) => {
    const ruleId = id ?? await vscode.window.showInputBox({ prompt: 'Rule id, e.g. QD001' });
    const rule = ruleId ? findRule(ruleId) : undefined;
    if (!rule) { if (ruleId) void vscode.window.showWarningMessage(`querydig: unknown rule ${ruleId}`); return; }
    const doc = await vscode.workspace.openTextDocument({ content: ruleMarkdown(rule), language: 'markdown' });
    await vscode.commands.executeCommand('markdown.showPreview', doc.uri);
  }));

  context.subscriptions.push(vscode.commands.registerCommand('querydig.scanWorkspace', async () => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { void vscode.window.showInformationMessage('querydig: open a folder to scan it.'); return; }
    const root = folder.uri.fsPath;
    const project = projectFor(folder.uri)!;
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'querydig: scanning', cancellable: true }, async (progress, token) => {
      const files = await listFiles({
        root, ignore: project.cfg.ignore ?? [], include: project.cfg.include,
        includeTests: settings().get<boolean>('includeTests') || project.cfg.includeTests,
      });
      const all: Finding[] = [];
      for (let i = 0; i < files.length && !token.isCancellationRequested; i++) {
        if (i % 25 === 0) progress.report({ message: `${i}/${files.length} files`, increment: 2500 / Math.max(files.length, 1) });
        const file = join(root, files[i]);
        const uri = vscode.Uri.file(file);
        let text: string;
        try { text = readFileSync(file, 'utf8'); } catch { continue; }
        if (text.length > 1_000_000) continue;
        const res = await analyzeText(text, file, uri);
        if (!res) continue;
        all.push(...res.findings);
        const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
        const doc = open ?? await vscode.workspace.openTextDocument(uri);
        diagnostics.set(uri, toDiagnostics(doc, res.findings, res.lang));
      }
      return { all, files: files.length };
    });
    const { all, files } = result;
    const { grade, score } = gradeFor(all, files);
    status.text = `$(database) Query health: ${grade} (${score})`;
    status.tooltip = `querydig: ${all.length} finding(s) in ${files} files. Click to rescan.`;
    const n = all.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
    void vscode.window.showInformationMessage(
      `querydig: query health ${grade} (${score}/100), ${all.length} finding(s), ${n} high or critical.`, 'Show Problems',
    ).then((pick) => { if (pick) void vscode.commands.executeCommand('workbench.actions.view.problems'); });
    return { grade, score, findings: all.length, files };
  }));
}

export function deactivate(): void {}
