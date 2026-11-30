---
name: audit-queries
description: Find and fix N+1, unbounded and slow database queries with querydig, then verify every fix. Use when the user asks to audit, review or speed up database queries, ORM code (Prisma, Drizzle, TypeORM, Mongoose, Django, SQLAlchemy, Rails, Laravel, GORM, Spring Data) or slow endpoints.
---

# Audit database queries with querydig

Use the querydig MCP tools from this plugin. querydig does the detection and verification; you do the rewrite.

1. Call `scan_queries` on the project (or the path the user named) with `minSeverity: "high"`.
   If the result mentions a live database, use its evidence (row counts, query plans) to decide what to fix first.
2. Call `apply_safe_fixes` as a dry run and show the mechanical fixes. Apply them only if the user agrees.
3. For each remaining finding, worst first:
   - call `get_finding_context` for the code around it and the rule's before/after example;
   - write a rewrite that keeps behavior identical (same results, ordering and error handling). Typical fixes:
     batch N+1 lookups with `IN (...)` / `$in` / `inArray` / `.in()` and a Map, load relations with
     `include` / `with` / `select_related` / `includes` / `with()` / `Preload`, use bulk writes, add limits,
     and use keyset pagination instead of OFFSET / `skip()`;
   - call `analyze_snippet` on the rewritten code before saving it;
   - after saving, call `scan_queries` with `files` set to the edited file to confirm the finding is gone.
4. If a fix needs an index, name it (or call `suggest_indexes` when a database is configured). Never run DDL.
5. Finish with a table: finding, file:line, what changed, expected impact, and anything left for the user to decide.

If the user only wants a report, stop after step 1 and summarize the findings by severity.
