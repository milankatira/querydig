import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { ModuleResolver } from './callgraph.js';

const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/** tsconfig.json allows comments and trailing commas. Strings are kept as they are ("@/*" is not a comment). */
export function parseJsonc(text: string): any {
  const noComments = text.replace(/^\uFEFF/, '').replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s) => s ?? '');
  return JSON.parse(noComments.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, s) => s ?? ''));
}

const readJson = (path: string): any => {
  try { return parseJsonc(readFileSync(path, 'utf8')); } catch { return undefined; }
};
const dirOf = (f: string) => { const d = posix.dirname(f); return d === '.' ? '' : d; };
const under = (dir: string, p: string) => posix.normalize(posix.join(dir || '.', p));

interface PathMap { base: string; paths: Record<string, string[]> }
interface Pkg { dir: string; json: any }

/**
 * Resolve imports between the project's own files: relative paths, tsconfig/jsconfig `paths` and
 * `baseUrl`, and monorepo workspace packages. All paths are POSIX and relative to `root`.
 */
export function createResolver(root: string, files: string[]): ModuleResolver {
  const known = new Set(files);
  const memo = new Map<string, string | undefined>();
  const configs = new Map<string, PathMap | null>();
  let packages: Map<string, Pkg> | undefined;

  const file = (p: string): string | undefined => {
    if (known.has(p)) return p;
    for (const e of EXTS) if (known.has(p + e)) return p + e;
    const js = /^(.*)\.([mc]?)js(x?)$/.exec(p); // './a.js' that is a.ts on disk
    if (js) for (const e of [`.${js[2]}ts${js[3]}`, '.tsx']) if (known.has(js[1] + e)) return js[1] + e;
    for (const e of EXTS) if (known.has(posix.join(p, `index${e}`))) return posix.join(p, `index${e}`);
    return undefined;
  };

  const workspace = (): Map<string, Pkg> => {
    if (packages) return packages;
    packages = new Map();
    const dirs = new Set<string>(['']);
    for (const f of files) for (let d = dirOf(f); d && !dirs.has(d); d = dirOf(d)) dirs.add(d);
    for (const dir of dirs) {
      const path = join(root, dir, 'package.json');
      const json = existsSync(path) ? readJson(path) : undefined;
      if (typeof json?.name === 'string' && !packages.has(json.name)) packages.set(json.name, { dir, json });
    }
    return packages;
  };

  const splitPackage = (spec: string): [string, string] => {
    const parts = spec.split('/');
    const n = spec.startsWith('@') ? 2 : 1;
    return [parts.slice(0, n).join('/'), parts.slice(n).join('/')];
  };

  const loadConfig = (path: string, depth = 0): PathMap | undefined => {
    if (depth > 5) return undefined;
    const json = readJson(join(root, path));
    if (!json) return undefined;
    const co = json.compilerOptions ?? {};
    if (co.paths || co.baseUrl) return { base: under(dirOf(path), co.baseUrl ?? '.'), paths: co.paths ?? {} };
    for (const ext of [json.extends ?? []].flat().reverse()) {
      if (typeof ext !== 'string') continue;
      let p: string;
      if (ext.startsWith('.')) p = under(dirOf(path), ext);
      else {
        const [name, sub] = splitPackage(ext);
        const pkg = workspace().get(name);
        if (!pkg) continue;
        p = under(pkg.dir, sub || 'tsconfig.json');
      }
      const found = loadConfig(p.endsWith('.json') ? p : `${p}.json`, depth + 1);
      if (found) return found;
    }
    return undefined;
  };

  /** Path aliases of the closest tsconfig/jsconfig that defines any. */
  const aliases = (dir: string): PathMap | null => {
    const hit = configs.get(dir);
    if (hit !== undefined) return hit;
    let found: PathMap | null = null;
    for (const n of ['tsconfig.json', 'jsconfig.json']) {
      const p = posix.join(dir, n);
      if (existsSync(join(root, p))) found = loadConfig(p) ?? null;
      if (found) break;
    }
    if (!found && dir) found = aliases(dirOf(dir));
    configs.set(dir, found);
    return found;
  };

  const fromAlias = (map: PathMap, spec: string): string | undefined => {
    const patterns = Object.entries(map.paths).sort((a, b) => b[0].indexOf('*') - a[0].indexOf('*'));
    for (const [pattern, targets] of patterns) {
      const star = pattern.indexOf('*');
      let rest = '';
      if (star < 0) {
        if (pattern !== spec) continue;
      } else {
        const [pre, post] = [pattern.slice(0, star), pattern.slice(star + 1)];
        if (!spec.startsWith(pre) || !spec.endsWith(post) || spec.length < pre.length + post.length) continue;
        rest = spec.slice(pre.length, spec.length - post.length);
      }
      for (const t of [targets].flat()) {
        const f = file(under(map.base, String(t).replace('*', () => rest)));
        if (f) return f;
      }
    }
    return file(under(map.base, spec));
  };

  const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);

  const fromWorkspace = (spec: string): string | undefined => {
    const [name, sub] = splitPackage(spec);
    const pkg = workspace().get(name);
    if (!pkg) return undefined;
    const candidates: string[] = [];
    const ex = pkg.json.exports;
    if (ex && typeof ex === 'object') {
      const key = sub ? `./${sub}` : '.';
      if (key in ex) candidates.push(...strings(ex[key]));
      for (const [k, v] of Object.entries(ex)) {
        const star = k.indexOf('*');
        if (star > 0 && key.startsWith(k.slice(0, star)) && key.endsWith(k.slice(star + 1))) {
          const rest = key.slice(star, key.length - (k.length - star - 1));
          candidates.push(...strings(v).map((s) => s.replace('*', () => rest)));
        }
      }
    } else if (typeof ex === 'string' && !sub) candidates.push(ex);
    if (sub) candidates.push(sub, `src/${sub}`);
    else candidates.push(...[pkg.json.source, pkg.json.types, pkg.json.main].filter((x) => typeof x === 'string'), 'index', 'src/index');
    for (const c of candidates) {
      const f = file(under(pkg.dir, c));
      if (f) return f;
    }
    return undefined;
  };

  let pyRoots: string[] | undefined;
  /** `app.users`, `.users`, `..models`: from the importing package, its parent folders, or a package root. */
  const python = (from: string, spec: string): string | undefined => {
    const dots = /^\.*/.exec(spec)![0].length;
    const path = spec.slice(dots).replace(/\./g, '/');
    const at = (dir: string) => {
      const p = path ? under(dir, path) : dir;
      return known.has(`${p}.py`) ? `${p}.py` : known.has(posix.join(p, '__init__.py')) ? posix.join(p, '__init__.py') : undefined;
    };
    let dir = dirOf(from);
    if (dots) {
      for (let i = 1; i < dots; i++) dir = dirOf(dir);
      return at(dir);
    }
    for (;; dir = dirOf(dir)) {
      const hit = at(dir);
      if (hit && hit !== from) return hit;
      if (!dir) break;
    }
    pyRoots ??= [...new Set(files.filter((f) => f.endsWith('/__init__.py')).map(dirOf).filter((d) => !known.has(posix.join(dirOf(d), '__init__.py'))).map(dirOf))];
    for (const r of pyRoots) {
      const hit = at(r);
      if (hit) return hit;
    }
    return undefined;
  };

  return (from, spec) => {
    const dir = dirOf(from);
    const key = `${dir}|${spec}`;
    if (memo.has(key)) return memo.get(key);
    let hit: string | undefined;
    if (from.endsWith('.py')) hit = python(from, spec);
    else if (spec.startsWith('.')) hit = file(under(dir, spec));
    else {
      const map = aliases(dir);
      hit = (map ? fromAlias(map, spec) : undefined) ?? fromWorkspace(spec);
    }
    memo.set(key, hit);
    return hit;
  };
}
