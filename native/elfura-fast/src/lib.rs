//! Native HLS manifest rewrite core for Elfura.
//!
//! This is a faithful port of `rewriteHlsCore` in `backend/src/relay.ts` —
//! including its quirks — and is parity-gated in CI against the TypeScript
//! reference across generated manifests (backend/test/native-hls-parity.mjs).
//! The tickets this emits are fresh-AES-256-GCM each call, so byte equality
//! between implementations is impossible; the parity harness compares the
//! outputs with every `?t=<ticket>` opened and canonicalized instead.
//!
//! Deliberately NOT ported: the EXTM3U de-dup, subtitle-rendition stripping
//! and the EXT-X-MEDIA sanitizer (ICU/Intl-dependent). Those run in the thin
//! TypeScript wrapper, which then calls this core with the sanitized lines.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use rand::RngCore;
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::io::Read;
use std::sync::OnceLock;
use url::Url;

/* ---------------- regexes (JS non-unicode \d → [0-9], i → (?i)) ---------------- */

macro_rules! re {
    ($name:ident, $pat:literal) => {
        fn $name() -> &'static Regex {
            static RE: OnceLock<Regex> = OnceLock::new();
            RE.get_or_init(|| Regex::new($pat).expect("static regex"))
        }
    };
}

re!(re_normalize_escapes, r"\\([/_])");
re!(re_hevc_hint, r"(?i)(?:^|[_/.-])(?:h265|hevc|x265)(?:[_/.-]|$)");
re!(re_host_deny, r"(?i)(?:citadel|rivestream|fcxmb|nxsha|vidly|rousav|multimovies|nama|lovable\.app|vercel\.app|netlify\.app|pages\.dev|workers\.dev|\bproxy\b|\brelay\b|\bbridge\b)");
re!(re_path_deny, r"(?i)(?:^/(?:api|backend|_serverFn)\b|/(?:citadel|rivestream|fcxmb|nxsha|vidly|rousav|multimovies|nama|proxy|relay)\b)");
re!(re_query_deny, r"(?i)(?:^|[?&])(?:api_?key|access_?token|auth_?token|secret|pltoken)=");
re!(re_ip_bound_token, r":[0-9]{1,3}(?:\.[0-9]{1,3}){3}:");
re!(re_ipv4, r"^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$");
re!(re_key_tag, r"(?i)^#EXT-X-KEY:");
re!(re_iframe_stream_inf, r"(?i)^#EXT-X-I-FRAME-STREAM-INF");
re!(re_media_tag, r"(?i)^#EXT-X-MEDIA:");
re!(re_subtitles_type, r"(?i)TYPE=SUBTITLES");
re!(re_text_ext, r"(?i)\.(?:vtt|srt|ass|ssa)(?:[?#]|$)");
re!(re_m3u8_ext, r"(?i)\.m3u8(?:[?#]|$)");
re!(re_nested_m, r"[?&](?:m=1|p=)(?:&|$|[^&])");
re!(re_has_s_param, r"[?&]s=");
re!(re_stream_inf, r"(?i)^#EXT-X-STREAM-INF\b");
re!(re_codecs_present, r"(?i)\bCODECS=");
re!(re_uri_attr, r#"(?i)URI="([^"]+)""#);
re!(re_rousav_host, r"(?i)(?:^|\.)rousav\.tech$");

/* ---------------- small URL helpers ---------------- */

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            if i + 3 > bytes.len() {
                return None;
            }
            let hex = match std::str::from_utf8(&bytes[i + 1..i + 3]) {
                Ok(h) => h,
                Err(_) => return None,
            };
            let byte = u8::from_str_radix(hex, 16).ok()?;
            out.push(byte);
            i += 3;
        } else {
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn strip_brackets(host: &str) -> &str {
    host.trim_start_matches('[').trim_end_matches(']')
}

fn is_ipv4(host: &str) -> bool {
    if let Some(caps) = re_ipv4().captures(host) {
        return caps
            .iter()
            .skip(1)
            .all(|c| c.map(|m| m.as_str().parse::<u32>().map(|n| n <= 255).unwrap_or(false)).unwrap_or(false));
    }
    false
}

/// Node's net.isIP, closely enough for host filtering: IPv4 must be four
/// dotted octets ≤255; anything containing ':' is IPv6.
fn is_ip(host: &str) -> bool {
    host.contains(':') || is_ipv4(host)
}

fn origin_string(u: &Url) -> String {
    u.origin().ascii_serialization()
}

fn base_no_port(u: &Url) -> bool {
    u.port().is_none()
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.origin() == b.origin()
}

/* ---------------- security.ts ports ---------------- */

fn is_safe_upstream_url(raw: &str, allow_test_loopback: bool) -> bool {
    let u = match Url::parse(raw) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let scheme = u.scheme();
    if scheme != "https" && scheme != "http" {
        return false;
    }
    let host = strip_brackets(&u.host_str().unwrap_or("").to_lowercase()).to_string();
    if host.is_empty() || host.ends_with(".local") || host.ends_with(".internal") {
        return false;
    }
    if !allow_test_loopback {
        if host == "localhost" || host.ends_with(".localhost") || host == "127.0.0.1" || host == "::1" {
            return false;
        }
    }
    if (!allow_test_loopback && host == "::1")
        || host == "::"
        || host.starts_with("fc")
        || host.starts_with("fd")
        || host.starts_with("fe80:")
    {
        return false;
    }
    if let Some(caps) = re_ipv4().captures(&host) {
        let a: u32 = caps[1].parse().unwrap_or(0);
        let b: u32 = caps[2].parse().unwrap_or(0);
        if allow_test_loopback && a == 127 {
            return true;
        }
        if a == 0
            || a == 10
            || a == 127
            || (a == 169 && b == 254)
            || (a == 172 && (16..=31).contains(&b))
            || (a == 192 && b == 168)
            || (a == 100 && (64..=127).contains(&b))
            || a >= 224
        {
            return false;
        }
    }
    true
}

fn is_public_media_url(raw: &str, allow_test_loopback: bool) -> bool {
    let u = match Url::parse(raw) {
        Ok(u) => u,
        Err(_) => return false,
    };
    if u.scheme() != "https" {
        return false;
    }
    if !u.username().is_empty() || u.password().map(|p| !p.is_empty()).unwrap_or(false) {
        return false;
    }
    if !base_no_port(&u) {
        return false;
    }
    let host = strip_brackets(u.host_str().unwrap_or("")).to_string();
    if is_ip(&host) {
        return false;
    }
    is_safe_upstream_url(&u.to_string(), allow_test_loopback)
}

fn matches_restricted_origin(raw: &str, origin: &str, allow_test_loopback: bool) -> bool {
    let u = match Url::parse(raw) {
        Ok(u) => u,
        Err(_) => return false,
    };
    if !is_public_media_url(&u.to_string(), allow_test_loopback) {
        return false;
    }
    if origin == "*public*" {
        return true;
    }
    let allowed = match Url::parse(origin) {
        Ok(a) => a,
        Err(_) => return false,
    };
    allowed.scheme() == "https"
        && origin_string(&allowed) == origin
        && allowed.username().is_empty()
        && allowed.password().map(|p| p.is_empty()).unwrap_or(true)
        && same_origin(&u, &allowed)
}

fn is_anonymous_segment_url(raw: &str, require_https: bool, allow_test_http: bool, allow_test_loopback: bool) -> bool {
    if !is_safe_upstream_url(raw, allow_test_loopback) {
        return false;
    }
    if re_ip_bound_token().is_match(raw) {
        return false;
    }
    let u = match Url::parse(raw) {
        Ok(u) => u,
        Err(_) => return false,
    };
    if require_https && !allow_test_http && u.scheme() != "https" {
        return false;
    }
    if !u.username().is_empty() || u.password().map(|p| !p.is_empty()).unwrap_or(false) {
        return false;
    }
    let host = u.host_str().unwrap_or("").to_lowercase();
    let path = u.path().to_string();
    let search = u
        .query()
        .map(|q| format!("?{}", q))
        .unwrap_or_default();
    if re_host_deny().is_match(&host) {
        return false;
    }
    if re_path_deny().is_match(&path) {
        return false;
    }
    if re_query_deny().is_match(&search) {
        return false;
    }
    let decoded = percent_decode(&search).unwrap_or(search.clone());
    if re_host_deny().is_match(&decoded) {
        return false;
    }
    true
}

/* ---------------- relay.ts ports ---------------- */

fn normalize_uri_reference(raw: &str) -> String {
    re_normalize_escapes().replace_all(raw.trim(), "$1").into_owned()
}

fn resolve_hls_child_url(raw_ref: &str, base_url: &Url) -> napi::Result<String> {
    let mut child = base_url
        .join(&normalize_uri_reference(raw_ref))
        .map_err(|_| napi::Error::from_reason("unresolvable child url"))?;
    if child.origin() == base_url.origin()
        && re_rousav_host().is_match(base_url.host_str().unwrap_or(""))
    {
        let key = base_url
            .query_pairs()
            .find(|(k, _)| k == "api_key")
            .or_else(|| base_url.query_pairs().find(|(k, _)| k == "apikey"))
            .map(|(_, v)| v.into_owned());
        if let Some(key) = key {
            let has = child
                .query_pairs()
                .any(|(k, _)| k == "api_key" || k == "apikey");
            if !has {
                let mut pairs: Vec<(String, String)> = child
                    .query_pairs()
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect();
                pairs.push(("api_key".to_string(), key));
                let qs = url::form_urlencoded::Serializer::new(String::new())
                    .extend_pairs(pairs)
                    .finish();
                child.set_query(Some(&qs));
            }
        }
    }
    Ok(child.to_string())
}

fn headers_for_manifest_child(
    headers: Option<&HashMap<String, String>>,
    manifest_origin: &Origin,
    child_origin: &Origin,
) -> Option<HashMap<String, String>> {
    let headers = headers?;
    if manifest_origin == child_origin {
        return Some(headers.clone());
    }
    let safe: HashMap<String, String> = headers
        .iter()
        .filter(|(name, _)| {
            let lower = name.to_lowercase();
            !["cookie", "authorization", "proxy-authorization", "x-api-key"].contains(&lower.as_str())
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if safe.is_empty() {
        None
    } else {
        Some(safe)
    }
}

use url::Origin;

fn segment_origin_bucket_key(raw_url: &str) -> String {
    match Url::parse(raw_url) {
        Ok(u) => {
            let first_seg = u
                .path()
                .split('/')
                .filter(|s| !s.is_empty())
                .next()
                .unwrap_or("");
            format!("{}/{}", origin_string(&u).to_lowercase(), first_seg)
        }
        Err(_) => raw_url.to_string(),
    }
}

fn infer_child_kind(tag_line: &str, resolved_url: &str, expect_variant_playlist: bool) -> &'static str {
    if expect_variant_playlist {
        return "m";
    }
    if re_key_tag().is_match(tag_line) {
        return "k";
    }
    if re_iframe_stream_inf().is_match(tag_line) {
        return "m";
    }
    if re_media_tag().is_match(tag_line) {
        if re_subtitles_type().is_match(tag_line) && re_text_ext().is_match(resolved_url) {
            return "s";
        }
        return "m";
    }
    if re_m3u8_ext().is_match(resolved_url) || re_nested_m().is_match(resolved_url) {
        if !re_has_s_param().is_match(resolved_url) {
            return "m";
        }
    }
    if re_text_ext().is_match(resolved_url) {
        return "s";
    }
    "a"
}

/* ---------------- sealStreamTicket port (AES-256-GCM) ---------------- */

const COMP_FLAG_RAW: u8 = 0x00;
const COMP_FLAG_DEFLATE: u8 = 0x01;

fn now_unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn deflate_raw(json_bytes: &[u8]) -> napi::Result<Vec<u8>> {
    let mut encoder = flate2::read::DeflateEncoder::new(json_bytes, flate2::Compression::new(6));
    let mut out = Vec::with_capacity(json_bytes.len() / 2 + 64);
    encoder
        .read_to_end(&mut out)
        .map_err(|_| napi::Error::from_reason("deflate failed"))?;
    Ok(out)
}

/// Mirror sealStreamTicket: flag byte, optional raw-deflate, AES-256-GCM with a
/// random 12-byte IV, base64url(iv || tag || ct). The IV randomness is the only
/// intended difference from a same-input TS call; content is equivalent.
fn seal_stream_ticket(
    secret: &[u8],
    abs_url: &str,
    child_headers: Option<&HashMap<String, String>>,
    kind: &str,
    restricted_origin: Option<&str>,
    restricted_expiry: Option<i64>,
    viewer_binding: Option<&str>,
    force_proxy: Option<bool>,
) -> napi::Result<String> {
    let mut obj = Map::new();
    obj.insert("u".to_string(), Value::String(abs_url.to_string()));
    if let Some(h) = child_headers {
        let mut hm = Map::new();
        for (k, v) in h {
            hm.insert(k.clone(), Value::String(v.clone()));
        }
        obj.insert("h".to_string(), Value::Object(hm));
    }
    obj.insert("k".to_string(), Value::String(kind.to_string()));
    if let Some(binding) = viewer_binding {
        obj.insert("vb".to_string(), Value::String(binding.to_string()));
    }
    let mut exp_set = false;
    if let Some(ro) = restricted_origin {
        obj.insert("ro".to_string(), Value::String(ro.to_string()));
        if let Some(re) = restricted_expiry {
            obj.insert("exp".to_string(), Value::Number(re.into()));
            exp_set = true;
        }
    }
    if force_proxy == Some(true) && kind == "m" {
        obj.insert("fp".to_string(), Value::Number(1.into()));
    }
    if !exp_set {
        obj.insert("exp".to_string(), Value::Number((now_unix_secs() + 14_400).into()));
    }
    let json_bytes = serde_json::to_vec(&Value::Object(obj))
        .map_err(|_| napi::Error::from_reason("ticket json failed"))?;

    let use_deflate = json_bytes.len() > 140;
    let body = if use_deflate { deflate_raw(&json_bytes)? } else { json_bytes };
    let mut plain = Vec::with_capacity(1 + body.len());
    plain.push(if use_deflate { COMP_FLAG_DEFLATE } else { COMP_FLAG_RAW });
    plain.extend_from_slice(&body);

    let cipher = Aes256Gcm::new_from_slice(secret)
        .map_err(|_| napi::Error::from_reason("secret must be 32 bytes"))?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let ct = cipher
        .encrypt(Nonce::from_slice(&iv), plain.as_ref())
        .map_err(|_| napi::Error::from_reason("encrypt failed"))?;

    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&iv);
    out.extend_from_slice(&ct[ct.len() - 16..]); // auth tag
    out.extend_from_slice(&ct[..ct.len() - 16]); // ciphertext
    Ok(URL_SAFE_NO_PAD.encode(&out))
}

/* ---------------- wrapUrl + line pipeline ---------------- */

#[allow(clippy::too_many_arguments)]
fn wrap_url(
    raw_ref: &str,
    kind: &str,
    base_url: &Url,
    base_url_str: &str,
    headers: Option<&HashMap<String, String>>,
    secret: &[u8],
    stream_path: &str,
    options: &HlsCoreOptions,
) -> napi::Result<String> {
    let trimmed = normalize_uri_reference(raw_ref);
    if trimmed.is_empty() || trimmed.starts_with("data:") {
        return Ok(raw_ref.to_string());
    }
    let abs = match resolve_hls_child_url(&trimmed, base_url) {
        Ok(a) => a,
        Err(_) => {
            return Ok(if options.restricted_origin.is_some() {
                String::new()
            } else {
                raw_ref.to_string()
            })
        }
    };
    let loopback = options.allow_test_loopback.unwrap_or(false);
    let safe = is_safe_upstream_url(&abs, loopback);
    let ro_ok = match &options.restricted_origin {
        Some(ro) => matches_restricted_origin(&abs, ro, loopback),
        None => true,
    };
    if !safe || !ro_ok {
        return Ok(String::new());
    }
    if kind == "a" && options.force_proxy != Some(true) && options.viewer_binding.is_none() {
        if let Some(buckets) = &options.allowed_offload_buckets {
            if !buckets.is_empty()
                && is_anonymous_segment_url(
                    &abs,
                    options.offload_require_https.unwrap_or(true),
                    options.allow_test_http.unwrap_or(false),
                    loopback,
                )
            {
                let key = segment_origin_bucket_key(&abs);
                if buckets.contains(&key) {
                    return Ok(abs);
                }
            }
        }
    }
    let child_origin = abs.parse::<Url>().map(|u| u.origin()).unwrap_or_else(|_| base_url.origin());
    let child_headers = headers_for_manifest_child(headers, &base_url.origin(), &child_origin);
    let ticket = seal_stream_ticket(
        secret,
        &abs,
        child_headers.as_ref(),
        kind,
        options.restricted_origin.as_deref(),
        options.restricted_expiry,
        options.viewer_binding.as_deref(),
        options.force_proxy,
    )?;
    Ok(format!("{}?t={}", stream_path, ticket))
}

#[napi(object)]
#[derive(Clone, Default)]
pub struct HlsCoreOptions {
    pub force_proxy: Option<bool>,
    pub restricted_origin: Option<String>,
    pub restricted_expiry: Option<i64>,
    pub viewer_binding: Option<String>,
    pub allowed_offload_buckets: Option<Vec<String>>,
    pub offload_require_https: Option<bool>,
    /// Mirrors ELFURA_ALLOW_HTTP_OFFLOAD_TEST === '1' && NODE_ENV === 'test'.
    pub allow_test_http: Option<bool>,
    /// Mirrors ELFURA_ALLOW_LOOPBACK_TEST === '1' && NODE_ENV === 'test'.
    pub allow_test_loopback: Option<bool>,
}

#[napi(js_name = "supportsViewerBinding")]
pub fn supports_viewer_binding() -> bool {
    true
}

#[napi(js_name = "rewriteHlsCore")]
pub fn rewrite_hls_core(
    lines: Vec<String>,
    base_url: String,
    headers: Option<HashMap<String, String>>,
    secret: Buffer,
    stream_path: Option<String>,
    options: Option<HlsCoreOptions>,
) -> napi::Result<String> {
    let options = options.unwrap_or_default();
    let stream_path = stream_path.unwrap_or_else(|| "/api/v1/stream".to_string());
    let secret = secret.as_ref();
    if secret.len() != 32 {
        return Err(napi::Error::from_reason("secret must be 32 bytes"));
    }
    let base_u = Url::parse(&base_url).map_err(|_| napi::Error::from_reason("base url"))?;
    let headers = headers.as_ref();

    let is_base_hevc = re_hevc_hint().is_match(&base_url)
        || base_u
            .query_pairs()
            .find(|(k, _)| k == "url")
            .map(|(_, v)| re_hevc_hint().is_match(&v))
            .unwrap_or(false);

    let mut expect_variant_uri = false;
    let mut out: Vec<String> = Vec::with_capacity(lines.len());

    for (line_idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim().to_string();
        if trimmed.is_empty() {
            out.push(line.clone());
            continue;
        }

        if trimmed.starts_with('#') {
            let is_stream_inf = re_stream_inf().is_match(&trimmed);
            let mut working_line = line.clone();
            if is_stream_inf {
                expect_variant_uri = true;
                if !re_codecs_present().is_match(&trimmed) {
                    let next_non_empty = lines[line_idx + 1..]
                        .iter()
                        .find(|n| {
                            let t = n.trim();
                            !t.is_empty() && !t.starts_with('#')
                        })
                        .cloned()
                        .unwrap_or_default();
                    let mut next_hevc = is_base_hevc || re_hevc_hint().is_match(&next_non_empty);
                    if !next_hevc && !next_non_empty.is_empty() {
                        if let Ok(nu) = base_u.join(next_non_empty.trim()) {
                            let inner = nu
                                .query_pairs()
                                .find(|(k, _)| k == "url")
                                .map(|(_, v)| v.into_owned())
                                .unwrap_or_default();
                            next_hevc = re_hevc_hint().is_match(&inner);
                        }
                    }
                    if next_hevc {
                        working_line =
                            format!("{},CODECS=\"hvc1.1.6.L120.90,mp4a.40.2\"", trimmed);
                    }
                }
            }

            if !working_line.contains("URI=\"") {
                out.push(working_line);
                continue;
            }
            let replaced = re_uri_attr().replace_all(&working_line, |caps: &regex::Captures| {
                let uri_val = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                let abs = base_u
                    .join(uri_val)
                    .map(|u| u.to_string())
                    .unwrap_or_else(|_| uri_val.to_string());
                let kind = infer_child_kind(&working_line, &abs, false);
                match wrap_url(
                    uri_val, &kind, &base_u, &base_url, headers, secret, &stream_path, &options,
                ) {
                    Ok(proxied) => {
                        if proxied.is_empty() {
                            "URI=\"\"".to_string()
                        } else {
                            format!("URI=\"{}\"", proxied)
                        }
                    }
                    Err(_) => "URI=\"\"".to_string(),
                }
            });
            out.push(replaced.into_owned());
        } else {
            let abs = base_u
                .join(&trimmed)
                .map(|u| u.to_string())
                .unwrap_or_else(|_| trimmed.clone());
            let kind = infer_child_kind("", &abs, expect_variant_uri);
            expect_variant_uri = false;
            out.push(wrap_url(
                &trimmed, &kind, &base_u, &base_url, headers, secret, &stream_path, &options,
            )?);
        }
    }

    Ok(out.join("\n"))
}
