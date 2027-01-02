//! The request side of RIAPI: path decoding, modifiers, format negotiation, cache keys.

use percent_encoding::percent_decode_str;

use crate::config::js_parse_int;
use crate::types::{Flip, Format, Mode, Modifiers, Scale};

/// A `%` not followed by two hex digits.
pub fn has_stray_percent(path: &str) -> bool {
    let b = path.as_bytes();
    (0..b.len()).any(|i| b[i] == b'%' && escape_at(b, i).is_none())
}

// The byte of a `%XX` escape starting at `at`.
fn escape_at(b: &[u8], at: usize) -> Option<u8> {
    let hex = |i: usize| char::from(*b.get(i)?).to_digit(16);
    if b.get(at) != Some(&b'%') {
        return None;
    }
    u8::try_from(hex(at + 1)? * 16 + hex(at + 2)?).ok()
}

// Hono's `tryDecodeURI`: decodes each run of escapes that is UTF-8, keeping reserved characters.
fn decode_uri(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut run = Vec::new();
    let mut i = 0;
    while i < b.len() {
        run.clear();
        let mut end = i;
        while let Some(byte) = escape_at(b, end) {
            run.push(byte);
            end += 3;
        }
        if end == i {
            out.push(b[i]);
            i += 1;
            continue;
        }
        if std::str::from_utf8(&run).is_err() {
            out.extend_from_slice(&b[i..end]);
        } else {
            for (k, &byte) in run.iter().enumerate() {
                if b";/?:@&=+$,#%".contains(&byte) {
                    out.extend_from_slice(&b[i + 3 * k..i + 3 * k + 3]);
                } else {
                    out.push(byte);
                }
            }
        }
        i = end;
    }
    // Every byte is copied from `s` or part of a validated run.
    String::from_utf8(out).unwrap_or_else(|_| s.to_owned())
}

/// v1's `c.req.path` for a raw origin-form path: WHATWG dot segments, then Hono's decoding.
/// `None` for a target v1's handlers never saw.
pub fn request_path_text(raw: &str) -> Option<String> {
    if !raw.starts_with('/') {
        return None;
    }
    let url = url::Url::parse(&format!("http://localhost{raw}")).ok()?;
    Some(decode_uri(url.path()))
}

#[derive(Debug, PartialEq)]
pub struct ParsedPath<'a> {
    pub modifiers: &'a str,
    pub source: String,
}

/// Splits `modifiers/source` (no leading slash) and percent-decodes the source once.
pub fn parse_request_path(path: &str) -> Result<ParsedPath<'_>, &'static str> {
    let Some((modifiers, rest)) = path.split_once('/').filter(|(m, _)| !m.is_empty()) else {
        return Err("Missing modifiers or source segment");
    };
    if has_stray_percent(rest) {
        return Err("URI error");
    }
    let mut source = percent_decode_str(rest)
        .decode_utf8()
        .map_err(|_| "URI error")?
        .into_owned();
    // Repair a scheme whose double slash a proxy collapsed.
    for scheme in ["https:/", "http:/"] {
        if source.starts_with(scheme) && !source[scheme.len()..].starts_with('/') {
            source.insert(scheme.len(), '/');
        }
    }
    if source.is_empty() {
        return Err("Missing source segment");
    }
    Ok(ParsedPath { modifiers, source })
}

/// JavaScript `parseFloat`, with `None` where it gives NaN.
fn js_parse_float(s: &str) -> Option<f64> {
    let s = s.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let b = s.as_bytes();
    let digits = |from: usize| from + b[from..].iter().take_while(|c| c.is_ascii_digit()).count();
    let start = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    if s[start..].starts_with("Infinity") {
        return Some(if b[0] == b'-' {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        });
    }
    let int_end = digits(start);
    let mut end = int_end;
    if b.get(end) == Some(&b'.') {
        end = digits(end + 1);
    }
    // Rust's parser takes "5." and ".5", but not a lone sign or dot.
    if end == start || &s[start..end] == "." {
        return None;
    }
    if matches!(b.get(end), Some(b'e' | b'E')) {
        let sign = end + 1 + usize::from(matches!(b.get(end + 1), Some(b'+' | b'-')));
        if sign < b.len() && digits(sign) > sign {
            end = digits(sign);
        }
    }
    s[..end].parse().ok()
}

/// Parses the modifiers segment. Unknown keys and bad values are dropped; the first of a
/// repeated key wins.
pub fn parse_modifiers(raw: &str) -> Modifiers {
    let mut m = Modifiers::default();
    if raw == "_" {
        return m;
    }
    let mut seen = 0u16;
    for segment in raw.split(['&', ',']) {
        apply_segment(&mut m, &mut seen, segment);
    }
    m
}

fn apply_segment(m: &mut Modifiers, seen: &mut u16, segment: &str) {
    let Some((name, value)) = segment.split_once([':', '=', '_']) else {
        return;
    };
    // v1's segment regex stops at line terminators.
    if value.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return;
    }
    let lower = name.to_ascii_lowercase();
    let key = match lower.as_str() {
        "w" | "width" => 0,
        "h" | "height" => 1,
        "f" | "format" => 2,
        "q" | "quality" => 3,
        "br" | "brightness" => 4,
        "sat" | "saturation" => 5,
        "mode" => 6,
        "scale" => 7,
        "rotate" => 8,
        "flip" => 9,
        "filter" => 10,
        "compression" => 11,
        _ => return,
    };
    if *seen & (1 << key) != 0 {
        return;
    }
    *seen |= 1 << key;
    let int = |lo: i64, hi: i64| js_parse_int(value).filter(|n| (lo..=hi).contains(n));
    let size = || int(1, i64::from(u32::MAX)).and_then(|n| u32::try_from(n).ok());
    let small = |lo, hi| int(lo, hi).and_then(|n| u8::try_from(n).ok());
    match key {
        0 => m.width = size(),
        1 => m.height = size(),
        2 => {
            m.format = match value {
                "jpeg" | "jpg" => Some(Format::Jpeg),
                "png" => Some(Format::Png),
                "webp" => Some(Format::Webp),
                "avif" => Some(Format::Avif),
                "gif" => Some(Format::Gif),
                _ => None,
            }
        }
        3 => m.quality = small(1, 100),
        4 => m.brightness = js_parse_float(value),
        5 => m.saturation = js_parse_float(value),
        6 => {
            m.mode = match value {
                "stretch" => Mode::Stretch,
                "pad" => Mode::Pad,
                "crop" => Mode::Crop,
                _ => Mode::Max,
            }
        }
        7 => {
            m.scale = match value {
                "both" => Scale::Both,
                "canvas" => Scale::Canvas,
                _ => Scale::Down,
            }
        }
        8 => {
            m.rotate = int(-270, 270)
                .filter(|n| n % 90 == 0)
                .and_then(|n| i32::try_from(n).ok())
        }
        9 => {
            m.flip = match value {
                "x" => Flip::X,
                "y" => Flip::Y,
                "xy" => Flip::Xy,
                _ => Flip::None,
            }
        }
        10 => m.filter = (!value.is_empty()).then(|| value.to_owned()),
        _ => m.compression = small(0, 9),
    }
}

fn accepted(accept: Option<&str>) -> impl Iterator<Item = &str> {
    accept
        .into_iter()
        .flat_map(|h| h.split(','))
        .map(|entry| entry.split(';').next().unwrap_or_default().trim())
}

/// Whether `Accept` allows WebP in place of a type it listed before.
pub fn accepts_webp(accept: Option<&str>) -> bool {
    accepted(accept).any(|mime| matches!(mime, "image/webp" | "image/*" | "*/*"))
}

/// The format a request is served as. Animated sources only become GIF or WebP.
pub fn resolve_format(
    wanted: Option<Format>,
    accept: Option<&str>,
    animated: bool,
    avif: bool,
) -> Format {
    if animated {
        return match wanted {
            Some(Format::Gif) => Format::Gif,
            Some(_) => Format::Webp,
            None => accepted(accept)
                .find_map(|mime| match mime {
                    "image/webp" | "image/*" | "*/*" => Some(Format::Webp),
                    "image/gif" => Some(Format::Gif),
                    _ => None,
                })
                .unwrap_or(Format::Gif),
        };
    }
    match wanted {
        // The first accepted type this server can produce, in the client's order.
        None => accepted(accept)
            .find_map(|mime| match mime {
                // A wildcard is no proof of AVIF support: link-preview crawlers send only this.
                "image/*" | "*/*" | "image/webp" => Some(Format::Webp),
                "image/avif" if avif => Some(Format::Avif),
                "image/jpeg" => Some(Format::Jpeg),
                "image/png" => Some(Format::Png),
                _ => None,
            })
            .unwrap_or(Format::Jpeg),
        Some(Format::Avif) if !avif => Format::Webp,
        Some(Format::Gif) => Format::Webp,
        Some(format) => format,
    }
}

pub const fn format_name(f: Format) -> &'static str {
    match f {
        Format::Jpeg => "jpeg",
        Format::Png => "png",
        Format::Webp => "webp",
        Format::Avif => "avif",
        Format::Gif => "gif",
    }
}

/// The cache key prefix of a source, from `Source::key_id`: `host-prefix/rest` for nested URLs,
/// else host/path or the path.
pub fn source_key(id: &str) -> String {
    let after_scheme = id
        .strip_prefix("https://")
        .or_else(|| id.strip_prefix("http://"));
    let split = |s: &'_ str| {
        s.split_once('/')
            .filter(|(a, b)| !a.is_empty() && !b.is_empty())
            .map(|(a, b)| (a.to_owned(), b.to_owned()))
    };
    if let Some((host, path)) = after_scheme.and_then(split) {
        // shortcut: `-` also occurs in hostnames, so a wildcard entry whose subdomains belong to
        // different people could forge a key; a `/` here would move every nested object.
        return match split(&path) {
            Some((prefix, rest)) => format!("{host}-{prefix}/{rest}"),
            None => format!("{host}/{path}"),
        };
    }
    id.strip_prefix('/').unwrap_or(id).to_owned()
}

/// A number as JavaScript prints it, which v1 wrote into cache keys.
fn js_number(x: f64) -> String {
    if x == 0.0 {
        "0".into()
    } else if x.is_infinite() {
        if x > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if (1e-6..1e21).contains(&x.abs()) {
        x.to_string()
    } else {
        let s = format!("{x:e}");
        if s.contains("e-") {
            s
        } else {
            s.replace('e', "e+")
        }
    }
}

/// `source_key/modifiers`, without the format (it is the object's suffix) or defaults.
pub fn cache_key(id: &str, m: &Modifiers) -> String {
    let mut fields = Vec::new();
    let mut add =
        |name: &str, value: &dyn std::fmt::Display| fields.push(format!("{name}_{value}"));
    if let Some(v) = m.width {
        add("width", &v);
    }
    if let Some(v) = m.height {
        add("height", &v);
    }
    match m.mode {
        Mode::Max => {}
        Mode::Stretch => add("mode", &"stretch"),
        Mode::Pad => add("mode", &"pad"),
        Mode::Crop => add("mode", &"crop"),
    }
    match m.scale {
        Scale::Down => {}
        Scale::Both => add("scale", &"both"),
        Scale::Canvas => add("scale", &"canvas"),
    }
    if let Some(v) = m.quality {
        add("quality", &v);
    }
    if let Some(v) = m.rotate {
        add("rotate", &v);
    }
    match m.flip {
        Flip::None => {}
        Flip::X => add("flip", &"x"),
        Flip::Y => add("flip", &"y"),
        Flip::Xy => add("flip", &"xy"),
    }
    if let Some(v) = m.brightness {
        add("brightness", &js_number(v));
    }
    if let Some(v) = m.saturation {
        add("saturation", &js_number(v));
    }
    if let Some(v) = &m.filter {
        add("filter", v);
    }
    if let Some(v) = m.compression {
        add("compression", &v);
    }
    let modifiers = if fields.is_empty() {
        "_".into()
    } else {
        fields.join(",")
    };
    format!("{}/{modifiers}", source_key(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(path: &str) -> String {
        match parse_request_path(path) {
            Ok(p) => format!("{} | {}", p.modifiers, p.source),
            Err(e) => format!("! {e}"),
        }
    }

    #[test]
    fn request_paths_split_and_decode_once() {
        for (path, want) in [
            (
                "w_800/https://example.com/i.jpg",
                "w_800 | https://example.com/i.jpg",
            ),
            (
                "w_800/https%3A%2F%2Fexample.com%2Fi.jpg",
                "w_800 | https://example.com/i.jpg",
            ),
            (
                "w_800/https:/example.com/i.jpg",
                "w_800 | https://example.com/i.jpg",
            ),
            (
                "w_800/http:/example.com/i.jpg",
                "w_800 | http://example.com/i.jpg",
            ),
            ("w_1/%00%c3%a9%2541", "w_1 | \0\u{e9}%41"),
            ("", "! Missing modifiers or source segment"),
            ("/x", "! Missing modifiers or source segment"),
            ("w_800", "! Missing modifiers or source segment"),
            ("w_800/", "! Missing source segment"),
        ] {
            assert_eq!(parsed(path), want, "{path}");
        }
        for bad in [
            "%",
            "%2",
            "%zz",
            "a%",
            "%ff",
            "%c3%41",
            "%ed%a0%80",
            "%c0%af",
        ] {
            assert_eq!(parsed(&format!("w_1/{bad}")), "! URI error", "{bad}");
        }
    }

    #[test]
    fn path_text_matches_v1() {
        for (raw, want) in [
            ("/a/../b", "/b"),
            ("/a/%2e%2E/b", "/b"),
            ("/a/.%2e", "/"),
            ("/a/./b/.", "/a/b/"),
            ("/a//../b", "/a/b"),
            ("/a\\..\\b", "/b"),
            ("/a%2Fb%3Fc%23d%25e%20f%41", "/a%2Fb%3Fc%23d%25e fA"),
            ("/x%C3%A9y%FF/%41", "/x\u{e9}y%FF/A"),
            ("//host/path", "//host/path"),
            ("/%252e%252e/x", "/%252e%252e/x"),
            ("/w_1/%2e%2e%2fetc", "/w_1/..%2fetc"),
            ("/x/<>\"`{}|^[]'", "/x/<>\"`{}|^[]'"),
            ("/w_1/https://a.com/../../b", "/w_1/https:/b"),
            ("/%00", "/\0"),
        ] {
            assert_eq!(request_path_text(raw).as_deref(), Some(want), "{raw}");
        }
        assert_eq!(request_path_text("*"), None);
        assert!(has_stray_percent("/a%") && has_stray_percent("/%E0%A4%A"));
        assert!(!has_stray_percent("/%E0%A4%41"));
    }

    #[test]
    fn modifiers_parse_like_v1() {
        let m = parse_modifiers(
            "w:800,h=600&Q_80,br_1.2,sat_.5,mode_crop,scale_both,flip_xy,rotate_-90,f_jpg,compression_9",
        );
        assert_eq!(
            (m.width, m.height, m.quality),
            (Some(800), Some(600), Some(80))
        );
        assert_eq!(
            (m.brightness, m.saturation, m.compression),
            (Some(1.2), Some(0.5), Some(9))
        );
        assert_eq!(
            (m.mode, m.scale, m.flip, m.rotate),
            (Mode::Crop, Scale::Both, Flip::Xy, Some(-90))
        );
        assert_eq!(m.format, Some(Format::Jpeg));
        let m = parse_modifiers("w_abc,w_5,h_600,q_101,rotate_45,compression_10,filter_,mode_x");
        assert_eq!(
            m,
            Modifiers {
                height: Some(600),
                ..Modifiers::default()
            }
        );
        assert_eq!(parse_modifiers("w_12px").width, Some(12));
        assert_eq!(parse_modifiers("w_99999999999999999999").width, None);
        for raw in [
            "", ",,,&&&", "_800", "w_", "%", "br_.", "br_-", "br_e5", "q_+", "\u{e9}_1",
        ] {
            assert_eq!(parse_modifiers(raw), Modifiers::default(), "{raw}");
        }
    }

    #[test]
    fn formats_negotiate_against_accept() {
        let served = |raw: &str, avif, accept, animated| {
            format_name(resolve_format(
                parse_modifiers(raw).format,
                accept,
                animated,
                avif,
            ))
        };
        assert_eq!(served("_", true, None, false), "jpeg");
        assert_eq!(
            served("_", true, Some("image/avif,image/webp"), false),
            "avif"
        );
        assert_eq!(
            served("_", false, Some("image/avif,image/webp"), false),
            "webp"
        );
        assert_eq!(
            served("_", true, Some("image/webp;q=0,image/png"), false),
            "webp"
        );
        assert_eq!(
            served("_", true, Some("image/png , image/webp"), false),
            "png"
        );
        assert_eq!(served("_", true, Some("*/*"), false), "webp");
        assert_eq!(served("_", true, Some("IMAGE/WEBP"), false), "jpeg");
        assert_eq!(served("f_avif", false, None, false), "webp");
        assert_eq!(served("f_gif", true, None, false), "webp");
        assert_eq!(served("f_jpeg", true, None, true), "webp");
        assert_eq!(served("_", true, None, true), "gif");
        assert_eq!(served("_", true, Some("image/gif,image/webp"), true), "gif");
        assert_eq!(served("_", true, Some("image/webp"), true), "webp");
    }

    #[test]
    fn cache_keys_match_v1() {
        let key = |raw: &str| cache_key("a.jpg", &parse_modifiers(raw));
        assert_eq!(key("mode_max,scale_down,flip_none,f_webp"), "a.jpg/_");
        assert_eq!(
            key(
                "compression_9,filter_lanczos3,sat_0.8,br_1.2,flip_xy,rotate_90,q_85,scale_both,mode_stretch,h_600,w_800"
            ),
            "a.jpg/width_800,height_600,mode_stretch,scale_both,quality_85,rotate_90,flip_xy,brightness_1.2,saturation_0.8,filter_lanczos3,compression_9"
        );
        for (raw, number) in [
            ("br_1.0", "1"),
            ("br_-0", "0"),
            ("br_-1.25", "-1.25"),
            ("br_5.", "5"),
            ("br_1e21", "1e+21"),
            ("br_1e20", "100000000000000000000"),
            ("br_1e-7", "1e-7"),
            ("br_123e-20", "1.23e-18"),
            ("br_-Infinity", "-Infinity"),
            ("br_1e999", "Infinity"),
            ("br_1e", "1"),
            ("br_0x10", "0"),
        ] {
            assert_eq!(key(raw), format!("a.jpg/brightness_{number}"), "{raw}");
        }
        for (id, want) in [
            ("/abs/a.jpg", "abs/a.jpg"),
            (
                "https://cdn.example.com/a/b/c.jpg",
                "cdn.example.com-a/b/c.jpg",
            ),
            ("https://example.com/a/c.jpg", "example.com-a/c.jpg"),
            ("https://cdn.example.com/c.jpg", "cdn.example.com/c.jpg"),
            ("http://h/a/", "h/a/"),
            ("http://h//x", "h//x"),
            ("https://h/", "https://h/"),
            ("https:///x/y", "https:///x/y"),
        ] {
            assert_eq!(source_key(id), want, "{id}");
        }
    }
}
