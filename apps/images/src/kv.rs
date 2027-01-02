//! One SQLite file in v1's table schema, so an existing v1 `kv.db` opens and works.
//! A failed operation is logged and answers as if the store were empty: strikes, bans and rate
//! limits then fail open instead of failing the request.
//!
//! Rate counters and bans live in memory, with the table as their saved copy. `get` has its own
//! connection, so it waits for no write. One connection writes, never on an async worker:
//! commits do not fsync (WAL, synchronous NORMAL), but a WAL checkpoint does.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags, OptionalExtension, Result, params};
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;

const MAX_MS: u64 = 9_000_000_000_000_000;
// One write holds the lock while it evicts, so it drops at most this many rows.
const EVICT_ROWS: u32 = 10_000;
// A client can choose its address, so the counters in memory are bounded.
const MAX_COUNTERS: usize = 100_000;
// Commits on the blocking pool at once. Each holds a thread, which file reads need too.
const WRITERS: usize = 8;
// A kill loses at most this much of the rate counts and of the eviction order.
const SAVE_EVERY: Duration = Duration::from_secs(1);

pub fn now_ms() -> i64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

fn capped(n: u64) -> i64 {
    i64::try_from(n.min(MAX_MS)).unwrap_or(i64::MAX)
}

#[derive(Debug)]
pub struct KvEntry {
    pub value: Vec<u8>,
    pub etag: Option<String>,
    pub last_modified_ms: Option<i64>,
}

#[derive(Clone, Copy)]
pub struct Counter {
    pub count: u64,
    pub reset_at_ms: i64,
}

/// One more hit on `old`, which counts only inside its window.
fn hit(old: Option<Counter>, window_ms: u64, now: i64) -> Counter {
    match old {
        Some(old) if old.reset_at_ms > now => Counter {
            count: old.count.saturating_add(1),
            ..old
        },
        _ => Counter {
            count: 1,
            reset_at_ms: now.saturating_add(capped(window_ms)),
        },
    }
}

// v1 stored counters as `{"count":N,"resetAt":MS}`.
fn parse_counter(value: &[u8]) -> Option<Counter> {
    let json: serde_json::Value = serde_json::from_slice(value).ok()?;
    Some(Counter {
        count: json["count"].as_u64()?,
        reset_at_ms: json["resetAt"].as_i64()?,
    })
}

struct Tally {
    counter: Counter,
    unsaved: bool,
}

struct Counters {
    clients: HashMap<String, Tally>,
    limit: usize,
    /// A client was turned away since the last flush.
    full: bool,
}

impl Counters {
    /// The counters to save. Clients whose window has passed leave the map.
    fn take(&mut self, now: i64) -> Vec<(String, Counter)> {
        let mut unsaved = Vec::new();
        self.clients.retain(|client, tally| {
            if tally.counter.reset_at_ms <= now {
                return false;
            }
            if std::mem::take(&mut tally.unsaved) {
                unsaved.push((client.clone(), tally.counter));
            }
            true
        });
        unsaved
    }
}

// A lock is only held for short work that cannot leave its data half changed.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Lock order: `writer` before any other, and none of the others while holding another.
pub struct Kv {
    writer: Mutex<Store>,
    reader: Mutex<Connection>,
    /// The last "last used" number handed out.
    seq: AtomicI64,
    /// Keys used since the last write, with their new numbers.
    used: Mutex<HashMap<String, i64>>,
    counters: Mutex<Counters>,
    /// Banned clients, and when their bans end.
    bans: Mutex<HashMap<String, i64>>,
    writes: Arc<Semaphore>,
}

struct Store {
    conn: Connection,
    max_bytes: i64,
    total: i64,
}

impl Kv {
    pub fn open(path: &Path, max_bytes: u64) -> std::result::Result<Self, String> {
        Self::open_with(path, max_bytes, MAX_COUNTERS)
    }

    fn open_with(
        path: &Path,
        max_bytes: u64,
        max_counters: usize,
    ) -> std::result::Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        Self::load(path, capped(max_bytes), max_counters).map_err(|e| e.to_string())
    }

    fn load(path: &Path, max_bytes: i64, max_counters: usize) -> Result<Self> {
        let (store, seq) = Store::open(path, max_bytes)?;
        // After the writer, which creates the table.
        let reader = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let now = now_ms();
        // A damaged table must not keep the service from starting.
        let clients = store
            .live("ratelimit:", max_counters, |value, _| {
                let counter = parse_counter(value).filter(|c| c.reset_at_ms > now)?;
                Some(Tally {
                    counter,
                    unsaved: false,
                })
            })
            .unwrap_or_else(|e| failed("load of rate counts", &e));
        let bans = store.bans().unwrap_or_else(|e| failed("load of bans", &e));
        Ok(Self {
            writer: Mutex::new(store),
            reader: Mutex::new(reader),
            seq: AtomicI64::new(seq),
            used: Mutex::default(),
            counters: Mutex::new(Counters {
                clients,
                limit: max_counters,
                full: false,
            }),
            bans: Mutex::new(bans),
            writes: Arc::new(Semaphore::new(WRITERS)),
        })
    }

    fn writer(&self) -> MutexGuard<'_, Store> {
        lock(&self.writer)
    }

    fn counters(&self) -> MutexGuard<'_, Counters> {
        lock(&self.counters)
    }

    fn next_seq(&self) -> i64 {
        // Wrapping: a damaged row must not be able to panic the server.
        self.seq.fetch_add(1, Ordering::Relaxed).wrapping_add(1)
    }

    fn mark_used(&self, key: &str) {
        let seq = self.next_seq();
        let mut used = lock(&self.used);
        match used.get_mut(key) {
            Some(last) => *last = seq,
            None => {
                used.insert(key.to_owned(), seq);
            }
        }
    }

    /// One transaction on the writer. The keys used since the last one are numbered first, so that
    /// eviction, which comes last, sees the true order.
    fn write(&self, store: &mut Store, work: impl FnOnce(&mut Store) -> Result<()>) -> Result<()> {
        let used = std::mem::take(&mut *lock(&self.used));
        let written = store.transaction(|store| {
            store.number(&used)?;
            work(store)?;
            store.evict()
        });
        if written.is_err() {
            // Kept for the next write, unless used again since.
            let mut newer = lock(&self.used);
            for (key, seq) in used {
                newer.entry(key).or_insert(seq);
            }
        }
        written
    }

    /// Reads a hot entry and remembers that it was used. Never writes.
    pub fn get(&self, key: &str) -> Option<KvEntry> {
        let found = read(&lock(&self.reader), key).unwrap_or_else(|e| failed("get", &e));
        let Some((entry, false)) = found else {
            return None;
        };
        self.mark_used(key);
        Some(entry)
    }

    /// Commits before it returns. Blocks: not for async threads.
    pub fn set(
        &self,
        key: &str,
        value: &[u8],
        ttl_ms: Option<u64>,
        etag: Option<&str>,
        last_modified_ms: Option<i64>,
    ) {
        let expires_at = ttl_ms.map(|ttl| now_ms().saturating_add(capped(ttl)));
        let mut writer = self.writer();
        self.write(&mut writer, |store| {
            let seq = self.next_seq();
            store.put(key, value, expires_at, etag, last_modified_ms, seq)
        })
        .unwrap_or_else(|e| failed("set", &e));
    }

    /// Commits with `work` off the async threads. A task of its own waits for a thread, so `work`
    /// runs even when the caller leaves, and the rest of the commits wait without one.
    pub fn spawn_write(
        self: &Arc<Self>,
        work: impl FnOnce(&Self) + Send + 'static,
    ) -> JoinHandle<()> {
        let kv = self.clone();
        tokio::spawn(async move {
            // Never closed, so this is a permit.
            let permit = kv.writes.clone().acquire_owned().await;
            // A panic in `work` has been reported by the panic hook.
            let _ = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                work(&kv);
            })
            .await;
        })
    }

    /// Counts one request in memory.
    pub fn count_request(&self, client: &str, window_ms: u64) -> Counter {
        let now = now_ms();
        let mut counters = self.counters();
        if let Some(tally) = counters.clients.get_mut(client) {
            tally.counter = hit(Some(tally.counter), window_ms, now);
            tally.unsaved = true;
            return tally.counter;
        }
        let counter = hit(None, window_ms, now);
        // shortcut: a new client is not counted while the map is full. Evict the oldest window
        // if that many clients are normal.
        if counters.clients.len() >= counters.limit {
            counters.full = true;
        } else {
            let tally = Tally {
                counter,
                unsaved: true,
            };
            counters.clients.insert(client.to_owned(), tally);
        }
        counter
    }

    /// Counts a strike and, at `threshold`, bans. Commits before it returns. Blocks.
    pub fn strike(&self, client: &str, window_ms: u64, threshold: u64, ban_ms: u64) {
        let now = now_ms();
        let until = now.saturating_add(capped(ban_ms));
        let mut banned = false;
        let mut writer = self.writer();
        let written = self.write(&mut writer, |store| {
            let key = format!("strike:{client}");
            let old = match read(&store.conn, &key)? {
                Some((entry, false)) => parse_counter(&entry.value),
                _ => None,
            };
            let strikes = hit(old, window_ms, now);
            store.put_counter(&key, strikes, self.next_seq())?;
            banned = strikes.count >= threshold;
            if banned {
                let key = format!("ban:{client}");
                store.put(&key, &[], Some(until), None, None, self.next_seq())?;
            }
            Ok(())
        });
        match written {
            Ok(()) if banned => {
                lock(&self.bans).insert(client.to_owned(), until);
            }
            Ok(()) => {}
            Err(e) => failed("strike", &e),
        }
    }

    pub fn is_banned(&self, client: &str) -> bool {
        let now = now_ms();
        let banned = lock(&self.bans)
            .get(client)
            .is_some_and(|&until| until > now);
        if banned {
            // Keeps the row of a ban that is being enforced from being evicted.
            self.mark_used(&format!("ban:{client}"));
        }
        banned
    }

    pub fn banned(&self) -> Vec<String> {
        let now = now_ms();
        lock(&self.bans)
            .iter()
            .filter(|&(_, &until)| until > now)
            .map(|(client, _)| client.clone())
            .collect()
    }

    /// Saves counters and "last used" updates, drops expired counters, reloads bans. Blocks.
    pub fn flush(&self) {
        let mut writer = self.writer();
        let now = now_ms();
        let (unsaved, full) = {
            let mut counters = self.counters();
            let unsaved = counters.take(now);
            let full = std::mem::take(&mut counters.full).then_some(counters.limit);
            (unsaved, full)
        };
        if let Some(limit) = full {
            tracing::warn!(target: "kv", "{limit} clients are counted, others are not rate limited until some expire");
        }
        let saved = self.write(&mut writer, |store| {
            for (client, counter) in &unsaved {
                let key = format!("ratelimit:{client}");
                store.put_counter(&key, *counter, self.next_seq())?;
            }
            // One statement for all: one each would hold the writer for seconds after a flood.
            // It also takes the rows that expired while no process had them in memory.
            // `;` follows `:`, so the range is the `ratelimit:` keys.
            store.delete(
                "DELETE FROM kv WHERE key >= 'ratelimit:' AND key < 'ratelimit;' AND expires_at <= ?1 RETURNING size",
                now,
            )
        });
        if let Err(e) = saved {
            failed::<()>("save", &e);
            let mut counters = self.counters();
            for (client, _) in &unsaved {
                if let Some(tally) = counters.clients.get_mut(client) {
                    tally.unsaved = true;
                }
            }
        }
        // Still under the writer: no strike commits between this read and the assignment.
        match writer.bans() {
            Ok(bans) => *lock(&self.bans) = bans,
            Err(e) => failed("reload bans", &e),
        }
    }
}

/// Flushes once a second until the last `Arc` is gone.
pub fn keep_saved(kv: &Arc<Kv>) -> std::io::Result<()> {
    let kv = Arc::downgrade(kv);
    // A thread of its own: a flush blocks.
    std::thread::Builder::new()
        .name("kv-save".to_owned())
        .spawn(move || {
            loop {
                std::thread::sleep(SAVE_EVERY);
                let Some(kv) = kv.upgrade() else { break };
                kv.flush();
            }
        })?;
    Ok(())
}

fn failed<T: Default>(op: &str, e: &rusqlite::Error) -> T {
    tracing::error!(target: "kv", "{op} failed: {e}");
    T::default()
}

/// The entry and whether it has expired.
fn read(conn: &Connection, key: &str) -> Result<Option<(KvEntry, bool)>> {
    conn.prepare_cached("SELECT value, etag, last_modified, expires_at FROM kv WHERE key = ?1")?
        .query_row([key], |r| {
            let expires_at: Option<i64> = r.get(3)?;
            let entry = KvEntry {
                value: r.get(0)?,
                etag: r.get(1)?,
                last_modified_ms: r.get(2)?,
            };
            Ok((entry, expires_at.is_some_and(|at| at <= now_ms())))
        })
        .optional()
}

impl Store {
    /// The store, and the highest "last used" number in it.
    fn open(path: &Path, max_bytes: i64) -> Result<(Self, i64)> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // The index keeps eviction from reading every row, blobs included.
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value BLOB NOT NULL, size INTEGER NOT NULL, etag TEXT, last_modified INTEGER, expires_at INTEGER, last_used_seq INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS kv_lru ON kv(last_used_seq, size, key);",
        )?;
        let (seq, total) = conn.query_row(
            "SELECT IFNULL(MAX(last_used_seq), 0), IFNULL(SUM(size), 0) FROM kv",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let store = Self {
            conn,
            max_bytes,
            total,
        };
        Ok((store, seq))
    }

    /// All of `work` or none of it.
    fn transaction(&mut self, work: impl FnOnce(&mut Self) -> Result<()>) -> Result<()> {
        let total = self.total;
        // Takes the write lock now, so that the busy timeout applies to it.
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let done = work(self).and_then(|()| self.conn.execute_batch("COMMIT"));
        if done.is_err() {
            self.total = total;
            // Some errors have rolled back by themselves.
            if !self.conn.is_autocommit()
                && let Err(e) = self.conn.execute_batch("ROLLBACK")
            {
                failed::<()>("rollback", &e);
            }
        }
        done
    }

    /// The unexpired rows whose key starts with `prefix`, by the rest of the key. A row that does
    /// not parse, as a hand edit can leave, is skipped.
    fn live<T>(
        &self,
        prefix: &str,
        limit: usize,
        parse: impl Fn(&[u8], Option<i64>) -> Option<T>,
    ) -> Result<HashMap<String, T>> {
        // A key range, not LIKE, so `_` and `%` stay literal. No key holds U+10FFFF after it.
        let high = format!("{prefix}\u{10ffff}");
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let mut select = self.conn.prepare_cached(
            "SELECT key, expires_at, value FROM kv WHERE key >= ?1 AND key < ?2 AND (expires_at IS NULL OR expires_at > ?3) LIMIT ?4",
        )?;
        let mut rows = select.query(params![prefix, high, now_ms(), limit])?;
        let mut live = HashMap::new();
        while let Some(row) = rows.next()? {
            let (Ok(key), Ok(expires_at)) = (row.get::<_, String>(0), row.get(1)) else {
                continue;
            };
            let value = row.get_ref(2)?.as_bytes().unwrap_or_default();
            if let Some(rest) = key.strip_prefix(prefix)
                && let Some(parsed) = parse(value, expires_at)
            {
                live.insert(rest.to_owned(), parsed);
            }
        }
        Ok(live)
    }

    fn bans(&self) -> Result<HashMap<String, i64>> {
        self.live("ban:", usize::MAX, |_, until| {
            Some(until.unwrap_or(i64::MAX))
        })
    }

    fn number(&self, used: &HashMap<String, i64>) -> Result<()> {
        // MAX: a write may have numbered the row anew after the use was noted.
        let mut update = self.conn.prepare_cached(
            "UPDATE kv SET last_used_seq = MAX(last_used_seq, ?1) WHERE key = ?2",
        )?;
        for (key, seq) in used {
            update.execute(params![seq, key])?;
        }
        Ok(())
    }

    /// Runs a `DELETE … RETURNING size` and takes the sizes off the total.
    fn delete(&mut self, sql: &str, bound: i64) -> Result<()> {
        let mut delete = self.conn.prepare_cached(sql)?;
        let mut freed = 0i64;
        for size in delete.query_map([bound], |r| r.get::<_, i64>(0))? {
            freed = freed.saturating_add(size?);
        }
        self.total = self.total.saturating_sub(freed);
        Ok(())
    }

    fn put(
        &mut self,
        key: &str,
        value: &[u8],
        expires_at: Option<i64>,
        etag: Option<&str>,
        last_modified_ms: Option<i64>,
        seq: i64,
    ) -> Result<()> {
        let old: Option<i64> = self
            .conn
            .prepare_cached("SELECT size FROM kv WHERE key = ?1")?
            .query_row([key], |r| r.get(0))
            .optional()?;
        let size = i64::try_from(value.len()).unwrap_or(i64::MAX);
        self.conn
            .prepare_cached(
                "INSERT INTO kv (key, value, size, etag, last_modified, expires_at, last_used_seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(key) DO UPDATE SET value = excluded.value, size = excluded.size, etag = excluded.etag, last_modified = excluded.last_modified, expires_at = excluded.expires_at, last_used_seq = excluded.last_used_seq",
            )?
            .execute(params![key, value, size, etag, last_modified_ms, expires_at, seq])?;
        self.total = self.total.saturating_add(size - old.unwrap_or(0));
        Ok(())
    }

    fn put_counter(&mut self, key: &str, counter: Counter, seq: i64) -> Result<()> {
        let (count, reset_at_ms) = (counter.count, counter.reset_at_ms);
        let json = format!("{{\"count\":{count},\"resetAt\":{reset_at_ms}}}");
        self.put(key, json.as_bytes(), Some(reset_at_ms), None, None, seq)
    }

    // shortcut: over EVICT_ROWS the store stays above `max_bytes` until later writes catch up.
    fn evict(&mut self) -> Result<()> {
        let excess = self.total.saturating_sub(self.max_bytes);
        if excess <= 0 {
            return Ok(());
        }
        // The newest row to drop: the oldest rows up to it free enough.
        let mut cut: Option<i64> = None;
        {
            let mut oldest = self.conn.prepare_cached(
                "SELECT last_used_seq, size FROM kv ORDER BY last_used_seq ASC LIMIT ?1",
            )?;
            let mut rows = oldest.query([EVICT_ROWS])?;
            let mut freed = 0i64;
            while freed < excess
                && let Some(row) = rows.next()?
            {
                cut = Some(row.get(0)?);
                freed = freed.saturating_add(row.get(1)?);
            }
        }
        let Some(cut) = cut else { return Ok(()) };
        self.delete(
            "DELETE FROM kv WHERE last_used_seq <= ?1 RETURNING size",
            cut,
        )
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;

    use super::*;

    fn open(name: &str, max: u64) -> (Kv, PathBuf) {
        let path = crate::test_dir(name).join("sub/kv.db");
        (Kv::open(&path, max).expect("kv"), path)
    }

    // A second process, as far as SQLite can tell.
    fn other(path: &Path) -> Connection {
        Connection::open(path).expect("connection")
    }

    fn stored(conn: &Connection, key: &str) -> Option<String> {
        conn.query_row(
            "SELECT CAST(value AS TEXT) FROM kv WHERE key = ?1",
            [key],
            |r| r.get(0),
        )
        .optional()
        .expect("row")
    }

    fn counter_row(counter: Counter) -> String {
        let (count, reset_at_ms) = (counter.count, counter.reset_at_ms);
        format!("{{\"count\":{count},\"resetAt\":{reset_at_ms}}}")
    }

    #[test]
    fn get_set_and_expiry() {
        let (kv, _) = open("kv-get", 1_000_000);
        assert!(kv.get("missing").is_none());
        kv.set("a", b"hello", None, Some("\"abc\""), Some(7));
        let entry = kv.get("a").expect("entry");
        assert_eq!(entry.value, b"hello");
        assert_eq!(entry.etag.as_deref(), Some("\"abc\""));
        assert_eq!(entry.last_modified_ms, Some(7));
        kv.set("short", b"x", Some(0), None, None);
        assert!(kv.get("short").is_none());
    }

    #[test]
    fn a_hit_writes_nothing() {
        let (kv, path) = open("kv-hit", 1_000_000);
        kv.set("a", b"hello", None, None, None);
        let conn = other(&path);
        // Changes when another connection commits.
        let version = || -> i64 {
            conn.query_row("PRAGMA data_version", [], |r| r.get(0))
                .expect("version")
        };
        let before = version();
        for _ in 0..1000 {
            assert!(kv.get("a").is_some());
            kv.count_request("c", 60_000);
        }
        assert_eq!(version(), before);
        kv.flush();
        assert_ne!(version(), before);
    }

    #[test]
    fn counts_survive_a_flush_and_reopen() {
        let (kv, path) = open("kv-count", 1_000_000);
        assert_eq!(kv.count_request("c", 60_000).count, 1);
        let second = kv.count_request("c", 60_000);
        assert_eq!(second.count, 2);
        assert_eq!(kv.count_request("z", 0).count, 1);
        assert_eq!(kv.count_request("z", 60_000).count, 1);
        kv.flush();
        let row = stored(&other(&path), "ratelimit:c");
        assert_eq!(row, Some(counter_row(second)));
        drop(kv);
        let kv = Kv::open(&path, 1_000_000).expect("kv");
        let third = kv.count_request("c", 60_000);
        assert_eq!((third.count, third.reset_at_ms), (3, second.reset_at_ms));
    }

    #[test]
    fn parallel_requests_are_all_counted() {
        let (kv, path) = open("kv-parallel", 1_000_000);
        let done = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    kv.flush();
                }
            });
            let workers: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        for _ in 0..1000 {
                            kv.count_request("c", 60_000);
                        }
                    })
                })
                .collect();
            for worker in workers {
                worker.join().expect("worker");
            }
            done.store(true, Ordering::Relaxed);
        });
        let counter = kv.counters().clients["c"].counter;
        assert_eq!(counter.count, 8000);
        kv.flush();
        let row = stored(&other(&path), "ratelimit:c");
        assert_eq!(row, Some(counter_row(counter)));
    }

    #[test]
    fn the_saving_thread_flushes_by_itself() {
        let (kv, path) = open("kv-thread", 1_000_000);
        let kv = Arc::new(kv);
        keep_saved(&kv).expect("thread");
        kv.count_request("c", 60_000);
        let conn = other(&path);
        let waiting = std::time::Instant::now();
        while stored(&conn, "ratelimit:c").is_none() {
            assert!(waiting.elapsed() < Duration::from_secs(10), "never saved");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_ban_edited_in_the_table_takes_effect_on_flush() {
        let (kv, path) = open("kv-ban-edit", 1_000_000);
        let conn = other(&path);
        for (key, expires_at) in [("ban:1.2.3.4", now_ms() + 60_000), ("ban:5.6.7.8", 1)] {
            conn.execute(
                "INSERT INTO kv (key, value, size, expires_at, last_used_seq) VALUES (?1, '', 0, ?2, 0)",
                params![key, expires_at],
            )
            .expect("insert");
        }
        assert!(!kv.is_banned("1.2.3.4"));
        kv.flush();
        assert!(kv.is_banned("1.2.3.4"));
        assert!(!kv.is_banned("5.6.7.8"));
        assert_eq!(kv.banned(), ["1.2.3.4"]);
        conn.execute("DELETE FROM kv WHERE key = 'ban:1.2.3.4'", [])
            .expect("delete");
        kv.flush();
        assert!(!kv.is_banned("1.2.3.4"));
    }

    #[test]
    fn strikes_and_bans_are_saved_at_once() {
        let (kv, path) = open("kv-strike", 1_000_000);
        let conn = other(&path);
        kv.strike("c", 60_000, 2, 60_000);
        let strike = stored(&conn, "strike:c").expect("strike");
        assert!(strike.starts_with("{\"count\":1,"), "{strike}");
        assert!(!kv.is_banned("c"));
        assert_eq!(stored(&conn, "ban:c"), None);
        kv.strike("c", 60_000, 2, 60_000);
        assert!(kv.is_banned("c"));
        assert!(stored(&conn, "ban:c").is_some());
        drop(kv);
        assert!(Kv::open(&path, 1_000_000).expect("kv").is_banned("c"));
    }

    // Eviction goes by last use, and a ban that is being enforced is in use.
    #[test]
    fn an_enforced_ban_is_not_evicted() {
        let (kv, _) = open("kv-ban-lru", 100);
        kv.strike("c", 60_000, 1, 60_000);
        for i in 0..20 {
            assert!(kv.is_banned("c"), "{i}");
            kv.set(&i.to_string(), &[0; 20], None, None, None);
            kv.flush();
        }
    }

    #[test]
    fn a_full_counter_map_stays_bounded_and_keeps_images() {
        let path = crate::test_dir("kv-flood").join("kv.db");
        let kv = Kv::open_with(&path, 10_000, 3).expect("kv");
        kv.set("image", &[0; 1000], None, None, None);
        for i in 0..1000 {
            assert_eq!(kv.count_request(&format!("c{i}"), 60_000).count, 1);
        }
        assert_eq!(kv.counters().clients.len(), 3);
        assert_eq!(kv.count_request("c0", 60_000).count, 2);
        kv.flush();
        assert!(kv.get("image").is_some());
        let rows: i64 = other(&path)
            .query_row("SELECT COUNT(*) FROM kv", [], |r| r.get(0))
            .expect("count");
        assert_eq!(rows, 4);
    }

    #[test]
    fn expired_counters_leave_memory_and_table() {
        let (kv, path) = open("kv-expired", 1_000_000);
        kv.count_request("short", 200);
        kv.count_request("long", 60_000);
        kv.flush();
        std::thread::sleep(Duration::from_millis(250));
        kv.flush();
        let clients: Vec<String> = kv.counters().clients.keys().cloned().collect();
        assert_eq!(clients, ["long"]);
        let conn = other(&path);
        assert_eq!(stored(&conn, "ratelimit:short"), None);
        assert!(stored(&conn, "ratelimit:long").is_some());
    }

    #[test]
    fn a_failed_flush_keeps_the_counts() {
        let (kv, path) = open("kv-locked", 1_000_000);
        kv.set("a", b"hello", None, None, None);
        kv.writer()
            .conn
            .busy_timeout(Duration::from_millis(10))
            .expect("timeout");
        let conn = other(&path);
        conn.execute_batch("BEGIN IMMEDIATE").expect("lock");
        let counter = kv.count_request("c", 60_000);
        assert!(kv.get("a").is_some(), "a locked store still answers");
        kv.flush();
        conn.execute_batch("ROLLBACK").expect("unlock");
        assert_eq!(stored(&conn, "ratelimit:c"), None);
        kv.flush();
        assert_eq!(stored(&conn, "ratelimit:c"), Some(counter_row(counter)));
    }

    #[test]
    fn one_flush_drops_every_expired_counter() {
        let (kv, path) = open("kv-sweep", 1_000_000);
        drop(kv);
        let conn = other(&path);
        // What a stopped container leaves behind: windows that pass while it is down.
        conn.execute_batch(
            "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
             INSERT INTO kv (key, value, size, expires_at, last_used_seq)
             SELECT 'ratelimit:c' || i, 'old', 3, 1, i FROM n;
             INSERT INTO kv (key, value, size, expires_at, last_used_seq)
             VALUES ('strike:x', 'old', 3, 1, 0);",
        )
        .expect("rows");
        let kv = Kv::open(&path, 1_000_000).expect("kv");
        // Back again: its row has a new window.
        kv.count_request("c0", 60_000);
        kv.flush();
        let keys: Vec<String> = conn
            .prepare("SELECT key FROM kv ORDER BY key")
            .expect("select")
            .query_map([], |r| r.get(0))
            .expect("rows")
            .collect::<Result<_>>()
            .expect("keys");
        assert_eq!(keys, ["ratelimit:c0", "strike:x"]);
        let size: i64 = conn
            .query_row("SELECT SUM(size) FROM kv", [], |r| r.get(0))
            .expect("size");
        assert_eq!(kv.writer().total, size);
    }

    #[test]
    fn a_damaged_table_does_not_stop_the_start() {
        let (kv, path) = open("kv-damaged", 1_000_000);
        kv.set("image", b"hello", None, None, None);
        for i in 0..500 {
            kv.strike(&format!("b{i}"), 60_000, 1, 60_000);
            kv.count_request(&format!("c{i}"), 60_000);
        }
        kv.flush();
        drop(kv);
        other(&path)
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .expect("checkpoint");
        let mut file = std::fs::read(&path).expect("file");
        for row in ["ratelimit:c250{", "ban:b250"] {
            // 13 marks a leaf of the table itself, not of an index.
            let page = file
                .chunks_mut(4096)
                .find(|p| p[0] == 13 && p.windows(row.len()).any(|w| w == row.as_bytes()))
                .expect("page");
            page.fill(0);
        }
        std::fs::write(&path, file).expect("damage");
        let kv = Kv::open(&path, 1_000_000).expect("opens");
        assert!(kv.get("image").is_some());
        assert_eq!(kv.count_request("c250", 60_000).count, 1);
        assert!(!kv.is_banned("b250"));
    }

    #[test]
    fn requests_are_answered_while_the_writer_is_held() {
        let (kv, _) = open("kv-busy-writer", 1_000_000);
        kv.set("a", b"hello", None, None, None);
        kv.strike("x", 60_000, 1, 60_000);
        let kv = Arc::new(kv);
        let _writer = kv.writer();
        let (done, answered) = std::sync::mpsc::channel();
        let request = kv.clone();
        // Never joined: if it waits for the writer, the test has to fail, not hang.
        std::thread::spawn(move || {
            let banned = request.is_banned("x");
            let count = request.count_request("c", 60_000).count;
            let _ = done.send((banned, count, request.get("a").is_some()));
        });
        let answer = answered.recv_timeout(Duration::from_secs(5));
        assert_eq!(answer, Ok((true, 1, true)));
    }

    #[test]
    fn a_flush_cannot_drop_the_ban_of_a_strike_made_meanwhile() {
        let (kv, path) = open("kv-ban-race", 1_000_000);
        let kv = Arc::new(kv);
        let conn = other(&path);
        kv.count_request("c", 60_000);
        // Stops the flush between its read of the bans and their assignment.
        let bans = lock(&kv.bans);
        let flushing = kv.clone();
        let flush = std::thread::spawn(move || flushing.flush());
        while stored(&conn, "ratelimit:c").is_none() {
            std::thread::sleep(Duration::from_millis(5));
        }
        let striking = kv.clone();
        let strike = std::thread::spawn(move || striking.strike("x", 60_000, 1, 60_000));
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(stored(&conn, "ban:x"), None, "committed during a reload");
        drop(bans);
        flush.join().expect("flush");
        strike.join().expect("strike");
        assert!(kv.is_banned("x"));
    }

    #[test]
    fn a_failed_write_keeps_the_last_used_order() {
        let (kv, path) = open("kv-used", 30);
        for key in ["a", "b", "c"] {
            kv.set(key, &[0; 10], None, None, None);
        }
        kv.writer()
            .conn
            .busy_timeout(Duration::from_millis(10))
            .expect("timeout");
        let conn = other(&path);
        conn.execute_batch("BEGIN IMMEDIATE").expect("lock");
        assert!(kv.get("a").is_some());
        kv.flush();
        conn.execute_batch("ROLLBACK").expect("unlock");
        kv.set("d", &[0; 10], None, None, None);
        assert!(kv.get("a").is_some());
        assert!(kv.get("b").is_none());
    }

    #[test]
    fn evicts_least_recently_used_across_reopen() {
        let path = crate::test_dir("kv-lru").join("kv.db");
        let ten = [0u8; 10];
        let kv = Kv::open(&path, 30).expect("kv");
        for key in ["a", "b", "c"] {
            kv.set(key, &ten, None, None, None);
        }
        assert!(kv.get("a").is_some());
        kv.flush();
        drop(kv);
        let kv = Kv::open(&path, 30).expect("kv");
        kv.set("d", &ten, None, None, None);
        assert!(kv.get("b").is_none());
        for key in ["a", "c", "d"] {
            assert!(kv.get(key).is_some(), "{key}");
        }
    }

    #[test]
    fn one_write_evicts_a_bounded_number_of_rows() {
        let (kv, _) = open("kv-bounded", 100_000);
        for i in 0..25_000 {
            kv.set(&format!("r{i}"), b"1234", None, None, None);
        }
        let count = |condition: &str| -> i64 {
            let sql = format!("SELECT COUNT(*) FROM kv WHERE {condition}");
            let store = kv.writer();
            store.conn.query_row(&sql, [], |r| r.get(0)).expect("count")
        };
        // Making room takes all 25 000; one write takes only its share.
        kv.set("big", &vec![0; 100_000], None, None, None);
        assert_eq!(count("1"), 15_001);
        // The oldest went.
        assert_eq!(count("key = 'r9999'"), 0);
        assert_eq!(count("key = 'r10000'"), 1);
        // Later writes drain the rest.
        kv.set("next", b"", None, None, None);
        kv.set("next", b"", None, None, None);
        assert_eq!(count("1"), 2);
        assert_eq!(kv.get("big").map(|e| e.value.len()), Some(100_000));
    }
}
