# Database statement timeout policy

Every database entry point in LumenBazaar enforces an explicit PostgreSQL
`statement_timeout` so a single pathological query cannot exhaust API, worker,
or maintenance connection pools.

## Workload timeouts and configuration

Statement timeouts are configured in milliseconds via environment variables
(validated as positive integers in `1..2,147,483,647`; invalid values fail
closed at startup):

| Env var                                     | Workload                                                                         | Default                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------- |
| `DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS`     | Fallback for all workloads                                                       | `10000` (10s)                                  |
| `DATABASE_STATEMENT_TIMEOUT_API_MS`         | API request/service queries                                                      | falls back to default                          |
| `DATABASE_STATEMENT_TIMEOUT_WORKER_MS`      | Worker job queries                                                               | falls back to default                          |
| `DATABASE_STATEMENT_TIMEOUT_MAINTENANCE_MS` | Cleanup, retention, readiness probes, operational metrics, Prisma CLI/migrations | falls back to default (`30000` in CLI scripts) |

## Entry point coverage

- **API (`apps/api/src/main.ts`, `buildApiApp`)**
  - `createPaymentPersistence` (`packages/stellar-payments/src/paymentPersistence.ts`): `api`
  - `createCatalogPersistence` (`apps/api/src/services/catalogPersistence.ts`): `api`
  - `createRuntimeAuditLog` (`apps/api/src/services/audit.ts`): `api`
  - `createOperationalMetricsRefresher` (`apps/api/src/services/operationalMetrics.ts`): `maintenance`
  - `createRuntimeReadinessProbes` (`apps/api/src/services/readiness.ts`): `maintenance`
- **Worker (`apps/worker/src/main.ts`, `createWorkerApp`)**
  - Shared worker client `getPrismaClient(config)` (`packages/shared/src/db/client.ts`): `worker`
  - Shared maintenance client `getMaintenancePrismaClient(config)` (`outboxCleanup`, `resourcePurge`, `stalePaymentCleanup`): `maintenance`
- **Connectivity probe (`probeDatabaseConnection`)**: `maintenance`
- **CLI & migrations (`scripts/prisma.mjs`, `scripts/migrations.mjs`)**: `maintenance` (defaults to `30000` ms)

## Enforcement & rollback semantics

1. **Pool-level server-side deadline:** `createStatementTimeoutPrismaClient`
   attaches (or replaces) PostgreSQL's startup parameter
   `options=-c statement_timeout=<ms>` on the datasource URL via
   `withStatementTimeoutOption`. Every pooled physical connection enforces the
   workload timeout from its first statement—covering model queries, raw SQL,
   and transactions—with no cross-connection pool races.
2. **Transaction-scoped overrides:** `runTransactionWithStatementTimeout`
   issues `SET LOCAL statement_timeout = <ms>` inside an interactive Prisma
   transaction and ensures Prisma's interactive timeout is at least
   `max(timeoutMs + 1000, 5000)` unless overridden. On timeout, PostgreSQL
   aborts the statement, Prisma rolls back the transaction, `SET LOCAL` reverts
   automatically, and the connection is returned cleanly to the pool.
3. **Standalone overrides:** `runWithStatementTimeout` sets
   `SET statement_timeout = <ms>` and best-effort executes
   `RESET statement_timeout` in `finally` to restore the connection's startup
   option deadline rather than disabling timeouts.

## Classification and reason codes

`classifyStatementTimeoutError` inspects error codes, `sqlstate`/`sqlState`,
Prisma `meta` fields (e.g. `P2010` wrapping PostgreSQL SQLSTATEs), and bounded
cause chains (depth < 5, cycle-safe), ignoring non-timeout `LumenError` domain
errors. Timeout failures are wrapped in `DatabaseStatementTimeoutError`
(`INTERNAL_ERROR`) with a stable `details.reason`:

- `database_statement_timeout` — PostgreSQL `57014` or statement timeout message
- `database_query_canceled` — PostgreSQL `57015` or user cancellation message
- `database_lock_timeout` — PostgreSQL `55P03` or lock timeout message

## Slow-query and timeout metrics

- Slow queries (duration > 80% of the statement timeout) are exported as
  `lumenbazaar_db_slow_query_seconds{operation,workload}`.
- Statement timeouts are exported as
  `lumenbazaar_db_statement_timeouts_total{operation,workload,reason}` (a
  cumulative gauge matching `lumenbazaar_db_transaction_retries_total`, so
  repeated scrapes never double-count).
- Operation labels are strictly validated against `/^[a-z][a-z0-9_.-]{0,63}$/`
  (otherwise replaced with `unknown`). Model queries use bounded
  `<model>.<operation>` names; raw queries use `<workload>.raw_query` or
  `<workload>.raw_execute`. Raw SQL text, query parameters, and customer data
  never appear in labels or error details.
