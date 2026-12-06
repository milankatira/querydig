# querydig: catch N+1 and slow queries as you type

**That query inside a loop is instant on your laptop and crawls in production.** querydig underlines it the moment you write it, explains why it's slow, and shows the fix. No database, no account, nothing leaves your machine.

<p align="center">
  <img src="https://raw.githubusercontent.com/milankatira/querydig/main/vscode/media/hover.png" alt="A Prisma query inside a loop underlined in red. The hover says: Nested query over another query's results (N² risk), with the fix and quick actions. The status bar shows Query health: F (40)." width="660">
</p>

## Why install it

- **Find N+1s before code review does.** Queries in loops, queries over another query's results (N²), writes in loops, unbounded reads, leading-wildcard `LIKE`, `OFFSET` pagination and 25+ more patterns.
- **Get the fix, not just a warning.** Every finding says why it's slow and how to rewrite it. Safe ones are a one-click quick fix.
- **Know where you stand.** Scan the workspace and get a query health grade from A to F in the status bar.
- **Zero setup.** Install and open a file. It reads your existing `querydig.config.json` if you have one.

## Supported stacks

| Language | Libraries |
|---|---|
| JavaScript / TypeScript | Prisma, Drizzle, Kysely, Supabase, TypeORM, Sequelize, Mongoose, MongoDB driver, pg, mysql2, knex |
| Python | Django ORM, SQLAlchemy, PyMongo, Motor, DB-API |
| Go | GORM, xorm, database/sql, sqlx, pgx, mongo-go-driver |
| Java | Spring Data JPA / MongoDB, Hibernate, JDBC, jOOQ |
| Ruby | ActiveRecord, Sequel, Mongoid |
| PHP | Laravel Eloquent, Doctrine, PDO, mysqli |

## Features

- **Inline diagnostics** while you type or on save. Critical findings are errors, high ones warnings.
- **Quick fixes**: safe automatic rewrites (`.lean()`, `exists()`, `find_each`, `lazy()`…), "Ignore this rule on this line", and "Explain rule" with a before/after example.
- **Workspace scan** (`querydig: Scan Workspace`, or click the status bar): every file, plus your **query health grade** from A to F.
- **Respects your project**: `querydig.config.json` rule overrides and ignores, `// querydig-ignore QD001` comments, and skips tests, fixtures and migrations by default.
- **Local and private**: the analyzer runs inside the editor. No account, no network, no database needed.

## Settings

| Setting | Default | |
|---|---|---|
| `querydig.enable` | `true` | Check open files |
| `querydig.minSeverity` | `low` | Hide findings below this severity |
| `querydig.includeTests` | `false` | Also check tests, fixtures, migrations and seeds |
| `querydig.runOn` | `type` | `type` or `save` |

## More than the editor

The same analyzer runs as a CLI (`npx querydig`), a GitHub Action with PR comments, an ESLint plugin, an MCP server for AI assistants, and can confirm findings against a read-only database replica. See [querydig on GitHub](https://github.com/milankatira/querydig) or [try it in your browser](https://milankatira.github.io/querydig/playground/).

Free and MIT licensed. If it saves you a slow page, a ⭐ [rating on the Marketplace](https://marketplace.visualstudio.com/items?itemName=milanKatira.querydig&ssr=false#review-details) or [on GitHub](https://github.com/milankatira/querydig) really helps.
