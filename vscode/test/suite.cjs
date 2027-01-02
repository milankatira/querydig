// Integration test: runs inside the VS Code extension host.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function diagnosticsFor(uri, want = 1, ms = 20000) {
  for (let t = 0; t < ms; t += 200) {
    const d = vscode.languages.getDiagnostics(uri).filter((x) => x.source === 'querydig');
    if (d.length >= want) return d;
    await sleep(200);
  }
  return vscode.languages.getDiagnostics(uri).filter((x) => x.source === 'querydig');
}

/** VS Code sometimes cancels a request while its window is still starting. Ask again; any other error fails the test. */
async function request(step, fn) {
  console.log(`  … ${step}`);
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!/^Canceled/.test(String(e?.name ?? e)) || i === 5) throw new Error(`${step}: ${e?.stack ?? e}`);
      console.log(`  … ${step}: canceled by VS Code, trying again (${i})`);
      await sleep(1000);
    }
  }
}

exports.run = async function () {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const results = [];
  for (const [file, expect] of [
    ['js/orders.service.ts', ['QD002', 'MQ001']],
    ['js/builders.ts', ['QD002', 'SQ003', 'QD003', 'SQ001']],
    ['py/views.py', ['QD002', 'MQ001']],
    ['ruby/orders_controller.rb', ['QD002', 'SQ010']],
    ['php/OrderController.php', ['QD002', 'SQ010']],
    ['go/repo.go', ['QD002', 'QD003']],
    ['java/OrderService.java', ['QD002', 'SQ001']],
  ]) {
    const uri = vscode.Uri.file(path.join(root, file));
    await request(`open ${file}`, async () => vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri)));
    const d = await diagnosticsFor(uri, expect.length);
    const ids = d.map((x) => x.code.value);
    for (const id of expect) assert.ok(ids.includes(id), `${file}: expected ${id}, got ${ids.join(',')}`);
    results.push(`${file}: ${d.length} diagnostics (${[...new Set(ids)].join(',')})`);
  }

  // a query that runs once per row, with no loop in the file
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-row-'));
  const serializer = vscode.Uri.file(path.join(dir, 'serializers.py'));
  fs.writeFileSync(serializer.fsPath, 'from rest_framework import serializers\n\nclass RoleSerializer(serializers.ModelSerializer):\n    def get_members(self, role):\n        return list(RoleMembership.objects.filter(role=role))\n');
  await request('open serializers.py', async () => vscode.window.showTextDocument(await vscode.workspace.openTextDocument(serializer)));
  const row = (await diagnosticsFor(serializer)).map((x) => x.code.value);
  assert.ok(row.includes('QD007'), `serializers.py: expected QD007, got ${row.join(',')}`);
  results.push('serializers.py: QD007 reported');

  // severity mapping: critical → Error
  const ts = vscode.Uri.file(path.join(root, 'js/orders.service.ts'));
  const crit = (await diagnosticsFor(ts)).find((x) => x.code.value === 'QD002');
  assert.strictEqual(crit.severity, vscode.DiagnosticSeverity.Error);

  // quick fixes: ignore comment + explain on an N+1, autofix on a Mongoose read without .lean()
  const actions = await request('quick fixes for QD002', () => vscode.commands.executeCommand('vscode.executeCodeActionProvider', ts, crit.range));
  const titles = actions.map((a) => a.title);
  assert.ok(titles.some((t) => /Ignore QD002/.test(t)), titles.join(' | '));
  assert.ok(titles.some((t) => /Explain QD002/.test(t)), titles.join(' | '));
  const lean = (await diagnosticsFor(ts)).find((x) => x.code.value === 'MQ011');
  const leanActions = await request('quick fixes for MQ011', () => vscode.commands.executeCommand('vscode.executeCodeActionProvider', ts, lean.range));
  assert.ok(leanActions.some((a) => a.edit && /lean/i.test(a.title)), leanActions.map((a) => a.title).join(' | '));
  results.push(`quick fixes: ${titles.filter((t) => /querydig/.test(t)).join(' | ')} ; autofix: ${leanActions.find((a) => a.edit && /lean/i.test(a.title)).title}`);

  // applying the ignore comment removes that diagnostic
  const ignore = actions.find((a) => /Ignore QD002/.test(a.title));
  await vscode.workspace.applyEdit(ignore.edit);
  await sleep(1200);
  const after = vscode.languages.getDiagnostics(ts).filter((x) => x.source === 'querydig' && x.code.value === 'QD002' && x.range.start.line === crit.range.start.line + 1);
  assert.strictEqual(after.length, 0, 'QD002 should be suppressed after the ignore comment');
  results.push('ignore comment suppresses the finding');
  await request('revert the file', () => vscode.commands.executeCommand('workbench.action.files.revert'));

  // minSeverity setting hides low findings
  await vscode.workspace.getConfiguration('querydig').update('minSeverity', 'high', vscode.ConfigurationTarget.Workspace);
  await sleep(1500);
  const high = vscode.languages.getDiagnostics(ts).filter((x) => x.source === 'querydig');
  assert.ok(high.every((x) => x.severity <= vscode.DiagnosticSeverity.Warning), 'only high/critical after minSeverity=high');
  results.push(`minSeverity=high: ${high.length} diagnostics left`);
  await vscode.workspace.getConfiguration('querydig').update('minSeverity', undefined, vscode.ConfigurationTarget.Workspace);

  // workspace scan: fills diagnostics for files that were never opened and returns the grade
  const sql = vscode.Uri.file(path.join(root, 'js/sql.ts'));
  assert.strictEqual(vscode.languages.getDiagnostics(sql).length, 0);
  const summary = await request('workspace scan', () => vscode.commands.executeCommand('querydig.scanWorkspace'));
  const sqlDiag = vscode.languages.getDiagnostics(sql).filter((x) => x.source === 'querydig');
  assert.ok(sqlDiag.length > 0, 'scan should report js/sql.ts');
  results.push(`workspace scan: grade ${summary.grade} (${summary.score}), ${summary.findings} findings in ${summary.files} files; js/sql.ts got ${sqlDiag.length} diagnostics`);

  console.log('\n' + results.map((r) => '  ✓ ' + r).join('\n') + '\n');
};
