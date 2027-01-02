//! Client address, probe blocklist, strikes, bans and the per-client rate limit.

use std::net::IpAddr;
use std::sync::{Arc, LazyLock};

use crate::config::Config;
use crate::kv::{Kv, now_ms};

pub type Cidr = ipnet::IpNet;

/// Body of the 429 answer.
pub const RATE_LIMIT_BODY: &str = "Too many requests, please try again later.";

// Cloudflare's published edge ranges (cloudflare.com/ips-v4 and ips-v6), fetched 2026-07-03.
static CLOUDFLARE: LazyLock<Vec<Cidr>> = LazyLock::new(|| {
    cidrs(&[
        "173.245.48.0/20",
        "103.21.244.0/22",
        "103.22.200.0/22",
        "103.31.4.0/22",
        "141.101.64.0/18",
        "108.162.192.0/18",
        "190.93.240.0/20",
        "188.114.96.0/20",
        "197.234.240.0/22",
        "198.41.128.0/17",
        "162.158.0.0/15",
        "104.16.0.0/13",
        "104.24.0.0/14",
        "172.64.0.0/13",
        "131.0.72.0/22",
        "2400:cb00::/32",
        "2606:4700::/32",
        "2803:f800::/32",
        "2405:b500::/32",
        "2405:8100::/32",
        "2a06:98c0::/29",
        "2c0f:f248::/32",
    ])
});

// A ban on these is a ban on the reverse proxy, which locks out every visitor.
static PRIVATE: LazyLock<Vec<Cidr>> = LazyLock::new(|| {
    cidrs(&[
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "127.0.0.0/8",
        "fc00::/7",
        "::1/128",
    ])
});

fn cidrs(texts: &[&str]) -> Vec<Cidr> {
    texts.iter().filter_map(|c| c.parse().ok()).collect()
}

fn within(ip: IpAddr, ranges: &[Cidr]) -> bool {
    ranges.iter().any(|r| r.contains(&ip))
}

/// Who a request is from. `peer` is already unmapped. `forwarded_for` is the last
/// X-Forwarded-For line, `cf` the CF-Connecting-IP header.
pub fn client_ip(
    peer: IpAddr,
    cf: Option<&str>,
    forwarded_for: Option<&str>,
    config: &Config,
) -> String {
    let cf = cf.filter(|c| config.trust_cloudflare_ips && !c.is_empty());
    // Behind a reverse proxy the peer is the proxy for every visitor, so banning it locks
    // everyone out.
    if within(peer, &config.trusted_proxy_cidrs) {
        // The last entry is what the closest proxy saw, so a client cannot set it.
        let hop = forwarded_for
            .and_then(|h| h.rsplit(',').next())
            .and_then(|h| h.trim().parse::<IpAddr>().ok())
            .map(|ip| ip.to_canonical());
        return match (hop, cf) {
            (Some(hop), Some(cf)) if within(hop, &CLOUDFLARE) => cf.to_owned(),
            (Some(hop), _) => hop.to_string(),
            (None, _) => peer.to_string(),
        };
    }
    match cf {
        Some(cf) if within(peer, &CLOUDFLARE) => cf.to_owned(),
        _ => peer.to_string(),
    }
}

// `.env`, `.env.local`, `.env-backup`; a last segment with an image extension is a picture.
fn is_env_file(segment: &str, last: bool) -> bool {
    let Some(rest) = segment.strip_prefix(".env") else {
        return false;
    };
    let image = [".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".svg"];
    if rest.is_empty() {
        return true;
    }
    if last && image.iter().any(|ext| rest.ends_with(ext)) {
        return false;
    }
    rest.starts_with(['.', '-'])
        && rest[1..]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b))
}

fn is_blocked_segment(segment: &str, last: bool) -> bool {
    match segment {
        ".git" | ".svn" | ".hg" | ".aws" | ".ssh" | ".docker" | ".vscode" | ".idea"
        | "actuator" | "phpmyadmin" | "cgi-bin" | "wp-admin" | "wp-includes" | "wp-login"
        | "wp-content" => true,
        ".ds_store" | "key.json" | "config.json" | "credentials.json" | "firebase.json"
        | "id_rsa" | "id_rsa.pub" | "wlwmanifest.xml"
            if last =>
        {
            true
        }
        _ => {
            [
                "wp-admin.php",
                "wp-includes.php",
                "wp-login.php",
                "wp-content.php",
            ]
            .iter()
            .any(|p| segment.starts_with(p))
                || is_env_file(segment, last)
        }
    }
}

/// Whether a decoded path is a known exploit probe.
pub fn is_blocked_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    // `.php` or `.php7` at the end.
    let stem = lower
        .strip_suffix(|c: char| c.is_ascii_digit())
        .unwrap_or(&lower);
    if stem.ends_with(".php") {
        return true;
    }
    let mut segments = lower.split('/').peekable();
    while let Some(segment) = segments.next() {
        if is_blocked_segment(segment, segments.peek().is_none()) {
            return true;
        }
    }
    false
}

/// The strike, and any ban, are saved when this returns.
pub async fn record_strike(kv: &Arc<Kv>, ip: &str, config: &Config) {
    let ip = ip.to_owned();
    let (window_ms, threshold) = (config.ban_strike_window_ms, config.ban_strike_threshold);
    let ban_ms = config.ban_duration_ms;
    // A panic in it has been reported by the panic hook.
    let _ = kv
        .spawn_write(move |kv| kv.strike(&ip, window_ms, threshold, ban_ms))
        .await;
}

/// Whether an active ban covers a private or trusted-proxy address.
pub fn proxy_banned(kv: &Kv, config: &Config) -> bool {
    kv.banned()
        .iter()
        .filter_map(|client| client.parse::<IpAddr>().ok())
        .any(|ip| within(ip, &config.trusted_proxy_cidrs) || within(ip, &PRIVATE))
}

pub struct RateDecision {
    pub limited: bool,
    limit: u64,
    remaining: u64,
    reset_seconds: u64,
    window_seconds: u64,
}

/// Counts one hit for `ip`.
pub fn rate_limit(kv: &Kv, ip: &str, config: &Config) -> RateDecision {
    let hits = kv.count_request(ip, config.rate_limit_window_ms);
    let left_ms = hits
        .reset_at_ms
        .saturating_sub(now_ms())
        .max(0)
        .unsigned_abs();
    let limit = config.rate_limit_max;
    RateDecision {
        limited: hits.count > limit,
        limit,
        remaining: limit.saturating_sub(hits.count),
        reset_seconds: left_ms.div_ceil(1000),
        window_seconds: config.rate_limit_window_ms.div_ceil(1000),
    }
}

impl RateDecision {
    /// The headers v1 set on every counted response, allowed or not.
    pub fn headers(&self) -> impl Iterator<Item = (&'static str, String)> {
        [
            Some((
                "ratelimit-policy",
                format!("{};w={}", self.limit, self.window_seconds),
            )),
            Some(("ratelimit-limit", self.limit.to_string())),
            Some(("ratelimit-remaining", self.remaining.to_string())),
            (self.reset_seconds > 0).then(|| ("ratelimit-reset", self.reset_seconds.to_string())),
            self.limited
                .then(|| ("retry-after", self.reset_seconds.to_string())),
        ]
        .into_iter()
        .flatten()
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::config::test_config;

    #[test]
    fn client_ip_trusts_headers_only_from_known_hops() {
        let direct = test_config(&[]);
        let proxied = test_config(&[("TRUSTED_PROXY_CIDRS", "172.16.0.0/12")]);
        let ip =
            |peer: &str, cf, xff, c: &Config| client_ip(peer.parse().expect("peer"), cf, xff, c);
        let v = Some("203.0.113.7");
        assert_eq!(ip("173.245.48.1", v, None, &direct), "203.0.113.7");
        assert_eq!(ip("198.51.100.9", v, None, &direct), "198.51.100.9");
        assert_eq!(ip("172.18.0.13", None, v, &proxied), "203.0.113.7");
        assert_eq!(
            ip("172.18.0.13", v, Some("173.245.48.1"), &proxied),
            "203.0.113.7"
        );
        assert_eq!(
            ip("172.18.0.13", Some("198.51.100.99"), v, &proxied),
            "203.0.113.7"
        );
        let chain = Some("198.51.100.99, ::ffff:203.0.113.7");
        assert_eq!(ip("172.18.0.13", None, chain, &proxied), "203.0.113.7");
        for bad in ["", ",", "not-an-ip", "1.2.3.4.5", "fffff::"] {
            assert_eq!(ip("172.18.0.13", None, Some(bad), &proxied), "172.18.0.13");
        }
        assert_eq!(
            ip("198.51.100.9", v, Some("192.0.2.1"), &proxied),
            "198.51.100.9"
        );
        assert_eq!(ip("172.18.0.13", None, v, &direct), "172.18.0.13");
    }

    #[test]
    fn blocklist_agrees_with_the_v1_patterns() {
        for path in [
            "/.git/config",
            "/.env",
            "/.env.production",
            "/.env-backup",
            "/.ENV",
            "/.env/x.png",
            "/.env.png/",
            "/.env.",
            "/.DS_Store",
            "/shell.php7",
            "/a.PHP",
            ".php",
            "/.docker/config.json",
            "/wp-includes/x/wlwmanifest.xml",
            "/wp-login.phpx",
            "/wp-admin.php/x",
            "/x.json/key.json",
            "/id_rsa.pub",
            "/_/http://host.docker.internal/.env",
        ] {
            assert!(is_blocked_path(path), "{path}");
        }
        for path in [
            "",
            "//",
            "/healthy",
            "/favicon.ico",
            "/.well-known/appspecific/com.chrome.devtools.json",
            "/w_1/https://e.com/.environment-map.jpg",
            "/w_1/https://e.com/.env.png",
            "/w_1/https://e.com/.env-map.jpg",
            "/.env_x",
            "/.env.a b",
            "/.env!.png",
            "/a.php12",
            "/photo.php.jpg",
            "/key.json/x",
            "/php/photo.jpg",
        ] {
            assert!(!is_blocked_path(path), "{path}");
        }
    }

    #[test]
    fn waiting_strikes_leave_the_blocking_pool_free() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(10)
            .enable_all()
            .build()
            .expect("runtime");
        let path = crate::test_dir("strike-pool").join("kv.db");
        let kv = Arc::new(Kv::open(&path, 1_000_000).expect("kv"));
        let config = test_config(&[("BAN_STRIKE_THRESHOLD", "100")]);
        let other = rusqlite::Connection::open(&path).expect("connection");
        other.execute_batch("BEGIN IMMEDIATE").expect("lock");
        runtime.block_on(async {
            // More strikes than threads, and each client leaves while its strike waits.
            for _ in 0..40 {
                let strike = record_strike(&kv, "c", &config);
                let left = tokio::time::timeout(Duration::from_millis(1), strike).await;
                assert!(left.is_err());
            }
            let free = tokio::task::spawn_blocking(|| ());
            let free = tokio::time::timeout(Duration::from_secs(2), free).await;
            assert!(free.is_ok(), "no blocking thread is left");
            other.execute_batch("ROLLBACK").expect("unlock");
            // Every strike still counts.
            let counted = async {
                let count = "SELECT json_extract(CAST(value AS TEXT), '$.count') FROM kv WHERE key = 'strike:c'";
                while other.query_row(count, [], |r| r.get::<_, i64>(0)) != Ok(40) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            let counted = tokio::time::timeout(Duration::from_secs(10), counted).await;
            assert!(counted.is_ok(), "a strike was lost");
        });
    }

    #[tokio::test]
    async fn strikes_ban_and_rate_limit_counts() {
        let dir = crate::test_dir("security");
        let kv = Arc::new(Kv::open(&dir.join("kv.db"), 1_000_000).expect("kv"));
        let config = test_config(&[("BAN_STRIKE_THRESHOLD", "2"), ("RATE_LIMIT_MAX", "1")]);
        record_strike(&kv, "203.0.113.1", &config).await;
        assert!(!kv.is_banned("203.0.113.1"));
        record_strike(&kv, "203.0.113.1", &config).await;
        assert!(kv.is_banned("203.0.113.1"));
        assert!(!proxy_banned(&kv, &config));
        record_strike(&kv, "10.0.0.1", &config).await;
        record_strike(&kv, "10.0.0.1", &config).await;
        assert!(proxy_banned(&kv, &config));
        let first = rate_limit(&kv, "a", &config);
        assert!(!first.limited && first.remaining == 0 && first.reset_seconds > 0);
        let second = rate_limit(&kv, "a", &config);
        assert!(second.limited);
        assert!(second.headers().any(|(name, _)| name == "retry-after"));
    }
}
