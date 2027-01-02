//! The HTTP surface: routing, the gate in front of images, and the image handler.

use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Extension;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::header::{
    ACCEPT, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH,
    LAST_MODIFIED, LOCATION, RETRY_AFTER, VARY,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, Semaphore};
use tokio_util::io::ReaderStream;

use crate::cache::{Cache, Entry};
use crate::config::Config;
use crate::jobs::{self, Cpu, Job, Jobs};
use crate::kv::Kv;
use crate::riapi::{self, format_name};
use crate::security::{self, RATE_LIMIT_BODY};
use crate::source::{self, Fetcher, Location, Payload, Source};
use crate::transform;

const HOME: &str = "\n  <html>\n    <head>\n      <meta charset=\"UTF-8\" />\n      <title>websites Images</title>\n      <meta name=\"description\" content=\"Optimizing images on-the-fly, RIAPI-compliant\" />\n    </head>\n    <body>\n      <h1>Hello world!</h1>\n    </body>\n  </html>\n";
const TEXT: &str = "text/plain; charset=UTF-8";
// Placeholders waiting on an origin or a transform at once, so a hanging origin cannot pile up.
const MAX_WAITING_REQUESTS: usize = 64;
// Each deep probe fetches and decodes a real image, so its answer is reused for a while.
const DEEP_HEALTH_TTL: Duration = Duration::from_secs(15);

/// The socket address a connection came from, IPv4-mapped addresses unmapped.
#[derive(Clone, Copy)]
pub struct Peer(pub IpAddr);

#[derive(Clone, Copy)]
struct DeepResult {
    at: Instant,
    proxy_ok: bool,
    image_ok: Option<bool>,
}

pub struct App {
    pub config: Config,
    pub jobs: Arc<Jobs>,
    kv: Arc<Kv>,
    cache: Arc<Cache>,
    fetcher: Arc<Fetcher>,
    cpu: Cpu,
    waiting: Semaphore,
    deep: Mutex<Option<DeepResult>>,
}

impl App {
    /// Waits for the S3 uploads under way.
    pub async fn flush(&self) {
        self.cache.flush().await;
    }

    pub fn new(config: Config) -> Result<Self, String> {
        let kv = Arc::new(
            Kv::open(config.kv_path.as_ref(), config.kv_max_bytes)
                .map_err(|e| format!("cannot open {}: {e}", config.kv_path))?,
        );
        let client = |e: reqwest::Error| format!("cannot build the HTTP client: {e}");
        Ok(Self {
            cache: Arc::new(Cache::new(kv.clone(), &config).map_err(client)?),
            fetcher: Arc::new(Fetcher::new().map_err(client)?),
            jobs: Arc::new(Jobs::new(config.max_concurrent)),
            cpu: Cpu::new(config.max_concurrent, jobs::memory_budget()),
            waiting: Semaphore::new(MAX_WAITING_REQUESTS),
            deep: Mutex::new(None),
            kv,
            config,
        })
    }
}

fn reply(status: StatusCode, content_type: &str, body: impl Into<Body>) -> Response {
    let mut response = Response::new(body.into());
    *response.status_mut() = status;
    set(&mut response, CONTENT_TYPE, content_type);
    response
}

fn set(response: &mut Response, name: HeaderName, value: &str) {
    // Only an origin-controlled etag could be invalid; the header is then left out.
    if let Ok(value) = HeaderValue::from_str(value) {
        response.headers_mut().insert(name, value);
    }
}

fn json(status: StatusCode, body: String) -> Response {
    reply(status, "application/json", body)
}

fn error(status: StatusCode, message: &str) -> Response {
    let message = serde_json::Value::from(message);
    json(
        status,
        format!("{{\"status\":{},\"error\":{message}}}", status.as_u16()),
    )
}

fn internal_error() -> Response {
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
}

fn busy() -> Response {
    let mut response = error(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable");
    set(&mut response, RETRY_AFTER, "5");
    response
}

fn redirect(location: &str) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::TEMPORARY_REDIRECT;
    set(&mut response, LOCATION, location);
    response
}

fn header(headers: &HeaderMap, name: impl axum::http::header::AsHeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

fn http_date(ms: i64) -> String {
    // The formatter panics past year 9999.
    let ms = ms.clamp(0, 253_402_300_799_000).unsigned_abs();
    httpdate::fmt_http_date(UNIX_EPOCH + Duration::from_millis(ms))
}

fn is_not_modified(headers: &HeaderMap, etag: &str, last_modified_ms: i64) -> bool {
    if header(headers, IF_NONE_MATCH).is_some_and(|tag| !tag.is_empty() && tag == etag) {
        return true;
    }
    header(headers, IF_MODIFIED_SINCE)
        .and_then(|v| httpdate::parse_http_date(v).ok())
        .and_then(|since: SystemTime| since.duration_since(UNIX_EPOCH).ok())
        .is_some_and(|since| {
            since.as_millis() >= u128::from(last_modified_ms.max(0).unsigned_abs())
        })
}

fn cached_response(
    entry: Entry,
    content_type: &str,
    max_age: u64,
    headers: &HeaderMap,
) -> Response {
    let mut response = if is_not_modified(headers, &entry.etag, entry.last_modified_ms) {
        reply(StatusCode::NOT_MODIFIED, content_type, Body::empty())
    } else {
        reply(StatusCode::OK, content_type, entry.body)
    };
    set(&mut response, ETAG, &entry.etag);
    set(
        &mut response,
        LAST_MODIFIED,
        &http_date(entry.last_modified_ms),
    );
    set(
        &mut response,
        CACHE_CONTROL,
        &format!("public, max-age={max_age}, s-maxage={max_age}"),
    );
    response
}

fn healthy(app: &App) -> Response {
    if security::proxy_banned(&app.kv, &app.config) {
        json(
            StatusCode::SERVICE_UNAVAILABLE,
            r#"{"status":"degraded","reason":"proxy-banned"}"#.into(),
        )
    } else {
        json(StatusCode::OK, r#"{"status":"ok"}"#.into())
    }
}

async fn make_placeholder(app: &App, bytes: Payload) -> Result<Vec<u8>, String> {
    let weight = transform::placeholder_weight(&bytes);
    let memory = app.cpu.reserve(weight).await?;
    app.cpu
        .run(memory, move || transform::placeholder(&bytes))
        .await
}

async fn health_image_ok(app: &App) -> bool {
    let checked = async {
        let source = source::resolve(app.config.health_image_url.clone(), &app.config)
            .await
            .map_err(|e| e.message)?;
        if !matches!(source.location, Location::Http(_)) {
            return Err("not an http source".to_owned());
        }
        let bytes = app.fetcher.read(&source).await?;
        make_placeholder(app, bytes).await
    }
    .await;
    match checked {
        Ok(png) => !png.is_empty(),
        Err(reason) => {
            tracing::error!(target: "http", "health image failed: {reason}");
            false
        }
    }
}

async fn deep_healthy(app: &App) -> Response {
    // Held across the check, so parallel probes share one result.
    let mut last = app.deep.lock().await;
    let result = match last.filter(|r| r.at.elapsed() < DEEP_HEALTH_TTL) {
        Some(result) => result,
        None => {
            let proxy_ok = !security::proxy_banned(&app.kv, &app.config);
            let image_ok = if app.config.health_image_url.is_empty() {
                None
            } else {
                Some(health_image_ok(app).await)
            };
            let fresh = DeepResult {
                at: Instant::now(),
                proxy_ok,
                image_ok,
            };
            *last = Some(fresh);
            fresh
        }
    };
    drop(last);
    let ok = result.proxy_ok && result.image_ok.unwrap_or(true);
    let (code, status) = if ok {
        (StatusCode::OK, "ok")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "degraded")
    };
    let proxy = if result.proxy_ok { "ok" } else { "banned" };
    let image = match result.image_ok {
        None => "skipped",
        Some(true) => "ok",
        Some(false) => "failed",
    };
    json(
        code,
        format!(r#"{{"status":"{status}","checks":{{"proxy":"{proxy}","image":"{image}"}}}}"#),
    )
}

async fn favicon() -> Response {
    match tokio::fs::read("public/favicon.ico").await {
        Ok(icon) => reply(StatusCode::OK, "image/x-icon", icon),
        Err(_) => error(StatusCode::NOT_FOUND, "Not Found"),
    }
}

fn is_gif_source(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    lower.ends_with(".gif") || lower.contains(".gif?") || lower.contains(".gif#")
}

async fn placeholder(app: &App, source: &Source, max_age: u64, headers: &HeaderMap) -> Response {
    let key = format!("{}/placeholder", riapi::source_key(&source.id));
    if let Some(entry) = app.cache.get(source, &key, "png").await {
        return cached_response(entry, "image/png", max_age, headers);
    }
    let Ok(_waiting) = app.waiting.try_acquire() else {
        return busy();
    };
    let computed = async {
        let bytes = app.fetcher.read(source).await?;
        let png = make_placeholder(app, bytes).await?;
        let png = Bytes::from(png);
        app.cache.put(source, &key, "png", png.clone()).await?;
        Ok::<_, String>(png)
    }
    .await;
    match computed {
        Ok(png) => reply(StatusCode::OK, "image/png", png),
        Err(reason) => {
            tracing::error!(target: "http", "placeholder failed: {key:?}: {reason}");
            internal_error()
        }
    }
}

/// The raw file of a miss, streamed so that its size costs no memory.
async fn raw_file(path: &Path) -> std::io::Result<Response> {
    let file = tokio::fs::File::open(path).await?;
    let len = file.metadata().await?.len();
    // A file that grows while it is sent must not overrun the announced length.
    let stream = ReaderStream::with_capacity(file.take(len), 64 * 1024);
    let mut response = reply(StatusCode::OK, mime_of(path), Body::from_stream(stream));
    response.headers_mut().insert(CONTENT_LENGTH, len.into());
    Ok(response)
}

fn mime_of(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    match extension.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

async fn image(app: &App, path: &str, query: &str, headers: &HeaderMap) -> Response {
    let config = &app.config;
    let parsed = match riapi::parse_request_path(path) {
        Ok(parsed) => parsed,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let source = match source::resolve(parsed.source, config).await {
        Ok(source) => source,
        Err(rejected) => {
            return match rejected.redirect_to {
                Some(url) if config.http_redirect_unallowed => redirect(&url),
                _ => error(rejected.status, &rejected.message),
            };
        }
    };
    let max_age = match source.location {
        Location::Http(_) => config.http_max_age,
        Location::Fs { .. } => config.fs_max_age,
    };
    if query
        .split('&')
        .any(|part| part.split('=').next() == Some("placeholder"))
    {
        return placeholder(app, &source, max_age, headers).await;
    }

    let mut modifiers = riapi::parse_modifiers(parsed.modifiers);
    let negotiated = modifiers.format.is_none();
    let gif_source = is_gif_source(&source.id);
    let format = riapi::resolve_format(
        modifiers.format,
        header(headers, ACCEPT),
        gif_source,
        config.avif_enabled,
    );
    modifiers.format = Some(format);
    let name = format_name(format);
    let key = riapi::cache_key(&source.id, &modifiers);
    let content_type = format!("image/{name}");

    let mut response = match app.cache.get(&source, &key, name).await {
        Some(entry) => cached_response(entry, &content_type, max_age, headers),
        None => {
            let mut raw = match &source.location {
                Location::Http(url) => redirect(url),
                Location::Fs { path, .. } => match raw_file(path).await {
                    Ok(response) => response,
                    Err(e) => {
                        tracing::error!(target: "http", "cannot read {}: {e}", path.display());
                        return internal_error();
                    }
                },
            };
            set(&mut raw, CACHE_CONTROL, "no-store");
            let job = Job {
                source,
                modifiers,
                format,
                key,
                gif_source,
            };
            app.jobs
                .enqueue(job, app.cpu.clone(), app.fetcher.clone(), app.cache.clone());
            raw
        }
    };
    if negotiated {
        set(&mut response, VARY, "Accept");
    }
    response
}

/// Bans, then the rate limit, then the probe blocklist, then the image itself.
async fn gated(app: &App, peer: IpAddr, path: &str, query: &str, headers: &HeaderMap) -> Response {
    // A proxy appends its own X-Forwarded-For line after whatever the client sent.
    let forwarded_for = headers
        .get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok());
    let ip = security::client_ip(
        peer,
        header(headers, "cf-connecting-ip"),
        forwarded_for,
        &app.config,
    );
    if security::is_banned(&app.kv, &ip) {
        return error(StatusCode::FORBIDDEN, "Forbidden");
    }
    let rate = security::rate_limit(&app.kv, &ip, &app.config);
    let mut response = if rate.limited {
        reply(StatusCode::TOO_MANY_REQUESTS, TEXT, RATE_LIMIT_BODY)
    } else if security::is_blocked_path(path) {
        security::record_strike(&app.kv, &ip, &app.config);
        error(StatusCode::NOT_FOUND, "Not Found")
    } else {
        image(app, path.strip_prefix('/').unwrap_or(path), query, headers).await
    };
    for (name, value) in rate.headers() {
        set(&mut response, HeaderName::from_static(name), &value);
    }
    response
}

/// Answers one request. Only GET and HEAD have routes, as in v1.
pub async fn handle(
    State(app): State<Arc<App>>,
    Extension(Peer(peer)): Extension<Peer>,
    request: Request,
) -> Response {
    let (parts, _) = request.into_parts();
    let raw = parts.uri.path();
    if riapi::has_stray_percent(raw) {
        return reply(StatusCode::BAD_REQUEST, TEXT, "Bad Request\n");
    }
    let Some(path) = riapi::request_path_text(raw) else {
        return error(StatusCode::BAD_REQUEST, "Bad Request");
    };
    let started = Instant::now();
    let response = if !matches!(parts.method, Method::GET | Method::HEAD) {
        error(StatusCode::NOT_FOUND, "Not Found")
    } else {
        match path.as_str() {
            "/" => reply(StatusCode::OK, "text/html; charset=UTF-8", HOME),
            "/healthy" => healthy(&app),
            "/healthy/deep" => deep_healthy(&app).await,
            "/robots.txt" => reply(StatusCode::OK, TEXT, "User-agent: *\nDisallow: /\n"),
            "/favicon.ico" => favicon().await,
            _ => {
                let query = parts.uri.query().unwrap_or_default();
                gated(&app, peer, &path, query, &parts.headers).await
            }
        }
    };
    tracing::info!(
        target: "http",
        "{} {} ({}ms)",
        response.status().as_u16(),
        path.escape_debug(),
        started.elapsed().as_millis()
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conditional_requests() {
        let not_modified = |name: HeaderName, value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(name, HeaderValue::from_str(value).expect("header"));
            is_not_modified(&headers, "\"e\"", 1_500)
        };
        assert!(not_modified(IF_NONE_MATCH, "\"e\""));
        assert!(!not_modified(IF_NONE_MATCH, "\"f\""));
        assert!(not_modified(IF_MODIFIED_SINCE, &http_date(2_500)));
        assert!(!not_modified(IF_MODIFIED_SINCE, &http_date(1_500)));
        assert!(!not_modified(IF_MODIFIED_SINCE, "not a date"));
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
    }
}
