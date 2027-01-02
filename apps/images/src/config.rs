//! The service configuration from the environment; an empty variable means its default.

use crate::security::Cidr;

// The largest integer JavaScript holds exactly; above it v1's numbers were already approximate.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Debug)]
pub struct S3Config {
    /// Host without a scheme.
    pub endpoint: String,
    pub port: u16,
    pub use_ssl: bool,
    pub access_key: String,
    pub secret_key: String,
    /// For temporary credentials.
    pub session_token: Option<String>,
    pub bucket: String,
    /// `None` is guessed from the endpoint.
    pub region: Option<String>,
}

#[derive(Debug)]
pub struct Config {
    pub port: u16,
    pub http_domains: Vec<String>,
    pub http_max_age: u64,
    pub fs_dir: String,
    pub fs_max_age: u64,
    pub local_cache_dir: String,
    pub max_concurrent: usize,
    pub s3: S3Config,
    pub log_level: u64,
    pub avif_enabled: bool,
    pub kv_path: String,
    pub kv_max_bytes: u64,
    pub ban_strike_threshold: u64,
    pub ban_strike_window_ms: u64,
    pub ban_duration_ms: u64,
    pub rate_limit_window_ms: u64,
    pub rate_limit_max: u64,
    pub trust_cloudflare_ips: bool,
    pub trusted_proxy_cidrs: Vec<Cidr>,
    pub health_image_url: String,
    pub http_redirect_unallowed: bool,
}

/// JavaScript `parseInt(s, 10)`: leading digits count, and huge values saturate.
pub fn js_parse_int(s: &str) -> Option<i64> {
    let s = s.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let (negative, s) = match s.as_bytes().first() {
        Some(b'-') => (true, &s[1..]),
        Some(b'+') => (false, &s[1..]),
        _ => (false, s),
    };
    let mut digits = s.bytes().take_while(u8::is_ascii_digit).peekable();
    digits.peek()?;
    let n = digits.fold(0i64, |n, d| {
        n.saturating_mul(10).saturating_add(i64::from(d - b'0'))
    });
    Some(if negative { -n } else { n })
}

struct Env<F>(F);

impl<F: Fn(&str) -> Option<String>> Env<F> {
    fn or(&self, name: &str, fallback: &str) -> String {
        match (self.0)(name) {
            Some(v) if !v.is_empty() => v,
            _ => fallback.to_owned(),
        }
    }

    /// The first of `names` that is set.
    fn first(&self, names: &[&str]) -> Option<String> {
        names
            .iter()
            .map(|name| self.or(name, ""))
            .find(|v| !v.is_empty())
    }

    fn int(&self, name: &str, fallback: &str, max: i64) -> Result<u64, String> {
        let raw = self.or(name, fallback);
        match js_parse_int(&raw) {
            Some(n) if n > max => Err(format!("{name} must be at most {max}, got \"{raw}\"")),
            Some(n) if n >= 0 => Ok(n.unsigned_abs()),
            _ => Err(format!(
                "{name} must be a non-negative integer, got \"{raw}\""
            )),
        }
    }

    fn u64(&self, name: &str, fallback: &str) -> Result<u64, String> {
        self.int(name, fallback, MAX_SAFE_INTEGER)
    }

    fn port(&self, name: &str, fallback: &str) -> Result<u16, String> {
        let n = self.int(name, fallback, i64::from(u16::MAX))?;
        u16::try_from(n).map_err(|_| format!("{name} is not a port"))
    }

    fn bool(&self, name: &str, fallback: &str) -> Result<bool, String> {
        match self.or(name, fallback).as_str() {
            "true" | "1" | "yes" => Ok(true),
            "false" | "0" | "no" => Ok(false),
            raw => Err(format!("{name}: invalid boolean value \"{raw}\"")),
        }
    }

    fn list(&self, name: &str) -> Vec<String> {
        self.or(name, "")
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    }
}

/// An exact hostname, or `*.suffix` with a suffix of two or more labels.
fn is_valid_domain_entry(entry: &str) -> bool {
    if !entry.contains('*') {
        return true;
    }
    let label = |l: &str| {
        !l.is_empty()
            && l.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    entry
        .strip_prefix("*.")
        .is_some_and(|suffix| suffix.contains('.') && suffix.split('.').all(label))
}

impl Config {
    pub fn from_env(var: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let env = Env(var);

        let mut http_domains = env.list("HTTP_DOMAINS");
        for domain in &mut http_domains {
            domain.make_ascii_lowercase();
            if !is_valid_domain_entry(domain) {
                return Err(format!("Invalid HTTP_DOMAINS entry: {domain}"));
            }
        }
        let trusted_proxy_cidrs = env
            .list("TRUSTED_PROXY_CIDRS")
            .iter()
            .map(|c| {
                c.parse()
                    .map_err(|_| format!("Invalid proxy CIDR: {c} (TRUSTED_PROXY_CIDRS)"))
            })
            .collect::<Result<_, _>>()?;
        let health_image_url = env.or("HEALTH_IMAGE_URL", "").trim().to_owned();
        if !health_image_url.is_empty() && url::Url::parse(&health_image_url).is_err() {
            return Err(format!("Invalid HEALTH_IMAGE_URL: {health_image_url}"));
        }
        // v1 documented a URL here; only the host is stored.
        let endpoint = env.or("S3_ENDPOINT", "s3.amazonaws.com");
        let endpoint = endpoint
            .strip_prefix("https://")
            .or_else(|| endpoint.strip_prefix("http://"))
            .unwrap_or(&endpoint)
            .trim_end_matches('/')
            .to_owned();
        let max_concurrent = env.u64("MAX_CONCURRENT", "3")?;
        if max_concurrent == 0 {
            return Err("MAX_CONCURRENT: must be at least 1".into());
        }
        // v1's order: its own names, then the ones `Bun.S3Client` read by itself.
        let access_key = env.first(&["S3_ACCESS_KEY", "S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"]);
        let secret_key = env.first(&[
            "S3_SECRET_KEY",
            "S3_SECRET_ACCESS_KEY",
            "AWS_SECRET_ACCESS_KEY",
        ]);

        Ok(Self {
            port: env.port("PORT", "3000")?,
            http_domains,
            http_max_age: env.u64("HTTP_MAX_AGE", "0")?,
            fs_dir: env.or("FS_DIR", "./assets/images"),
            fs_max_age: env.u64("FS_MAX_AGE", "0")?,
            local_cache_dir: env.or("LOCAL_CACHE_DIR", "./.data/cache"),
            // Semaphore permits are handed out as u32; nobody runs that many transforms.
            max_concurrent: usize::try_from(max_concurrent.min(4096)).unwrap_or(4096),
            s3: S3Config {
                endpoint,
                port: env.port("S3_PORT", "9000")?,
                use_ssl: env.bool("S3_USE_SSL", "true")?,
                access_key: access_key.unwrap_or_default(),
                secret_key: secret_key.unwrap_or_default(),
                session_token: env.first(&["S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"]),
                bucket: env.or("S3_BUCKET", ""),
                region: env.first(&["S3_REGION", "AWS_REGION"]),
            },
            log_level: env.u64("CONSOLA_LEVEL", "3")?,
            avif_enabled: env.bool("AVIF_ENABLED", "true")?,
            kv_path: env.or("KV_PATH", "./.data/kv.db"),
            kv_max_bytes: env.u64("KV_MAX_BYTES", "52428800")?,
            ban_strike_threshold: env.u64("BAN_STRIKE_THRESHOLD", "5")?,
            ban_strike_window_ms: env.u64("BAN_STRIKE_WINDOW_MS", "3600000")?,
            ban_duration_ms: env.u64("BAN_DURATION_MS", "86400000")?,
            rate_limit_window_ms: env.u64("RATE_LIMIT_WINDOW_MS", "300000")?,
            rate_limit_max: env.u64("RATE_LIMIT_MAX", "300")?,
            trust_cloudflare_ips: env.bool("TRUST_CLOUDFLARE_IPS", "true")?,
            trusted_proxy_cidrs,
            health_image_url,
            http_redirect_unallowed: env.bool("HTTP_REDIRECT_UNALLOWED", "false")?,
        })
    }
}

#[cfg(test)]
pub(crate) fn test_config(vars: &[(&str, &str)]) -> Config {
    Config::from_env(|name| {
        vars.iter()
            .find(|(k, _)| *k == name)
            .map(|(_, v)| (*v).to_owned())
    })
    .expect("valid test config")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn error_for(name: &str, value: &str) -> String {
        Config::from_env(|k| (k == name).then(|| value.to_owned()))
            .err()
            .unwrap_or_default()
    }

    #[test]
    fn defaults_and_overrides() {
        let c = test_config(&[("PORT", "")]);
        assert_eq!(
            (c.port, c.kv_max_bytes, c.max_concurrent),
            (3000, 52_428_800, 3)
        );
        assert_eq!(c.s3.endpoint, "s3.amazonaws.com");
        let c = test_config(&[
            ("KV_MAX_BYTES", "1000abc"),
            ("HTTP_DOMAINS", " CDN.example.com,,*.a.b "),
            ("S3_ENDPOINT", "https://s3.local/"),
            ("TRUSTED_PROXY_CIDRS", " 172.16.0.0/12 , fd00::/8 "),
        ]);
        assert_eq!(c.kv_max_bytes, 1000);
        assert_eq!(c.http_domains, ["cdn.example.com", "*.a.b"]);
        assert_eq!(c.s3.endpoint, "s3.local");
        assert_eq!(c.trusted_proxy_cidrs.len(), 2);
    }

    #[test]
    fn s3_credentials_follow_v1_precedence() {
        let keys = |vars: &[(&str, &str)]| {
            let s3 = test_config(vars).s3;
            (s3.access_key, s3.secret_key)
        };
        let pair = |k: &str, s: &str| (k.to_owned(), s.to_owned());
        let mut vars = vec![
            ("AWS_ACCESS_KEY_ID", "aws"),
            ("AWS_SECRET_ACCESS_KEY", "aws-s"),
        ];
        assert_eq!(keys(&vars), pair("aws", "aws-s"));
        vars.extend([("S3_ACCESS_KEY_ID", "id"), ("S3_SECRET_ACCESS_KEY", "id-s")]);
        assert_eq!(keys(&vars), pair("id", "id-s"));
        vars.extend([("S3_ACCESS_KEY", "own"), ("S3_SECRET_KEY", "own-s")]);
        assert_eq!(keys(&vars), pair("own", "own-s"));
    }

    #[test]
    fn bad_values_name_the_variable() {
        assert!(error_for("HTTP_DOMAINS", "cdn.example.com,*.com").contains("*.com"));
        assert!(error_for("TRUSTED_PROXY_CIDRS", "10.0.0.0/8,nope").contains("nope"));
        assert!(error_for("HEALTH_IMAGE_URL", "not a url").contains("HEALTH_IMAGE_URL"));
        assert!(error_for("MAX_CONCURRENT", "0").contains("MAX_CONCURRENT"));
        for name in ["PORT", "S3_PORT", "KV_MAX_BYTES", "RATE_LIMIT_MAX"] {
            for bad in ["x", "-1", "99999999999999999999999999"] {
                assert!(error_for(name, bad).contains(name), "{name}={bad}");
            }
        }
        for name in ["S3_USE_SSL", "AVIF_ENABLED", "HTTP_REDIRECT_UNALLOWED"] {
            assert!(error_for(name, "TRUE").contains(name));
        }
    }
}
