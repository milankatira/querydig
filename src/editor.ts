import type { QuerydigConfig } from './config.js';
import { SEVERITY_RANK, type Finding, type LangId, type Severity } from './types.js';

/** Editor integrations (VS Code extension): which findings to show, and how to suppress one. */

export interface EditorOptions {
  /** Hide findings below this severity (default: the config file's minSeverity, else "low"). */
  minSeverity?: Severity;
  /** Rule ids to hide. */
  disable?: string[];
}

/** Apply querydig.config.json rule overrides (off / severity) and the minimum severity. */
export function filterFindings(findings: Finding[], cfg: QuerydigConfig, opts: EditorOptions = {}): Finding[] {
  const min = opts.minSeverity ?? cfg.minSeverity ?? 'low';
  const disabled = new Set((opts.disable ?? []).map((r) => r.toUpperCase()));
  return findings.flatMap((f) => {
    const o = cfg.rules?.[f.ruleId];
    if (o === 'off' || disabled.has(f.ruleId)) return [];
    const severity = o ?? f.severity;
    return SEVERITY_RANK[severity] >= SEVERITY_RANK[min] ? [{ ...f, severity, ...(o ? { advisory: undefined } : {}) }] : []; // choosing a severity opts in to counting it
  });
}

/** Line comment that suppresses `ruleId` on the next line, indented like that line. */
export function ignoreComment(lang: LangId, ruleId: string, indent = ''): string {
  const prefix = lang === 'python' || lang === 'ruby' ? '#' : '//';
  return `${indent}${prefix} querydig-ignore ${ruleId}\n`;
}

/** Markdown explanation of a rule (why it is slow, how to fix it, before/after). */
export function ruleMarkdown(r: { id: string; title: string; severity: string; db: string; why: string; fix: string; example?: { bad: string; good: string } }): string {
  const out = [`# ${r.id}: ${r.title}`, '', `Default severity **${r.severity}**, database: ${r.db}.`, '', '## Why it is slow', '', r.why, '', '## How to fix it', '', r.fix];
  if (r.example) out.push('', '### Before', '', '```', r.example.bad, '```', '', '### After', '', '```', r.example.good, '```');
  out.push('', `Suppress one occurrence with a \`querydig-ignore ${r.id}\` comment on the line above, or turn the rule off in \`querydig.config.json\`.`);
  return out.join('\n');
}
