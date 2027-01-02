//! The hot tier in `Kv` in front of S3 (`Http` sources) or local disk (`Fs` sources).

use std::hash::{BuildHasher, Hasher, RandomState};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, UNIX_EPOCH};

use axum::body::Bytes;
use axum::http::header::{CONTENT_TYPE, ETAG, LAST_MODIFIED};
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use tokio::io::AsyncWriteExt;
use tokio::sync::Semaphore;

use crate::config::{Config, S3Config};
use crate::jobs;
use crate::kv::{Kv, now_ms};
use crate::source::{Location, Source};

// S3 lookups in flight at once. A slow S3 then costs cache hits, not every connection.
const MAX_S3_LOOKUPS: usize = 64;
// A visitor waits for this lookup, and a miss is cheap.
const S3_GET_TIMEOUT: Duration = Duration::from_secs(3);
const S3_PUT_TIMEOUT: Duration = Duration::from_secs(30);
const MIB: u64 = 1 << 20;

/// One cached object. `etag` includes its quotes.
#[derive(Debug)]
pub struct Entry {
    pub body: Bytes,
    pub etag: String,
    pub last_modified_ms: i64,
}

pub struct Cache {
    kv: Arc<Kv>,
    local_dir: PathBuf,
    hot_max_bytes: u64,
    s3: Option<Arc<S3>>,
    /// Bytes of finished images waiting for S3, in MiB.
    uploads: Arc<Semaphore>,
    upload_mib: u32,
}

impl Cache {
    pub fn new(kv: Arc<Kv>, config: &Config) -> Result<Self, reqwest::Error> {
        // An eighth of the memory limit, a quarter of the decoded budget.
        let upload_mib = u32::try_from(jobs::memory_budget() / 4 / MIB).unwrap_or(u32::MAX);
        Ok(Self {
            uploads: Arc::new(Semaphore::new(upload_mib as usize)),
            upload_mib,
            kv,
            local_dir: PathBuf::from(&config.local_cache_dir),
            // Entries above half the budget stay out, so one transform can't flush the rest.
            hot_max_bytes: config.kv_max_bytes / 2,
            s3: S3::new(&config.s3)?.map(Arc::new),
        })
    }

    pub async fn get(&self, source: &Source, key: &str, format: &str) -> Option<Entry> {
        let name = format!("{key}.{format}");
        let source_mtime_ms = source.mtime_ms();
        if let Some(hot) = self.kv.get(&name) {
            let stale = source_mtime_ms
                .zip(hot.last_modified_ms)
                .is_some_and(|(source, cached)| source > cached);
            if !stale {
                return Some(Entry {
                    body: hot.value.into(),
                    etag: hot.etag.unwrap_or_default(),
                    last_modified_ms: hot.last_modified_ms.unwrap_or(0),
                });
            }
        }
        let found = match source.location {
            Location::Fs { .. } => local_get(&self.local_dir, &name, source_mtime_ms).await,
            Location::Http(_) => self.s3.as_ref()?.get(&name).await,
        }?;
        self.hot_put(&name, &found.body, &found.etag, found.last_modified_ms);
        Some(found)
    }

    /// The entry can be served when this returns. The S3 upload carries on behind it: a slow or
    /// failing S3 delays nobody, and a failed upload only costs a later transform.
    pub async fn put(
        &self,
        source: &Source,
        key: &str,
        format: &str,
        bytes: Bytes,
    ) -> Result<(), String> {
        let name = format!("{key}.{format}");
        if matches!(source.location, Location::Fs { .. }) {
            local_put(&self.local_dir, &name, &bytes).await?;
        }
        let now = now_ms();
        let etag = format!("\"{}-{now}\"", bytes.len());
        self.hot_put(&name, &bytes, &etag, now);
        if matches!(source.location, Location::Http(_)) {
            self.upload(name, format, bytes);
        }
        Ok(())
    }

    fn upload(&self, name: String, format: &str, bytes: Bytes) {
        let Some(s3) = self.s3.clone() else { return };
        let mib = u32::try_from((bytes.len() as u64).div_ceil(MIB).max(1)).unwrap_or(u32::MAX);
        let Ok(held) = self.uploads.clone().try_acquire_many_owned(mib) else {
            tracing::warn!(target: "cache:s3", "put skipped, too much is waiting for S3: {name:?}");
            return;
        };
        let format = format.to_owned();
        tokio::spawn(async move {
            let _held = held;
            if let Err(e) = s3.put(&name, &format, bytes).await {
                tracing::error!(target: "cache:s3", "{e}");
            }
        });
    }

    /// Waits for the uploads under way.
    pub async fn flush(&self) {
        let _ = self.uploads.acquire_many(self.upload_mib).await;
    }

    fn hot_put(&self, name: &str, bytes: &[u8], etag: &str, last_modified_ms: i64) {
        if bytes.len() as u64 <= self.hot_max_bytes {
            self.kv
                .set(name, bytes, None, Some(etag), Some(last_modified_ms));
        }
    }
}

/// `{dir}/{name}` as v1 laid it out; `None` when the name would leave `dir`.
fn local_path(dir: &Path, name: &str) -> Option<PathBuf> {
    if name.contains('\0') {
        return None;
    }
    let mut parts = Vec::new();
    for part in Path::new(name.trim_start_matches('/')).components() {
        match part {
            Component::Normal(p) => parts.push(p),
            Component::ParentDir => {
                parts.pop()?;
            }
            _ => {}
        }
    }
    let mut path = dir.to_owned();
    path.extend(parts);
    Some(path)
}

async fn local_get(dir: &Path, name: &str, source_mtime_ms: Option<i64>) -> Option<Entry> {
    let path = local_path(dir, name)?;
    let modified = tokio::fs::metadata(&path).await.ok()?.modified().ok()?;
    // JavaScript's `Stats.mtimeMs`, which v1 put in the etag.
    let since = modified.duration_since(UNIX_EPOCH).ok()?;
    let mtime_ms = (since.as_secs() * 1000) as f64 + f64::from(since.subsec_nanos()) / 1e6;
    if source_mtime_ms.is_some_and(|source| source as f64 > mtime_ms) {
        tracing::debug!(target: "cache:local", "stale: {name:?}");
        return None;
    }
    let body = tokio::fs::read(&path).await.ok()?;
    Some(Entry {
        etag: format!("\"{}-{mtime_ms}\"", body.len()),
        body: body.into(),
        last_modified_ms: mtime_ms as i64,
    })
}

async fn local_put(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    // Random per process: containers sharing the cache volume all run as PID 1.
    static PROCESS: LazyLock<u64> = LazyLock::new(|| RandomState::new().build_hasher().finish());
    let path = local_path(dir, name).ok_or_else(|| format!("key escapes the cache dir: {name}"))?;
    let failed = |e: std::io::Error| format!("cannot write {}: {e}", path.display());
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(failed)?;
    }
    // Temp file plus rename: a reader never sees half a file.
    let temp = path.with_file_name(format!(
        ".{:016x}-{}.tmp",
        *PROCESS,
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let written = async {
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .await?;
        file.write_all(bytes).await?;
        file.flush().await?;
        tokio::fs::rename(&temp, &path).await
    }
    .await;
    if written.is_err() {
        let _ = tokio::fs::remove_file(&temp).await;
    }
    written.map_err(failed)
}

/// Path-style S3 with query-signed URLs, keys as v1's `Bun.S3Client` sent them.
struct S3 {
    bucket: Bucket,
    credentials: Credentials,
    client: reqwest::Client,
    lookups: Semaphore,
}

fn s3_base(s3: &S3Config) -> String {
    let scheme = if s3.use_ssl { "https" } else { "http" };
    let default_port = if s3.use_ssl { 443 } else { 80 };
    if s3.port == default_port {
        format!("{scheme}://{}", s3.endpoint)
    } else {
        format!("{scheme}://{}:{}", s3.endpoint, s3.port)
    }
}

/// Bun's rule for an unset region.
fn s3_guess_region(endpoint: &str) -> &str {
    if endpoint.ends_with(".r2.cloudflarestorage.com") {
        return "auto";
    }
    let Some(end) = endpoint.find(".amazonaws.com") else {
        return "auto";
    };
    match endpoint.find("s3.") {
        Some(at) if at + 3 < end => &endpoint[at + 3..end],
        _ => "us-east-1",
    }
}

/// The object key, or `None` for one a URL would collapse into another object or bucket.
fn s3_key(name: &str) -> Option<String> {
    let key = name.strip_prefix('/').unwrap_or(name).replace('\\', "/");
    let collapses = key.split('/').any(|s| s == "." || s == "..");
    (!collapses).then_some(key)
}

impl S3 {
    fn new(config: &S3Config) -> Result<Option<Self>, reqwest::Error> {
        if config.bucket.is_empty() {
            tracing::warn!(target: "cache:s3", "S3 cache disabled: no bucket configured (S3_BUCKET unset)");
            return Ok(None);
        }
        if config.access_key.is_empty() || config.secret_key.is_empty() {
            tracing::warn!(target: "cache:s3", "S3 cache misconfigured: bucket \"{}\" set but accessKey/secretKey missing, every put/get will fail (set S3_ACCESS_KEY and S3_SECRET_KEY)", config.bucket);
        }
        let region = config
            .region
            .clone()
            .unwrap_or_else(|| s3_guess_region(&config.endpoint).to_owned());
        let bucket = url::Url::parse(&s3_base(config))
            .ok()
            .and_then(|url| Bucket::new(url, UrlStyle::Path, config.bucket.clone(), region).ok());
        let Some(bucket) = bucket else {
            tracing::warn!(target: "cache:s3", "S3 cache disabled: invalid S3_ENDPOINT \"{}\"", config.endpoint);
            return Ok(None);
        };
        Ok(Some(Self {
            bucket,
            credentials: Credentials::new(config.access_key.clone(), config.secret_key.clone()),
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            lookups: Semaphore::new(MAX_S3_LOOKUPS),
        }))
    }

    /// Any failure is a miss.
    async fn get(&self, name: &str) -> Option<Entry> {
        let key = s3_key(name)?;
        let _permit = self.lookups.try_acquire().ok()?;
        let url = self
            .bucket
            .get_object(Some(&self.credentials), &key)
            .sign(Duration::from_secs(60));
        let reply = self
            .client
            .get(url)
            .timeout(S3_GET_TIMEOUT)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status);
        let reply = match reply {
            Ok(reply) if reply.status() == reqwest::StatusCode::OK => reply,
            Ok(reply) => {
                tracing::debug!(target: "cache:s3", "get failed, treated as miss: {name:?}: {}", reply.status());
                return None;
            }
            Err(e) => {
                tracing::debug!(target: "cache:s3", "get failed, treated as miss: {name:?}: {}", e.without_url());
                return None;
            }
        };
        let header = |h| reply.headers().get(h).and_then(|v| v.to_str().ok());
        let etag = header(ETAG).unwrap_or_default().to_owned();
        let last_modified_ms = header(LAST_MODIFIED)
            .and_then(|v| httpdate::parse_http_date(v).ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));
        let body = reply.bytes().await.ok()?;
        Some(Entry {
            body,
            etag,
            last_modified_ms,
        })
    }

    async fn put(&self, name: &str, format: &str, bytes: Bytes) -> Result<(), String> {
        let Some(key) = s3_key(name) else {
            return Ok(());
        };
        let url = self
            .bucket
            .put_object(Some(&self.credentials), &key)
            .sign(Duration::from_secs(60));
        self.client
            .put(url)
            .header(CONTENT_TYPE, format!("image/{format}"))
            .timeout(S3_PUT_TIMEOUT)
            .body(bytes)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map(drop)
            .map_err(|e| format!("s3 put failed: {name}: {}", e.without_url()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::test_config;

    #[test]
    fn local_paths_cannot_leave_the_cache_dir() {
        let dir = Path::new("/c");
        let path = |name| local_path(dir, name).map(|p| p.display().to_string());
        assert_eq!(path("a.jpg/_.webp").as_deref(), Some("/c/a.jpg/_.webp"));
        assert_eq!(path("//etc/x").as_deref(), Some("/c/etc/x"));
        assert_eq!(path("a/../b").as_deref(), Some("/c/b"));
        assert_eq!(path("a/../../b"), None);
        assert_eq!(path("a\0b"), None);
    }

    #[tokio::test]
    async fn local_entries_go_stale_with_their_source() {
        let dir = crate::test_dir("cache");
        local_put(&dir, "a/_.webp", b"12345").await.expect("put");
        let entry = local_get(&dir, "a/_.webp", Some(1)).await.expect("hit");
        assert_eq!(&entry.body[..], b"12345");
        assert!(entry.etag.starts_with("\"5-") && entry.etag.ends_with('"'));
        assert!(local_get(&dir, "a/_.webp", Some(i64::MAX)).await.is_none());
        assert!(local_get(&dir, "missing", None).await.is_none());
    }

    #[test]
    fn s3_endpoint_region_and_keys() {
        let base = |vars: &[(&str, &str)]| s3_base(&test_config(vars).s3);
        assert_eq!(
            base(&[
                ("S3_ENDPOINT", "s3"),
                ("S3_PORT", "8333"),
                ("S3_USE_SSL", "false")
            ]),
            "http://s3:8333"
        );
        assert_eq!(base(&[("S3_PORT", "443")]), "https://s3.amazonaws.com");
        assert_eq!(s3_guess_region("s3.eu-west-1.amazonaws.com"), "eu-west-1");
        assert_eq!(s3_guess_region("s3.amazonaws.com"), "us-east-1");
        assert_eq!(s3_guess_region("minio.local"), "auto");
        assert_eq!(s3_key("/a/.../b\\c").as_deref(), Some("a/.../b/c"));
        for bad in ["../other/k", "a/./b", "a\\..\\b", ".."] {
            assert_eq!(s3_key(bad), None, "{bad}");
        }
    }

    #[test]
    fn s3_urls_are_path_style_with_v1_encoding() {
        let bucket = Bucket::new(
            "http://s3:8333".parse().expect("url"),
            UrlStyle::Path,
            "images",
            "auto",
        )
        .expect("bucket");
        let url = bucket.object_url("h-a/b c,d%e?f#g/width_1.webp");
        assert_eq!(
            url.as_str(),
            "http://s3:8333/images/h-a/b%20c%2Cd%25e%3Ff%23g/width_1.webp"
        );
    }

    #[tokio::test]
    async fn uploads_are_bounded_in_bytes_and_skipping_one_keeps_the_image() {
        // Accepts connections and never answers them.
        let s3 = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = s3.local_addr().expect("address").port().to_string();
        let dir = crate::test_dir("uploads");
        let config = test_config(&[
            ("S3_ENDPOINT", "127.0.0.1"),
            ("S3_PORT", &port),
            ("S3_USE_SSL", "false"),
            ("S3_BUCKET", "b"),
            ("S3_ACCESS_KEY", "a"),
            ("S3_SECRET_KEY", "s"),
        ]);
        let kv = Kv::open(&dir.join("kv.db"), config.kv_max_bytes).expect("kv");
        let cache = Cache::new(Arc::new(kv), &config).expect("cache");
        let source = Source {
            id: "a".to_owned(),
            location: Location::Http("http://origin/a".to_owned()),
        };
        let all = cache.uploads.available_permits();
        let put = |key| cache.put(&source, key, "webp", vec![1; 2 << 20].into());
        put("first").await.expect("put");
        assert_eq!(cache.uploads.available_permits(), all - 2);
        let rest = u32::try_from(all - 3).expect("fits");
        let _held = cache
            .uploads
            .clone()
            .try_acquire_many_owned(rest)
            .expect("free");
        put("second").await.expect("put");
        assert_eq!(
            cache.uploads.available_permits(),
            1,
            "no room, not uploaded"
        );
        assert!(cache.get(&source, "second", "webp").await.is_some());
    }
}
