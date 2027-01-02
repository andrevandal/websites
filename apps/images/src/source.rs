//! Turns the source part of a request path into a validated `Source`, and reads it.

use std::ops::Deref;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use axum::http::StatusCode;
use reqwest::redirect;
use tokio::io::AsyncReadExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;

use crate::config::Config;
use crate::jobs;

const FETCH_MAX_BYTES: usize = 64 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
const MIB: usize = 1024 * 1024;
// The most source bytes held in memory at once, over all fetches and file reads.
const MAX_BUDGET_MIB: usize = 256;

/// A quarter of the memory limit, which is half of the decoded budget. Never less than one
/// largest source, which would otherwise wait for ever.
fn budget_mib(decoded_budget: u64) -> usize {
    usize::try_from(decoded_budget / 2 / MIB as u64)
        .unwrap_or(MAX_BUDGET_MIB)
        .clamp(FETCH_MAX_BYTES / MIB, MAX_BUDGET_MIB)
}

#[derive(Debug, PartialEq)]
pub enum Location {
    /// The serialized URL, so the fetch reads the same host the allowlist checked.
    Http(String),
    Fs {
        path: PathBuf,
        mtime_ms: i64,
    },
}

#[derive(Debug)]
pub struct Source {
    pub id: String,
    pub location: Location,
}

impl Source {
    /// What names the source in a cache key. For HTTP that is the URL as fetched, so no spelling
    /// of a request can store one image under the key of another.
    pub fn key_id(&self) -> &str {
        match &self.location {
            Location::Http(url) => url,
            Location::Fs { .. } => &self.id,
        }
    }

    pub fn mtime_ms(&self) -> Option<i64> {
        match self.location {
            Location::Http(_) => None,
            Location::Fs { mtime_ms, .. } => Some(mtime_ms),
        }
    }
}

/// A rejected source. `redirect_to` is set only for a well-formed URL off the allowlist.
#[derive(Debug)]
pub struct SourceError {
    pub status: StatusCode,
    pub message: String,
    pub redirect_to: Option<String>,
}

fn not_found(message: &str) -> SourceError {
    SourceError {
        status: StatusCode::NOT_FOUND,
        message: message.to_owned(),
        redirect_to: None,
    }
}

fn is_allowed_domain(host: &str, domains: &[String]) -> bool {
    domains.iter().any(|d| match d.strip_prefix('*') {
        Some(suffix) => host.ends_with(suffix),
        None => host == d,
    })
}

pub async fn resolve(raw: String, config: &Config) -> Result<Source, SourceError> {
    if raw.contains('\0') {
        return Err(not_found("not found"));
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        let location = resolve_http(&raw, &config.http_domains)?;
        return Ok(Source { id: raw, location });
    }
    // Symlink resolution and stats block, and `FS_DIR` may sit on a slow mount.
    let fs_dir = config.fs_dir.clone();
    let (id, location) = tokio::task::spawn_blocking(move || {
        let location = resolve_fs(&raw, &fs_dir);
        (raw, location)
    })
    .await
    .map_err(|_| not_found("not found"))?;
    Ok(Source {
        id,
        location: location?,
    })
}

fn resolve_http(raw: &str, domains: &[String]) -> Result<Location, SourceError> {
    let bad = |message: String, redirect_to| SourceError {
        status: StatusCode::BAD_REQUEST,
        message,
        redirect_to,
    };
    let url = url::Url::parse(raw).map_err(|_| bad(format!("invalid url: {raw}"), None))?;
    let host = url.host_str().unwrap_or_default();
    if !is_allowed_domain(host, domains) {
        return Err(bad(
            format!("domain not allowed: {host}"),
            Some(url.as_str().to_owned()),
        ));
    }
    Ok(Location::Http(url.into()))
}

// Resolves `.` and `..` in the text, as v1's `path.resolve` did, before any symlink is followed.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

fn resolve_fs(raw: &str, fs_dir: &str) -> Result<Location, SourceError> {
    let Some(root) = std::fs::canonicalize(fs_dir).ok().filter(|r| r.is_dir()) else {
        tracing::warn!(target: "source", "fs source disabled: directory not found: {fs_dir} (set FS_DIR or create it to enable local filesystem sources)");
        return Err(not_found("fs source disabled: directory not found"));
    };
    // `canonicalize` follows symlinks, so a link pointing outside the root is caught too.
    let real =
        std::fs::canonicalize(normalize(&root.join(raw))).map_err(|_| not_found("not found"))?;
    if real == root || !real.starts_with(&root) {
        tracing::debug!(target: "source", "fs source rejected: path traversal: {raw:?}");
        return Err(not_found("not found"));
    }
    let meta = std::fs::metadata(&real).map_err(|_| not_found("not found"))?;
    if !meta.is_file() {
        return Err(not_found("not found"));
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
    Ok(Location::Fs {
        path: real,
        mtime_ms: mtime.map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX)),
    })
}

/// Source bytes together with their share of the memory budget, freed on drop.
#[derive(Debug)]
pub struct Payload {
    bytes: Vec<u8>,
    _share: OwnedSemaphorePermit,
}

impl Deref for Payload {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        &self.bytes
    }
}

/// Reads source images: outbound HTTP (redirects followed, non-2xx is a failure) and files.
pub struct Fetcher {
    client: reqwest::Client,
    budget: Arc<Semaphore>,
}

impl Fetcher {
    pub fn new(http_domains: Vec<String>) -> Result<Self, reqwest::Error> {
        let limit = redirect::Policy::limited(5);
        // Every hop, or a redirect on an allowed host could send the fetch to an internal address.
        let allowed = redirect::Policy::custom(move |attempt| {
            let host = attempt.url().host_str().unwrap_or_default();
            if is_allowed_domain(host, &http_domains) {
                limit.redirect(attempt)
            } else {
                let refused = format!("redirect to a domain not allowed: {host}");
                attempt.error(refused)
            }
        });
        let client = reqwest::Client::builder()
            // Some origins and firewalls refuse a request without one.
            .user_agent("websites-images")
            .redirect(allowed)
            .build()?;
        Ok(Self {
            client,
            budget: Arc::new(Semaphore::new(budget_mib(jobs::memory_budget()))),
        })
    }

    // Waits until `len` bytes fit in the budget.
    async fn reserve(&self, len: usize) -> Result<OwnedSemaphorePermit, String> {
        let mib = u32::try_from(len.div_ceil(MIB).max(1)).map_err(|e| e.to_string())?;
        self.budget
            .clone()
            .acquire_many_owned(mib)
            .await
            .map_err(|e| e.to_string())
    }

    async fn get(&self, url: &str) -> Result<Payload, String> {
        // reqwest leaves the cause, such as a refused redirect, out of its message.
        let failed = |e: reqwest::Error| match std::error::Error::source(&e) {
            Some(cause) => format!("fetch failed: {e}: {cause}"),
            None => format!("fetch failed: {e}"),
        };
        let too_slow = |_| format!("fetch failed: timed out: {url}");
        let started = Instant::now();
        let mut reply = timeout(FETCH_TIMEOUT, self.client.get(url).send())
            .await
            .map_err(too_slow)?
            .map_err(failed)?;
        // The wait for the budget below is ours, so it does not count against the origin.
        let left = FETCH_TIMEOUT.saturating_sub(started.elapsed());
        let status = reply.status();
        if !status.is_success() {
            return Err(format!("fetch failed: {} {url}", status.as_u16()));
        }
        let too_big = || format!("fetch failed: body over {FETCH_MAX_BYTES} bytes: {url}");
        let announced = reply
            .content_length()
            .map(|n| usize::try_from(n).unwrap_or(usize::MAX));
        if announced.is_some_and(|n| n > FETCH_MAX_BYTES) {
            return Err(too_big());
        }
        // Reserved only now, so an origin that never answers holds nothing.
        let mut share = self.reserve(announced.unwrap_or(FETCH_MAX_BYTES)).await?;
        let body = async {
            let mut body = Vec::with_capacity(announced.unwrap_or(0));
            while let Some(chunk) = reply.chunk().await.map_err(failed)? {
                if body.len() + chunk.len() > FETCH_MAX_BYTES {
                    return Err(too_big());
                }
                body.extend_from_slice(&chunk);
            }
            Ok(body)
        };
        let mut bytes = timeout(left, body).await.map_err(too_slow)??;
        // A body of unknown length reserved the most it could be: hand back what it did not use,
        // which the wait for decoded memory would otherwise keep from every other fetch.
        bytes.shrink_to_fit();
        let unused = share
            .num_permits()
            .saturating_sub(bytes.len().div_ceil(MIB).max(1));
        drop(share.split(unused));
        Ok(Payload {
            bytes,
            _share: share,
        })
    }

    async fn read_file(&self, path: &Path) -> Result<Payload, String> {
        let failed = |e: std::io::Error| format!("cannot read {}: {e}", path.display());
        let mut file = tokio::fs::File::open(path).await.map_err(failed)?;
        let len = file.metadata().await.map_err(failed)?.len();
        let len = usize::try_from(len)
            .ok()
            .filter(|&n| n <= FETCH_MAX_BYTES)
            .ok_or_else(|| {
                format!(
                    "cannot read {}: over {FETCH_MAX_BYTES} bytes",
                    path.display()
                )
            })?;
        let share = self.reserve(len).await?;
        let mut bytes = vec![0; len];
        file.read_exact(&mut bytes).await.map_err(failed)?;
        Ok(Payload {
            bytes,
            _share: share,
        })
    }

    /// The bytes of a source that `resolve` accepted.
    pub async fn read(&self, source: &Source) -> Result<Payload, String> {
        match &source.location {
            Location::Http(url) => self.get(url).await,
            Location::Fs { path, .. } => self.read_file(path).await,
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::config::test_config;
    use std::sync::Mutex;
    use tokio::io::AsyncWriteExt;

    /// An origin on 127.0.0.1: `answer` gives the raw response to a path, sent after `delay`.
    /// Returns its port and the request heads it saw.
    pub(crate) async fn origin(
        delay: Duration,
        answer: impl Fn(&str, u16) -> String + Send + 'static,
    ) -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("address").port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let heads = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    if stream.read_exact(&mut byte).await.is_err() {
                        break;
                    }
                    head.push(byte[0]);
                }
                let head = String::from_utf8_lossy(&head).into_owned();
                let path = head.split(' ').nth(1).unwrap_or_default().to_owned();
                heads.lock().expect("heads").push(head);
                tokio::time::sleep(delay).await;
                let reply = answer(&path, port);
                let _ = stream.write_all(reply.as_bytes()).await;
            }
        });
        (port, seen)
    }

    const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nimg";

    fn moved(to: String) -> String {
        format!(
            "HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
    }

    fn fetcher() -> Fetcher {
        Fetcher::new(vec!["127.0.0.1".into()]).expect("client")
    }

    #[tokio::test]
    async fn every_redirect_hop_stays_in_the_allowlist() {
        let (port, seen) = origin(Duration::ZERO, |path, port| match path {
            "/in" => moved("/image".into()),
            // The same server under a name the allowlist lacks.
            "/out" => moved(format!("http://localhost:{port}/secret")),
            "/later" => moved("/out".into()),
            _ => OK.into(),
        })
        .await;
        let fetcher = fetcher();
        let get = |path: &str| format!("http://127.0.0.1:{port}{path}");
        assert_eq!(&*fetcher.get(&get("/in")).await.expect("followed"), b"img");
        for path in ["/out", "/later"] {
            let error = fetcher.get(&get(path)).await.expect_err(path);
            assert!(error.contains("fetch failed"), "{error}");
            // The operator has to learn which host to allow.
            assert!(error.contains("not allowed: localhost"), "{error}");
        }
        let seen = seen.lock().expect("heads");
        assert!(
            !seen.iter().any(|head| head.contains("/secret")),
            "{seen:?}"
        );
    }

    #[tokio::test]
    async fn source_requests_name_their_client() {
        let (port, seen) = origin(Duration::ZERO, |_, _| OK.into()).await;
        fetcher()
            .get(&format!("http://127.0.0.1:{port}/a"))
            .await
            .expect("fetched");
        let head = seen.lock().expect("heads")[0].to_ascii_lowercase();
        assert!(
            head.contains("\r\nuser-agent: websites-images\r\n"),
            "{head}"
        );
    }

    #[tokio::test]
    async fn an_unannounced_body_keeps_only_its_own_share() {
        let (port, _) = origin(Duration::ZERO, |_, _| {
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nimg\r\n0\r\n\r\n"
                .into()
        })
        .await;
        let fetcher = fetcher();
        let full = fetcher.budget.available_permits();
        let payload = fetcher
            .get(&format!("http://127.0.0.1:{port}/a"))
            .await
            .expect("fetched");
        assert_eq!(&*payload, b"img");
        assert_eq!(fetcher.budget.available_permits(), full - 1);
    }

    #[tokio::test]
    async fn cache_keys_name_the_url_that_is_fetched() {
        let config = test_config(&[("HTTP_DOMAINS", "img.example.com,img.other.org")]);
        let key = |raw: &str| {
            let config = &config;
            let raw = raw.to_owned();
            async move {
                let source = resolve(raw, config).await.expect("allowed");
                crate::riapi::source_key(source.key_id())
            }
        };
        let honest = key("https://img.example.com/p/f.jpg").await;
        for other in [
            "https://img.example.com\\other\\b.jpg?/p/f.jpg",
            "https://img.example.com?/p/f.jpg",
            "https://img.example.com#/p/f.jpg",
            "https://img.x.y@img.other.org/p/f.jpg",
            "https://img.other.org/p/f.jpg",
        ] {
            assert_ne!(key(other).await, honest, "{other}");
        }
        assert_eq!(key("https://IMG.example.com:443/p/f.jpg").await, honest);
    }

    #[tokio::test]
    async fn file_bytes_hold_their_share_and_oversize_files_are_refused() {
        let dir = crate::test_dir("budget");
        let fetcher = Fetcher::new(Vec::new()).expect("client");
        let full = fetcher.budget.available_permits();
        let small = dir.join("small");
        std::fs::write(&small, vec![7; MIB + 1]).expect("write");
        let payload = fetcher.read_file(&small).await.expect("read");
        assert_eq!(payload.len(), MIB + 1);
        assert_eq!(fetcher.budget.available_permits(), full - 2);
        drop(payload);
        assert_eq!(fetcher.budget.available_permits(), full);
        let big = dir.join("big");
        let sparse = std::fs::File::create(&big).expect("create");
        sparse.set_len(FETCH_MAX_BYTES as u64 + 1).expect("grow");
        let error = fetcher.read_file(&big).await.expect_err("too big");
        assert!(error.contains("over"), "{error}");
        assert_eq!(fetcher.budget.available_permits(), full);
    }

    #[test]
    fn the_source_budget_is_a_quarter_of_the_limit_within_bounds() {
        let mib = MIB as u64;
        // `memory_budget` is half of the limit.
        for (limit, want) in [(128, 64), (256, 64), (512, 128), (1024, 256), (8192, 256)] {
            assert_eq!(budget_mib(limit / 2 * mib), want, "{limit} MiB");
        }
    }

    #[tokio::test]
    async fn http_sources_follow_the_allowlist() {
        let config = test_config(&[("HTTP_DOMAINS", "example.com,*.cdn.example.com")]);
        let ok = resolve("https://EXAMPLE.com/a b.jpg".into(), &config)
            .await
            .expect("allowed");
        assert_eq!(ok.id, "https://EXAMPLE.com/a b.jpg");
        assert_eq!(
            ok.location,
            Location::Http("https://example.com/a%20b.jpg".into())
        );
        assert!(
            resolve("http://x.cdn.example.com/i.png".into(), &config)
                .await
                .is_ok()
        );
        for (raw, message) in [
            (
                "http://cdn.example.com/a",
                "domain not allowed: cdn.example.com",
            ),
            (
                "http://example.com@evil.com/",
                "domain not allowed: evil.com",
            ),
            ("http://[bad", "invalid url: http://[bad"),
        ] {
            let error = resolve(raw.into(), &config).await.expect_err(raw);
            assert_eq!(
                (error.status.as_u16(), error.message.as_str()),
                (400, message)
            );
        }
        let error = resolve("https://no.com/x".into(), &config)
            .await
            .expect_err("denied");
        assert_eq!(error.redirect_to.as_deref(), Some("https://no.com/x"));
    }

    #[test]
    fn fs_sources_stay_inside_the_root() {
        let dir = crate::test_dir("source");
        let root = dir.join("images");
        std::fs::create_dir_all(root.join("sub")).expect("mkdir");
        std::fs::write(root.join("sub/a.jpg"), "jpg").expect("write");
        std::fs::write(dir.join("secret"), "s").expect("write");
        std::os::unix::fs::symlink(dir.join("secret"), root.join("leak")).expect("link");
        std::os::unix::fs::symlink(&dir, root.join("up")).expect("link");
        std::os::unix::fs::symlink(root.join("sub/a.jpg"), root.join("inside")).expect("link");
        let config = test_config(&[("FS_DIR", root.to_str().expect("utf8"))]);
        let path = |raw: &str| match resolve_fs(raw, &config.fs_dir) {
            Ok(Location::Fs { path, mtime_ms }) => {
                assert!(mtime_ms > 0);
                Some(path)
            }
            _ => None,
        };
        let found = path("sub/a.jpg").expect("found");
        assert_eq!(path("inside"), Some(found.clone()));
        assert_eq!(path(found.to_str().expect("utf8")), Some(found));
        for raw in [
            "../secret",
            "../../../etc/passwd",
            "/etc/passwd",
            "leak",
            "up/secret",
            "sub",
            "",
            ".",
            "nope.jpg",
            "sub/a.jpg\0x",
        ] {
            assert_eq!(path(raw), None, "{raw:?}");
        }
        let absent = test_config(&[("FS_DIR", "/nonexistent")]);
        let error = resolve_fs("a.jpg", &absent.fs_dir).expect_err("disabled");
        assert_eq!(error.message, "fs source disabled: directory not found");
    }
}
