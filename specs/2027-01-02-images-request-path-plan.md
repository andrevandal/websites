# Images request path: implementation plan

> **For agentic workers:** implement task by task; tick the steps as you go.

**Goal:** a cached image costs no SQLite commit and never waits for one.

**Architecture:** Rate counters and bans live in memory inside `Kv`, with the `kv` table as their saved copy. Requests read hot images through their own read-only connection. All writes go through one writer connection, never on an async thread. A plain thread saves counters and "last used" updates once a second. The access log is written by its own thread.

**Tech stack:** Rust 1.101, rusqlite 0.44, tokio, `tracing-appender` (new, MIT).

**Spec:** `specs/2027-01-02-images-performance-design.md`, section "1. Request path".

## Global constraints

- URL grammar, status codes, headers, cache keys, environment variables, and the `kv` table, its key names (`ratelimit:`, `strike:`, `ban:`) and its stored JSON (`{"count":N,"resetAt":MS}`) do not change.
- A finished transform, a strike and a ban are committed before they count as stored or before the response.
- A `SIGKILL` may lose at most one second of rate counts and "last used" order.
- `unsafe_code` and `unwrap_used` stay denied. Clippy and `cargo fmt` are clean.
- Comments explain why, in one line.
- Only `apps/images` changes, plus the spec and plan.

## Review focus

- The same client sends many requests in parallel: no count is lost or doubled.
- A flood of new client addresses: memory stays bounded and images stay in the cache.
- A ban is added or removed by hand in `kv.db`, or by the previous container during a deploy: it takes effect within about a second.
- The disk is full or the database is locked: requests still answer, errors are logged, and counts are kept for the next save.
- Shutdown runs into its time limit: counts are still saved.

## Files

- `apps/images/src/kv.rs`: connections, counters, bans, pending "last used" updates, `flush`.
- `apps/images/src/security.rs`: uses the new `Kv` calls.
- `apps/images/src/cache.rs`: `hot_put` leaves the async thread.
- `apps/images/src/app.rs`, `server.rs`, `main.rs`: start the saving thread, flush on exit, log writer.
- `apps/images/contract/contract.test.ts`, `apps/images/README.md`, `Cargo.toml`, `Cargo.lock`.

## Task 1: memory first, SQLite as the saved copy

**Produces, in `kv.rs`:**

```rust
impl Kv {
    pub fn open(path: &Path, max_bytes: u64) -> Result<Self, String>;
    /// Reads a hot entry and remembers that it was used. Never writes.
    pub fn get(&self, key: &str) -> Option<KvEntry>;
    /// Commits before it returns. Blocks: not for async threads.
    pub fn set(&self, key: &str, value: &[u8], ttl_ms: Option<u64>, etag: Option<&str>, last_modified_ms: Option<i64>);
    /// Counts one request in memory.
    pub fn count_request(&self, client: &str, window_ms: u64) -> Counter;
    /// Counts a strike and, at `threshold`, bans. Commits before it returns. Blocks.
    pub fn strike(&self, client: &str, window_ms: u64, threshold: u64, ban_ms: u64);
    pub fn is_banned(&self, client: &str) -> bool;
    pub fn banned(&self) -> Vec<String>;
    /// Saves counters and "last used" updates, drops expired counters, reloads bans. Blocks.
    pub fn flush(&self);
}
/// Flushes once a second until the last `Arc` is gone.
pub fn keep_saved(kv: &Arc<Kv>) -> std::io::Result<()>;
```

Decisions:

- `writer: Mutex<Store>` holds the connection of today. `reader: Mutex<Connection>` is opened read-only after the writer has created the table. `get` takes the reader only.
- The sequence number for "last used" becomes an atomic shared by both. `get` records `key -> sequence` in a map. `flush` writes the map in one transaction, and `set` applies it before it evicts, so eviction order stays exact.
- Counters are `HashMap<String, Counter>` under their own mutex, held only for the map operation. They are loaded from unexpired `ratelimit:` rows at `open`. `flush` writes only the changed ones, all in the same transaction. If the transaction fails, they stay marked as changed.
- At most 100,000 counters. `flush` removes expired ones from memory and from the table. When the map is full, a new client is not counted (`count: 1`), with a `shortcut:` comment, and one warning per flush.
- Bans are a map of client to end time. `strike` and the reload in `flush` both hold the writer lock while they change it, so a reload cannot drop a new ban.
- `flush` must not hold the counter lock during SQLite work.
- `security::record_strike` and `Cache::hot_put` after a transform run in `spawn_blocking` and are awaited. `hot_put` after a disk or S3 read runs in `spawn_blocking` and is not awaited; its `Bytes` still hold their permit, which bounds them.
- `server::serve` calls `flush` in `spawn_blocking` after the shutdown timeout block, so it runs even when that block timed out.
- Remove `increment`, `keys_with_prefix` and anything else left without a caller.

Steps:

- [ ] Write failing unit tests in `kv.rs`:
  - `a_hit_writes_nothing`: after 1,000 `get` and `count_request` calls, `PRAGMA data_version` on another connection has not changed; after `flush` it has.
  - `counts_survive_a_flush_and_reopen`, with the exact stored JSON and the same `resetAt`.
  - `parallel_requests_are_all_counted`: 8 threads, 1,000 calls each, one client, while another thread flushes; the count ends at 8,000, and so does the saved row after a last flush.
  - `a_ban_edited_in_the_table_takes_effect_on_flush`, for an added and a removed row.
  - `strikes_and_bans_are_saved_at_once`: readable from another connection without a flush.
  - `a_full_counter_map_stays_bounded_and_keeps_images`, with the limit passed in by a private constructor.
  - `expired_counters_leave_memory_and_table`.
  - `a_failed_flush_keeps_the_counts`: another connection holds a write lock; use a short busy timeout for the test.
  - Keep the existing tests for expiry, eviction order across a reopen, and the bounded eviction; adapt their calls.
- [ ] Run them, see them fail, implement, see them pass.
- [ ] Update `security.rs`, `cache.rs`, `app.rs`, `server.rs` and their tests.
- [ ] Add contract tests: rate counts survive `docker stop` and a new container on the same volume; a ban and a cached transform survive `docker kill`.
- [ ] Update the README sections on bot defense, caching and shutdown.
- [ ] Commit: `perf(images): serve cached images without database writes`.

## Task 2: access log on its own thread

- `main.rs` builds the subscriber with `tracing_appender::non_blocking::NonBlockingBuilder::default().lossy(true).buffered_lines_limit(4096)` on stdout. `run` keeps the guard until after `shutdown_timeout`, so the last lines are written.
- The format and levels of the log do not change.

Steps:

- [ ] Implement it. Check with a contract or manual run that the line "Stopping: finishing open requests" still appears after `docker stop`.
- [ ] README: one sentence saying that log lines can be dropped when the log reader is too slow.
- [ ] Commit: `perf(images): write the access log on its own thread`.

## Verification

- `docker build --target check` and `--target test`.
- The whole contract suite against the built image.
- Speed: server on CPUs 0-3 with 1 GB, `wrk -t8 -c50 -d8s` on CPUs 4-11, same Docker network, sources on a volume, `CONSOLA_LEVEL` 3, two runs each for the base image and the new one. Goal: at least 3 times the base, p99 under 6 ms. Also one client, and 50 clients while 200 WebP transforms run.
- Log volume stays flat: size of `kv.db-wal` before and after 1,000 hits.
