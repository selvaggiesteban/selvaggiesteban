---
title: "D1 Quota Optimization — An Agnostic Guide"
description: "Practical guide to reduce row reads and row writes in Cloudflare D1, avoid common anti-patterns, and optimize massive syncs without running out of quota."
pubDate: 2026-11-03
heroImage: "/assets/blog/covers/d1-quota-optimization.svg"
---

# D1 Quota Optimization — An Agnostic Guide

Cloudflare D1 offers a powerful serverless SQL database, but its quota model — roughly **5 million row reads/day** and **100 thousand row writes/day** on the free plan, resetting at 00:00 UTC — forces you to design queries and writes with discipline. This agnostic guide (valid for any D1 project: Workers, Pages Functions, CLI scripts, CI/CD) collects proven patterns to stay within the limits without sacrificing functionality.

## 1. Initial assessment

Before touching code, measure the real situation:

- **`wrangler d1 insights`** — shows reads/writes per day and the *hot queries* that consume the most.
- **`wrangler d1 dump` / query log** or `EXPLAIN QUERY PLAN` on candidate SQL — reveals SCANs, missing indexes and inefficient plans.
- Remember: these are **two separate quotas** (row reads and row writes); both reset at midnight UTC.

## 2. Reducing ROWS READ

### Covering indexes for hot queries

Create an index that contains *all* the columns of the `SELECT` (WHERE + filters + projected columns) so SQLite resolves the query using only the index, without touching the table:

```sql
CREATE INDEX idx_orders_user_status_created
  ON orders(user_id, status, created_at, total, currency);
```

Run `ANALYZE` after creating them so the planner uses them. Verify with `EXPLAIN QUERY PLAN` that it shows `USING COVERING INDEX` and **not** `SCAN`.

### Cache at the edge whatever is read repeatedly

- Use the **Cache API / KV / middleware** with a short TTL (seconds/minutes) to serve "stale" data or a *fallback* on error, instead of querying D1 again.
- **Circuit breakers**: if D1 fails or is under pressure, cut off / cache instead of retrying queries in cascade (which multiplies consumption).

### Avoid "mirror" queries

Don't read a whole table and then write in a loop. **Read once** and keep it in memory (`Map`) for the duration of the same invocation.

### COUNT(*) on large tables

- Cache the count or serve it from a materialized field (e.g. a `counter` updated within the same write transaction).

### Workflows / CI

Avoid redundant API calls: every unnecessary *lookup* consumes its own quota.

## 3. Reducing ROWS WRITTEN

### Diff pattern (diff upsert)

Before writing, load the current state (only key columns → `Map`), compare in memory and **only emit an upsert if something changed**:

- Compare with numeric tolerance: `abs(a - b) > 0.01`.
- Include *all* the columns the `ON CONFLICT DO UPDATE` would write.
- Log `skipped` vs `written` to verify the diff works.

### Avoid blind upserts in hourly syncs

Rewriting the same row 24×/day burns 24 writes out of nowhere. Use a diff.

### `INSERT OR IGNORE` for seeds / seed-data

Only insert when missing; even so, a prior diff is better.

### Cleaning up junk data

Delete test/obsolete rows so they don't consume reads during `SCAN`s.

### Timestamps

Update `updated_at` columns **only when the content changes** (or accept the cost if it is strictly necessary for observability).

## 4. Limits per invocation (free: 50 external subrequests + 1,000 to Cloudflare services)

- Every `.prepare().run()` / `.first()` = **1 D1 subrequest**. **Never** loop with one statement per row.
- Use `db.batch([...])`: **1 HTTP call per batch** (max. 100 statements per batch). For N rows: `ceil(N/100)` subrequests.
- Limit of **100 bound parameters per statement**: `IN (?,?,...×1800)` is forbidden. Correct pattern:
  1. `SELECT` the candidates,
  2. diff in JS,
  3. `UPDATE`s of ≤100 params (or ≤100 stmts per batch) only for the affected rows.
- Budget the whole invocation: seed + sync + archive + notifications < ~100 subrequests.
- **Do not** raise `[limits]` subrequests — that only exists on paid plans.

## 5. Sync patterns (the biggest consumer of writes)

1. Fetch the external feed **once per invocation** (paginated), normalize it, and reconcile against an *in-memory snapshot*.
2. Mark items as "out of catalog" with a diff (only the rows that changed state), **not** with a giant `NOT IN`.
3. Split any massive write into **batches of 100** with a `meta.changes` count.

## 6. Observability and CI

- **Scheduled workflow** that *warns without failing* when the quota approaches (threshold ~90%), using only cheap calls (GraphQL / d1 insights, without table scans).
- Log per run: `written`, `unchanged`, `archived` — if `written ≈ total rows`, the diff is not working.
- Monitor `MAX(timestamp_actualizacion)` to detect dead syncs.

## 7. Anti-patterns to look for in any D1 project

| Anti-pattern | Why it hurts | Quick fix |
| --- | --- | --- |
| `for (row of rows) await db.prepare(...).run()` | Subrequest explosion (1 per row) | `db.batch([...])` + in-memory diff |
| `.bind(...millions_of_ids)` in `NOT IN / IN` | Exceeds the 100 params limit | `SELECT` candidates → diff → batched `UPDATE`s ≤100 |
| Unconditional upsert every N minutes over the whole table | Burns write quota | Diff upsert + `INSERT OR IGNORE` for seeds |
| `SELECT *` + SCAN on large tables without a covering index | Burns reads | Covering index + `EXPLAIN QUERY PLAN` |
| Cascading retries on D1 errors | They multiply consumption | Circuit breaker + cache/fallback |
| Count/list queries without cache in the site's hot path | Avoidable constant consumption | Cache API / KV with a short TTL |

## Quick checklist before deploy

- [ ] `wrangler d1 insights` reviewed on recent production.
- [ ] Every hot query has `EXPLAIN QUERY PLAN` → `USING COVERING INDEX`.
- [ ] No `for...await db.prepare()` loops; everything goes through `db.batch()`.
- [ ] Syncs use in-memory diff + batches of 100.
- [ ] Edge cache TTL for repeated reads.
- [ ] Alert workflow at 90% of quota configured.
- [ ] `written / unchanged / archived` logs per run.

## Conclusion

The D1 quota is not an arbitrary limit: it is a **design signal**. Every time you see a `SCAN`, a `run()` loop or a blind upsert, there is an opportunity to rewrite that piece with diff + batch + cache. Applying these patterns systematically turns a project that "runs out of quota by noon" into one that fits comfortably in the free plan and scales without surprises when moving to paid plans.

Got a concrete case that doesn't fit? Open an issue or PR in the project repo and we'll analyze it together.