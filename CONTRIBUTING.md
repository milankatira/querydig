# Contributing to querydig

Thanks for helping. The most useful contributions are small and concrete:

- **A false positive**: querydig flagged code that isn't slow. Open an issue with the snippet; these get fixed first.
- **A missed query**: an N+1 or slow query querydig didn't flag.
- **A new ORM or query method**: your library isn't recognised yet.
- **A new rule** for a pattern that slows databases down.

Issues labelled [`good first issue`](https://github.com/milankatira/querydig/labels/good%20first%20issue) are scoped to an hour or two.

## Setup

```bash
git clone https://github.com/milankatira/querydig && cd querydig
npm install
npm test          # vitest, about 2 seconds
npm run build     # dist/ (CLI, library, ESLint plugin, MCP server)
node dist/cli.js examples/sample-app
```

Requires Node.js 22.12+.

## Where things live

| Path | What |
|---|---|
| `src/rules.ts` | Rule metadata: id, title, severity, why, fix, before/after example. Also feeds the website's rule pages. |
| `src/analyzer.ts` | The detector: known query methods per library (the `op(...)` table near the top) and the loop / N+1 logic. |
| `src/lazy.ts` | Lazy-loaded relations in loops (QD004) and client-per-call (QD005). |
| `src/callgraph.ts`, `src/resolve.ts` | N+1 through function calls (QD006): per-file call graph, linking across files, and import resolution. |
| `src/languages.ts`, `src/langs/` | Per-language tree-sitter node types (loops, calls, lambdas). |
| `tests/*.test.ts` | One `it(...)` per behaviour, using `analyzeSource(code, { relPath, lang })`. |
| `scripts/orm-guides.mjs` | The "N+1 queries in <ORM>" web pages. |

## Add a query method or ORM in about 30 minutes

1. Write the smallest snippet that should be flagged, and one that shouldn't, as a test in `tests/analyzer.test.ts` (or the language's test file):

   ```ts
   it('flags Drizzle select() inside a loop', async () => {
     expect(await ids(`for (const p of posts) { await db.select().from(users).where(eq(users.id, p.authorId)); }`)).toContain('QD001');
   });
   ```

2. Run `npx vitest run -t "Drizzle"` and watch it fail.
3. Teach `src/analyzer.ts` the method (add it to the `op(...)` table with its kind and database), or adjust the matching logic.
4. Run `npm test` until everything passes. Also run `node dist/cli.js examples/sample-app` after `npm run build` to check no new noise appears.

## Add a rule

1. Add its metadata to `RULES` in `src/rules.ts`: a new id in the right family (`QD` any database, `MQ` MongoDB, `SQ` SQL), a plain-language `why`, a concrete `fix` and, ideally, an `example`.
2. Emit it from the analyzer with `this.add('<ID>', node, ...)`.
3. Add tests for a positive case and at least one look-alike that must **not** be flagged. Precision matters more than coverage: a noisy rule gets querydig removed from CI.

## Pull requests

- Keep PRs focused, one behaviour each, with a test.
- `npm test` and `npm run build` must pass. CI runs both.
- If you change rule metadata or ORM guides, `npm run build:pages` regenerates the site pages; it fails if a guide's example is no longer detected.

By contributing you agree that your work is released under the [MIT license](LICENSE).
