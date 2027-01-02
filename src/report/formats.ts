import { RULES, RULE_MAP } from '../rules.js';
import type { ScanSummary, Severity } from '../types.js';

export function renderJson(s: ScanSummary): string {
  return JSON.stringify(s, null, 2);
}

const SARIF_LEVEL: Record<Severity, string> = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };
const SECURITY_SEVERITY: Record<Severity, string> = { critical: '9.0', high: '7.0', medium: '5.0', low: '3.0', info: '1.0' };

export function renderSarif(s: ScanSummary): string {
  const used = new Set(s.findings.map((f) => f.ruleId));
  const rules = RULES.filter((r) => used.has(r.id));
  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'querydig',
          version: s.version,
          informationUri: 'https://milankatira.github.io/querydig/',
          rules: rules.map((r) => ({
            id: r.id,
            name: r.name,
            shortDescription: { text: r.title },
            fullDescription: { text: r.why },
            help: { text: r.fix, markdown: `**Why:** ${r.why}\n\n**Fix:** ${r.fix}` },
            defaultConfiguration: { level: SARIF_LEVEL[r.severity] },
            properties: { tags: ['performance', 'database', r.db], 'security-severity': SECURITY_SEVERITY[r.severity] },
          })),
        },
      },
      results: s.findings.filter((f) => f.line > 0 && !f.file.startsWith('db://')).map((f) => ({
        ruleId: f.ruleId,
        ruleIndex: rules.findIndex((r) => r.id === f.ruleId),
        level: SARIF_LEVEL[f.severity],
        message: { text: `${f.message} Fix: ${f.fix}` },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line, startColumn: f.column } } }],
        ...(f.trace ? {
          codeFlows: [{ threadFlows: [{ locations: f.trace.map((t) => ({
            location: { physicalLocation: { artifactLocation: { uri: t.file }, region: { startLine: t.line } }, message: { text: t.label } },
          })) }] }],
        } : {}),
        partialFingerprints: { querydig: f.fingerprint },
        properties: { severity: f.severity, db: f.db, confidence: f.confidence, ...(f.evidence ? { evidence: f.evidence } : {}) },
      })),
    }],
  };
  return JSON.stringify(sarif, null, 2);
}

/** Shown under every Markdown report (PR comments, job summaries), so reviewers can find the tool. */
export const MD_FOOTER = '<sub>Found by [querydig](https://milankatira.github.io/querydig/?utm_source=pr-comment) · free, open-source N+1 and slow query finder · try it: `npx querydig`</sub>';

const EMOJI: Record<Severity, string> = { critical: '🔴', high: '🟠', medium: '🟡', low: '🔵', info: '⚪' };

export function renderMarkdown(s: ScanSummary, limit = 50): string {
  const o: string[] = [];
  o.push(`## querydig — query performance report`);
  o.push('');
  o.push(`**Health: ${s.grade} (${s.score}/100)** · ${s.filesScanned} files · ${s.findings.length} issue(s)` + (s.suppressedByBaseline ? ` · ${s.suppressedByBaseline} hidden by baseline` : '') + (s.live && !s.live.error ? ` · live: ${s.live.adapter} \`${s.live.database}\`, ${s.live.explained} plans` : ''));
  o.push('');
  o.push('| Severity | Count |');
  o.push('|---|---|');
  for (const k of ['critical', 'high', 'medium', 'low'] as Severity[]) o.push(`| ${EMOJI[k]} ${k} | ${s.bySeverity[k]} |`);
  o.push('');
  if (!s.findings.length) {
    o.push(s.filesScanned ? '✅ No query performance issues found.' : 'No supported source files to scan, so nothing was checked.');
    o.push('');
    o.push(MD_FOOTER);
    return o.join('\n');
  }
  o.push('| | Rule | Location | Issue |');
  o.push('|---|---|---|---|');
  for (const f of s.findings.slice(0, limit)) {
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
    const ev = f.evidence ? `<br>🔎 ${f.evidence.note}${f.evidence.severityChange ? ` (${f.evidence.severityChange.from} → ${f.evidence.severityChange.to})` : ''}` : '';
    const path = f.trace ? `<br>${f.trace.map((t) => `\`${t.file}:${t.line}\``).join(' → ')}` : '';
    o.push(`| ${EMOJI[f.severity]} | \`${f.ruleId}\` ${RULE_MAP.get(f.ruleId)?.name ?? ''} | \`${loc}\` | ${(f.message + path + ev).replace(/\|/g, '\\|')} |`);
  }
  if (s.findings.some((f) => f.advisory)) o.push('\n_QD006, QD007 and QD008 findings are advisory: they do not affect the grade or `fail-on` unless you set a severity for the rule in `querydig.config.json`._');
  if (s.findings.length > limit) o.push(`\n…and ${s.findings.length - limit} more.`);
  o.push('');
  o.push('<details><summary>How to fix</summary>\n');
  for (const id of Object.keys(s.byRule)) {
    const r = RULE_MAP.get(id);
    if (r) o.push(`- **${r.id} ${r.title}** — ${r.fix}`);
  }
  o.push('\n</details>');
  o.push('');
  o.push(MD_FOOTER);
  return o.join('\n');
}
