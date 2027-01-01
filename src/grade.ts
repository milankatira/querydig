import type { Finding, Severity } from './types.js';

/** Query health score (0-100) and grade (A-F), weighted by severity and normalised for repo size. Advisory findings don't count. */
export function gradeFor(findings: Pick<Finding, 'severity' | 'advisory'>[], files: number): { grade: string; score: number } {
  const weights: Record<Severity, number> = { critical: 10, high: 5, medium: 2, low: 0.5, info: 0 };
  const penalty = findings.reduce((s, f) => s + (f.advisory ? 0 : weights[f.severity]), 0);
  const density = penalty / Math.max(1, Math.sqrt(Math.max(files, 1)));
  const score = Math.max(0, Math.round(100 - density * 4));
  const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 65 ? 'C' : score >= 50 ? 'D' : 'F';
  return { grade, score };
}
