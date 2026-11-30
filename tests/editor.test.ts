import { describe, expect, it } from 'vitest';
import { filterFindings, ignoreComment, ruleMarkdown } from '../src/editor.js';
import { findRule } from '../src/rules.js';
import type { Finding } from '../src/types.js';

const f = (ruleId: string, severity: Finding['severity']) => ({ ruleId, severity } as Finding);

describe('editor helpers', () => {
  it('applies config overrides, disabled rules and the minimum severity', () => {
    const all = [f('QD001', 'high'), f('MQ010', 'low'), f('SQ002', 'low'), f('QD003', 'high')];
    const out = filterFindings(all, { rules: { MQ010: 'off', SQ002: 'critical' } }, { disable: ['qd003'] });
    expect(out.map((x) => `${x.ruleId}:${x.severity}`)).toEqual(['QD001:high', 'SQ002:critical']);
    expect(filterFindings(all, { minSeverity: 'high' }).map((x) => x.ruleId)).toEqual(['QD001', 'QD003']);
    expect(filterFindings(all, { minSeverity: 'high' }, { minSeverity: 'low' })).toHaveLength(4);
  });

  it('uses the language comment syntax for ignore comments', () => {
    expect(ignoreComment('python', 'QD001', '    ')).toBe('    # querydig-ignore QD001\n');
    expect(ignoreComment('ruby', 'SQ010')).toBe('# querydig-ignore SQ010\n');
    expect(ignoreComment('typescript', 'QD002', '  ')).toBe('  // querydig-ignore QD002\n');
    expect(ignoreComment('php', 'QD001')).toBe('// querydig-ignore QD001\n');
  });

  it('explains a rule in Markdown', () => {
    const md = ruleMarkdown(findRule('QD001')!);
    expect(md).toMatch(/^# QD001: /);
    expect(md).toContain('## Why it is slow');
    expect(md).toContain('### Before');
  });
});
