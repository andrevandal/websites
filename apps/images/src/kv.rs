//! One SQLite file in v1's table schema, so an existing v1 `kv.db` opens and works.
//! A failed operation is logged and answers as if the store were empty: strikes, bans and rate
//! limits then fail open instead of failing the request.
//!
//! Calls run inline on the async workers: one process owns the file and commits do not fsync
//! (WAL, synchronous NORMAL), so a call is short. The exception is a WAL checkpoint, which does
//! fsync, briefly, on the thread of the call that triggered it.

use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Result, params};

const MAX_MS: u64 = 9_000_000_000_000_000;
// One write holds the lock while it evicts, so it drops at most this many rows.
const EVICT_ROWS: u32 = 10_000;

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

pub struct Counter {
    pub count: u64,
    pub reset_at_ms: i64,
}

pub struct Kv {
    store: Mutex<Store>,
}

struct Store {
    conn: Connection,
    max_bytes: i64,
    seq: i64,
    total: i64,
}

impl Kv {
    pub fn open(path: &Path, max_bytes: u64) -> std::result::Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let store = Store::open(path, capped(max_bytes)).map_err(|e| e.to_string())?;
        Ok(Self {
            store: Mutex::new(store),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn get(&self, key: &str) -> Option<KvEntry> {
        self.lock().get(key).unwrap_or_else(|e| failed("get", &e))
    }

    pub fn set(
        &self,
        key: &str,
        value: &[u8],
        ttl_ms: Option<u64>,
        etag: Option<&str>,
        last_modified_ms: Option<i64>,
    ) {
        let expires_at = ttl_ms.map(|ttl| now_ms().saturating_add(capped(ttl)));
        self.lock()
            .set(key, value, expires_at, etag, last_modified_ms)
            .unwrap_or_else(|e| failed("set", &e));
    }

    pub fn increment(&self, key: &str, window_ms: u64) -> Counter {
        self.lock().increment(key, window_ms).unwrap_or_else(|e| {
            failed::<()>("increment", &e);
            Counter {
                count: 1,
                reset_at_ms: now_ms().saturating_add(capped(window_ms)),
            }
        })
    }

    pub fn keys_with_prefix(&self, prefix: &str) -> Vec<String> {
        self.lock()
            .keys_with_prefix(prefix)
            .unwrap_or_else(|e| failed("list", &e))
    }
}

fn failed<T: Default>(op: &str, e: &rusqlite::Error) -> T {
    tracing::error!(target: "kv", "{op} failed: {e}");
    T::default()
}

impl Store {
    fn open(path: &Path, max_bytes: i64) -> Result<Self> {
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
        Ok(Self {
            conn,
            max_bytes,
            seq,
            total,
        })
    }

    fn next_seq(&mut self) -> i64 {
        // Wrapping: a damaged row must not be able to panic the server.
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    // The entry and whether it has expired, without touching its LRU position.
    fn read(&self, key: &str) -> Result<Option<(KvEntry, bool)>> {
        self.conn
            .prepare_cached("SELECT value, etag, last_modified, expires_at FROM kv WHERE key = ?1")?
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

    fn get(&mut self, key: &str) -> Result<Option<KvEntry>> {
        let Some((entry, expired)) = self.read(key)? else {
            return Ok(None);
        };
        if expired {
            self.delete(key)?;
            return Ok(None);
        }
        let seq = self.next_seq();
        self.conn
            .prepare_cached("UPDATE kv SET last_used_seq = ?1 WHERE key = ?2")?
            .execute(params![seq, key])?;
        Ok(Some(entry))
    }

    fn delete(&mut self, key: &str) -> Result<()> {
        let size: Option<i64> = self
            .conn
            .prepare_cached("DELETE FROM kv WHERE key = ?1 RETURNING size")?
            .query_row([key], |r| r.get(0))
            .optional()?;
        self.total = self.total.saturating_sub(size.unwrap_or(0));
        Ok(())
    }

    fn set(
        &mut self,
        key: &str,
        value: &[u8],
        expires_at: Option<i64>,
        etag: Option<&str>,
        last_modified_ms: Option<i64>,
    ) -> Result<()> {
        let old: Option<i64> = self
            .conn
            .prepare_cached("SELECT size FROM kv WHERE key = ?1")?
            .query_row([key], |r| r.get(0))
            .optional()?;
        let size = i64::try_from(value.len()).unwrap_or(i64::MAX);
        let seq = self.next_seq();
        self.conn
            .prepare_cached(
                "INSERT INTO kv (key, value, size, etag, last_modified, expires_at, last_used_seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(key) DO UPDATE SET value = excluded.value, size = excluded.size, etag = excluded.etag, last_modified = excluded.last_modified, expires_at = excluded.expires_at, last_used_seq = excluded.last_used_seq",
            )?
            .execute(params![key, value, size, etag, last_modified_ms, expires_at, seq])?;
        self.total = self.total.saturating_add(size - old.unwrap_or(0));
        self.evict()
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
        // One statement, so one transaction.
        let mut delete = self
            .conn
            .prepare_cached("DELETE FROM kv WHERE last_used_seq <= ?1 RETURNING size")?;
        let mut freed = 0i64;
        for size in delete.query_map([cut], |r| r.get::<_, i64>(0))? {
            freed = freed.saturating_add(size?);
        }
        self.total = self.total.saturating_sub(freed);
        Ok(())
    }

    fn increment(&mut self, key: &str, window_ms: u64) -> Result<Counter> {
        let now = now_ms();
        let mut next = Counter {
            count: 1,
            reset_at_ms: now.saturating_add(capped(window_ms)),
        };
        // v1 stored counters as `{"count":N,"resetAt":MS}`.
        if let Some((entry, false)) = self.read(key)?
            && let Ok(json) = serde_json::from_slice::<serde_json::Value>(&entry.value)
            && let (Some(count), Some(reset_at_ms)) =
                (json["count"].as_u64(), json["resetAt"].as_i64())
            && reset_at_ms > now
        {
            next = Counter {
                count: count.saturating_add(1),
                reset_at_ms,
            };
        }
        let json = format!(
            "{{\"count\":{},\"resetAt\":{}}}",
            next.count, next.reset_at_ms
        );
        self.set(key, json.as_bytes(), Some(next.reset_at_ms), None, None)?;
        Ok(next)
    }

    fn keys_with_prefix(&self, prefix: &str) -> Result<Vec<String>> {
        // A key range, not LIKE, so `_` and `%` stay literal. No key holds U+10FFFF after it.
        let high = format!("{prefix}\u{10ffff}");
        self.conn
            .prepare_cached(
                "SELECT key FROM kv WHERE key >= ?1 AND key < ?2 AND (expires_at IS NULL OR expires_at > ?3)",
            )?
            .query_map(params![prefix, high, now_ms()], |r| r.get(0))?
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(name: &str, max: u64) -> Kv {
        Kv::open(&crate::test_dir(name).join("sub/kv.db"), max).expect("kv")
    }

    #[test]
    fn get_set_and_expiry() {
        let kv = open("kv-get", 1_000_000);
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
    fn evicts_least_recently_used_across_reopen() {
        let path = crate::test_dir("kv-lru").join("kv.db");
        let ten = [0u8; 10];
        let kv = Kv::open(&path, 30).expect("kv");
        for key in ["a", "b", "c"] {
            kv.set(key, &ten, None, None, None);
        }
        assert!(kv.get("a").is_some());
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
        let kv = open("kv-bounded", 100_000);
        for i in 0..25_000 {
            kv.set(&format!("r{i}"), b"1234", None, None, None);
        }
        let rows = || -> i64 {
            let store = kv.lock();
            let count = store
                .conn
                .query_row("SELECT COUNT(*) FROM kv", [], |r| r.get(0));
            count.expect("count")
        };
        // Making room takes all 25 000; one write takes only its share.
        kv.set("big", &vec![0; 100_000], None, None, None);
        assert_eq!(rows(), 15_001);
        // The oldest went. Listing, unlike `get`, leaves the LRU order alone.
        let keys = kv.keys_with_prefix("r");
        assert!(!keys.contains(&"r9999".into()) && keys.contains(&"r10000".into()));
        // Later writes drain the rest.
        kv.set("next", b"", None, None, None);
        kv.set("next", b"", None, None, None);
        assert_eq!(rows(), 2);
        assert_eq!(kv.get("big").map(|e| e.value.len()), Some(100_000));
    }

    #[test]
    fn increments_count_inside_a_window() {
        let kv = open("kv-inc", 1_000_000);
        assert_eq!(kv.increment("h", 60_000).count, 1);
        let second = kv.increment("h", 60_000);
        assert_eq!(second.count, 2);
        assert_eq!(
            kv.get("h").expect("counter").value,
            format!("{{\"count\":2,\"resetAt\":{}}}", second.reset_at_ms).into_bytes()
        );
        assert_eq!(kv.increment("z", 0).count, 1);
        assert_eq!(kv.increment("z", 60_000).count, 1);
    }

    #[test]
    fn prefix_search_is_literal_and_skips_expired() {
        let kv = open("kv-prefix", 1_000_000);
        for key in ["a_%:1", "a_%:2", "abc:3", "A_%:4"] {
            kv.set(key, b"1", None, None, None);
        }
        kv.set("a_%:gone", b"1", Some(0), None, None);
        assert_eq!(kv.keys_with_prefix("a_%:"), ["a_%:1", "a_%:2"]);
    }
}
