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
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;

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

/// Responses already hold as many cached bytes as they may.
#[derive(Debug)]
pub struct Full;

/// Bytes of cached bodies that responses still hold, in KiB. Each response has its own copy
/// until its client has read it, however slowly.
struct Bodies {
    free: Arc<Semaphore>,
    kib: u32,
}

impl Bodies {
    fn new(bytes: u64) -> Self {
        let kib = u32::try_from(bytes / 1024).unwrap_or(u32::MAX);
        Self {
            free: Arc::new(Semaphore::new(kib as usize)),
            kib,
        }
    }

    /// A body larger than the whole budget is still served, alone.
    fn reserve(&self, len: u64) -> Result<OwnedSemaphorePermit, Full> {
        let kib = u32::try_from(len.div_ceil(1024)).unwrap_or(u32::MAX);
        self.free
            .clone()
            .try_acquire_many_owned(kib.min(self.kib))
            .map_err(|_| Full)
    }
}

struct Held {
    body: Bytes,
    _permit: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for Held {
    fn as_ref(&self) -> &[u8] {
        &self.body
    }
}

/// `body`, giving `permit` back when its last clone is dropped.
fn held(body: Bytes, permit: OwnedSemaphorePermit) -> Bytes {
    Bytes::from_owner(Held {
        body,
        _permit: permit,
    })
}

pub struct Cache {
    kv: Arc<Kv>,
    bodies: Bodies,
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
            // A sixteenth of the memory limit.
            bodies: Bodies::new(jobs::memory_budget() / 8),
            kv,
            local_dir: PathBuf::from(&config.local_cache_dir),
            // Entries above half the budget stay out, so one transform can't flush the rest.
            hot_max_bytes: config.kv_max_bytes / 2,
            s3: S3::new(&config.s3)?.map(Arc::new),
        })
    }

    pub async fn get(
        &self,
        source: &Source,
        key: &str,
        format: &str,
    ) -> Result<Option<Entry>, Full> {
        let name = format!("{key}.{format}");
        let source_mtime_ms = source.mtime_ms();
        if let Some(hot) = self.kv.get(&name) {
            let stale = source_mtime_ms
                .zip(hot.last_modified_ms)
                .is_some_and(|(source, cached)| source > cached);
            if !stale {
                let permit = self.bodies.reserve(hot.value.len() as u64)?;
                return Ok(Some(Entry {
                    body: held(hot.value.into(), permit),
                    etag: hot.etag.unwrap_or_default(),
                    last_modified_ms: hot.last_modified_ms.unwrap_or(0),
                }));
            }
        }
        let found = match (&source.location, &self.s3) {
            (Location::Fs { .. }, _) => {
                local_get(&self.local_dir, &name, source_mtime_ms, &self.bodies).await?
            }
            (Location::Http(_), Some(s3)) => s3.get(&name, &self.bodies).await?,
            (Location::Http(_), None) => None,
        };
        if let Some(found) = &found {
            // Not awaited: the answer does not wait for the commit. The body keeps its permit
            // until then, which bounds the commits that wait.
            let (body, etag) = (found.body.clone(), found.etag.clone());
            self.hot_put(name, body, etag, found.last_modified_ms);
        }
        Ok(found)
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
        if let Some(stored) = self.hot_put(name.clone(), bytes.clone(), etag, now) {
            // A panic in it has been reported by the panic hook.
            let _ = stored.await;
        }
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

    /// Takes every byte that responses may hold.
    #[cfg(test)]
    pub fn hold_bodies(&self) -> OwnedSemaphorePermit {
        self.bodies.reserve(u64::MAX).expect("nothing is held")
    }

    /// Waits for the uploads under way.
    pub async fn flush(&self) {
        let _ = self.uploads.acquire_many(self.upload_mib).await;
    }

    /// Stores in the hot tier off the async threads, as the commit blocks. `None` for a body too
    /// large for it.
    fn hot_put(
        &self,
        name: String,
        bytes: Bytes,
        etag: String,
        last_modified_ms: i64,
    ) -> Option<JoinHandle<()>> {
        if bytes.len() as u64 > self.hot_max_bytes {
            return None;
        }
        let kv = self.kv.clone();
        Some(tokio::task::spawn_blocking(move || {
            kv.set(&name, &bytes, None, Some(&etag), Some(last_modified_ms));
        }))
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

async fn local_get(
    dir: &Path,
    name: &str,
    source_mtime_ms: Option<i64>,
    bodies: &Bodies,
) -> Result<Option<Entry>, Full> {
    let Some(path) = local_path(dir, name) else {
        return Ok(None);
    };
    let Ok(metadata) = tokio::fs::metadata(&path).await else {
        return Ok(None);
    };
    // JavaScript's `Stats.mtimeMs`, which v1 put in the etag.
    let modified = metadata.modified().ok();
    let Some(since) = modified.and_then(|m| m.duration_since(UNIX_EPOCH).ok()) else {
        return Ok(None);
    };
    let mtime_ms = (since.as_secs() * 1000) as f64 + f64::from(since.subsec_nanos()) / 1e6;
    if source_mtime_ms.is_some_and(|source| source as f64 > mtime_ms) {
        tracing::debug!(target: "cache:local", "stale: {name:?}");
        return Ok(None);
    }
    // Before the read, so that refused requests allocate nothing.
    let permit = bodies.reserve(metadata.len())?;
    let Ok(body) = tokio::fs::read(&path).await else {
        return Ok(None);
    };
    Ok(Some(Entry {
        etag: format!("\"{}-{mtime_ms}\"", body.len()),
        body: held(body.into(), permit),
        last_modified_ms: mtime_ms as i64,
    }))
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
            tracing::warn!(target: "cache:s3", "S3 cache misconfigured: bucket \"{}\" set but accessKey/secretKey missing, every put/get will fail (set S3_ACCESS_KEY and S3_SECRET_KEY, or their S3_*_ID/AWS_* forms)", config.bucket);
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
            credentials: match &config.session_token {
                Some(token) => Credentials::new_with_token(
                    config.access_key.clone(),
                    config.secret_key.clone(),
                    token.clone(),
                ),
                None => Credentials::new(config.access_key.clone(), config.secret_key.clone()),
            },
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            lookups: Semaphore::new(MAX_S3_LOOKUPS),
        }))
    }

    /// Any failure is a miss.
    async fn get(&self, name: &str, bodies: &Bodies) -> Result<Option<Entry>, Full> {
        let Some(key) = s3_key(name) else {
            return Ok(None);
        };
        let Ok(_lookup) = self.lookups.try_acquire() else {
            return Ok(None);
        };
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
                return Ok(None);
            }
            Err(e) => {
                tracing::debug!(target: "cache:s3", "get failed, treated as miss: {name:?}: {}", e.without_url());
                return Ok(None);
            }
        };
        let header = |h| reply.headers().get(h).and_then(|v| v.to_str().ok());
        let etag = header(ETAG).unwrap_or_default().to_owned();
        let last_modified_ms = header(LAST_MODIFIED)
            .and_then(|v| httpdate::parse_http_date(v).ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));
        let announced = reply.content_length();
        let reserved = announced.map(|len| bodies.reserve(len)).transpose()?;
        let Ok(body) = reply.bytes().await else {
            return Ok(None);
        };
        let permit = match reserved {
            Some(permit) => permit,
            None => bodies.reserve(body.len() as u64)?,
        };
        Ok(Some(Entry {
            body: held(body, permit),
            etag,
            last_modified_ms,
        }))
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
        let bodies = Bodies::new(1024);
        let get = |name, mtime| local_get(&dir, name, mtime, &bodies);
        let entry = get("a/_.webp", Some(1)).await.expect("room").expect("hit");
        assert_eq!(&entry.body[..], b"12345");
        assert!(entry.etag.starts_with("\"5-") && entry.etag.ends_with('"'));
        // The one KiB of budget is taken until that body is dropped.
        assert!(get("a/_.webp", Some(1)).await.is_err());
        drop(entry);
        assert!(get("a/_.webp", Some(1)).await.is_ok());
        assert!(
            get("a/_.webp", Some(i64::MAX))
                .await
                .expect("room")
                .is_none()
        );
        assert!(get("missing", None).await.expect("room").is_none());
    }

    #[tokio::test]
    async fn an_unread_response_holds_its_share_of_the_body_budget() {
        let dir = crate::test_dir("bodies");
        let config = test_config(&[("KV_MAX_BYTES", "80000000")]);
        let kv = Kv::open(&dir.join("kv.db"), config.kv_max_bytes).expect("kv");
        let mut cache = Cache::new(Arc::new(kv), &config).expect("cache");
        cache.bodies = Bodies::new(40 << 20);
        let source = Source {
            id: "a".to_owned(),
            location: Location::Http("http://origin/a".to_owned()),
        };
        // More than the socket buffers hold.
        cache
            .put(&source, "k", "webp", vec![1; 32 << 20].into())
            .await
            .expect("put");
        let get = || cache.get(&source, "k", "webp");
        let body = get().await.expect("room").expect("hit").body;

        // A real connection: this also pins that hyper keeps the body, not a copy of it.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("address");
        let mut client = tokio::net::TcpStream::connect(address)
            .await
            .expect("connect");
        client
            .write_all(b"GET / HTTP/1.1\r\nhost: a\r\n\r\n")
            .await
            .expect("request");
        let (stream, _) = listener.accept().await.expect("accept");
        let body = std::sync::Mutex::new(Some(body));
        let service = hyper::service::service_fn(move |_| {
            let body = body.lock().expect("lock").take().unwrap_or_default();
            let response = axum::http::Response::new(axum::body::Body::from(body));
            std::future::ready(Ok::<_, std::convert::Infallible>(response))
        });
        let server = tokio::spawn(
            hyper::server::conn::http1::Builder::new()
                .serve_connection(hyper_util::rt::TokioIo::new(stream), service),
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(get().await.is_err(), "the stalled response holds 32 MiB");

        drop(client);
        let _ = server.await.expect("server");
        assert!(get().await.expect("room").is_some());
    }

    #[test]
    fn a_body_over_the_whole_budget_is_served_alone() {
        let bodies = Bodies::new(1024);
        let big = bodies.reserve(1 << 20).expect("alone");
        assert!(bodies.reserve(1).is_err());
        drop(big);
        assert!(bodies.reserve(1).is_ok());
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
    fn s3_signed_urls_carry_the_session_token() {
        let signed = |vars: &[(&str, &str)]| {
            let mut all = vec![
                ("S3_BUCKET", "b"),
                ("S3_ACCESS_KEY", "a"),
                ("S3_SECRET_KEY", "s"),
            ];
            all.extend_from_slice(vars);
            let s3 = S3::new(&test_config(&all).s3).expect("client").expect("s3");
            let url = s3.bucket.get_object(Some(&s3.credentials), "k");
            url.sign(Duration::from_secs(60)).to_string()
        };
        assert!(!signed(&[]).contains("X-Amz-Security-Token"));
        let aws = signed(&[("AWS_SESSION_TOKEN", "from-aws")]);
        assert!(aws.contains("X-Amz-Security-Token=from-aws"), "{aws}");
        let both = signed(&[
            ("AWS_SESSION_TOKEN", "from-aws"),
            ("S3_SESSION_TOKEN", "from-s3"),
        ]);
        assert!(both.contains("X-Amz-Security-Token=from-s3"), "{both}");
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
        let hit = cache.get(&source, "second", "webp").await;
        assert!(hit.expect("room").is_some());
    }
}
