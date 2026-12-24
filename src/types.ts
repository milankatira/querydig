import type { FileGraph } from './callgraph.js';

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
export const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export type Db = 'mongodb' | 'sql' | 'unknown';
export type LangId = 'javascript' | 'typescript' | 'tsx' | 'python' | 'go' | 'java' | 'ruby' | 'php';
export type Confidence = 'high' | 'medium' | 'low';

export interface Finding {
  ruleId: string;
  title: string;
  severity: Severity;
  db: Db;
  lang: LangId | 'db';
  file: string;
  line: number;
  column: number;
  snippet: string;
  message: string;
  fix: string;
  confidence: Confidence;
  fingerprint: string;
  /** id of the static query shape this finding belongs to (for live correlation) */
  shapeId?: string;
  /** evidence gathered from a live database (--uri) */
  evidence?: Evidence;
  /** a safe, mechanical code edit that --fix can apply (UTF-16 offset into the file) */
  autofix?: Autofix;
  /** the call path from the loop to the query, for findings that span functions (QD006) */
  trace?: TraceStep[];
  /** shown, but not counted in the grade or --fail-on */
  advisory?: boolean;
  /** index that would fix this finding (from live mode) */
  suggestedIndex?: SuggestedIndex;
}

export interface TraceStep { file: string; line: number; label: string }

/**
 * A safe, mechanical edit: replace `deleteLength` characters (default 0, i.e. a pure insert)
 * at UTF-16 `offset` with `insert`.
 */
export interface Autofix { offset: number; insert: string; deleteLength?: number; description: string }

export interface SuggestedIndex {
  adapter: 'mongodb' | 'postgres';
  database: string;
  table: string;
  keys: SortKey[];
  statement: string;
}

export interface SortKey { key: string; dir: 1 | -1 }

/** A database call found in the code, described well enough to explain it against a live DB. */
export interface QueryShape {
  id: string;
  db: Db;
  orm?: string;
  collection?: string;
  method: string;
  kind: string;
  filterKeys: string[];
  sortKeys: SortKey[];
  hasLimit: boolean;
  inLoop: boolean;
  sql?: string;
  file: string;
  line: number;
}

export interface Evidence {
  source: 'explain' | 'profiler' | 'stats' | 'indexes';
  collection?: string;
  rows?: number;
  plan?: string;
  index?: string;
  ms?: number;
  docsExamined?: number;
  note: string;
  severityChange?: { from: Severity; to: Severity };
}

export interface FileResult {
  file: string;
  findings: Finding[];
  shapes?: QueryShape[];
  /** call graph of the file (JS/TS), joined across files by scan() */
  graph?: FileGraph;
  error?: string;
}

export interface LiveSummary {
  adapter: 'mongodb' | 'postgres';
  database: string;
  tables: number;
  explained: number;
  slowQueries: number;
  warnings: string[];
  error?: string;
}

export interface ScanSummary {
  root: string;
  filesScanned: number;
  durationMs: number;
  findings: Finding[];
  bySeverity: Record<Severity, number>;
  byRule: Record<string, number>;
  grade: string;
  score: number;
  suppressedByBaseline: number;
  errors: { file: string; error: string }[];
  version: string;
  live?: LiveSummary;
}
