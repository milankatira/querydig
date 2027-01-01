# Changelog

## 0.1.2

- New rule QD007: a query in a method that runs once per row, such as Django REST Framework serializer methods and GraphQL field resolvers. It's advisory, so it doesn't change the grade.
- Finds more N+1 queries: `row.tags.count()` / `.filter()` on a Django relation in a loop, and loops that load one parent at a time.
- Fewer false alarms: React Query's cache, `Prisma.raw()` fragments, Kysely nodes, Stripe and tRPC client calls, interface text that looks like SQL, and queries that end the loop are no longer reported.
- Workspace scans skip upgrade, seed and backfill scripts.

## 0.1.1

- Fix: the extension failed to activate after installing from the Marketplace ("Cannot find module 'web-tree-sitter'"), so no findings were shown. Everything the extension needs is now bundled.

## 0.1.0

- First release: inline diagnostics for N+1, unbounded and index-hostile queries in JS/TS, Python, Go, Java, Ruby and PHP; quick fixes (safe rewrites, ignore comment, explain rule); workspace scan with a query health grade in the status bar.
