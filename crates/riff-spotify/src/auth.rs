//! OAuth 2.0 Authorization Code + PKCE in the system browser with a loopback redirect.
//!
//! Two clients can be used:
//! - the default **keymaster** client (the one librespot and Spotify's own desktop app use). It is
//!   the only client whose tokens the access points accept for streaming, and its Web API quota is
//!   "extended" (no Development-Mode restrictions). Zero setup for the user.
//! - optionally the user's **own** Spotify Developer app (Client ID from settings), used only for
//!   Web API calls when the shared keymaster quota keeps answering 429.
//!
//! Tokens are stored as JSON in `data/spotify/` (portable data dir, gitignored). Never logged:
//! [`StoredToken`]'s `Debug` redacts the secrets.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context};
use riff_core::i18n::{tr, tr_args};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::Digest;

/// Spotify's desktop "keymaster" client id (also librespot's default `SessionConfig::client_id`).
pub const KEYMASTER_CLIENT_ID: &str = "65b708073fc0480ea92a077233ca87bd";
/// Redirect registered for the keymaster client (librespot's default `--oauth-port`).
pub const KEYMASTER_REDIRECT: &str = "http://127.0.0.1:5588/login";
/// Redirect the user must register in their own developer app.
pub const CUSTOM_REDIRECT: &str = "http://127.0.0.1:43219/callback";

/// Scopes: `streaming` for librespot, the rest read-only Web API access.
pub const SCOPES: &[&str] = &[
    "streaming",
    "user-read-private",
    "playlist-read-private",
    "playlist-read-collaborative",
    "user-library-read",
    "user-follow-read",
    "user-top-read",
    "user-read-recently-played",
];

const AUTH_URL: &str = "https://accounts.spotify.com/authorize";
pub const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredToken {
    pub client_id: String,
    pub access_token: String,
    pub refresh_token: String,
    /// Unix seconds.
    pub expires_at: i64,
    #[serde(default)]
    pub scopes: Vec<String>,
}

impl std::fmt::Debug for StoredToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredToken")
            .field("client_id", &self.client_id)
            .field("access_token", &"<redacted>")
            .field("refresh_token", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

pub fn now_unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

impl StoredToken {
    /// True when the access token expires within `margin` seconds.
    pub fn expires_within(&self, margin: i64) -> bool {
        self.expires_at - margin <= now_unix()
    }

    pub fn load(path: &Path) -> Option<StoredToken> {
        let b = std::fs::read(path).ok()?;
        serde_json::from_slice(&b).ok()
    }

    pub fn save(&self, path: &Path) -> anyhow::Result<()> {
        crate::store::write_atomic(path, &serde_json::to_vec_pretty(self)?)
    }
}

/// PKCE verifier (43..128 unreserved chars) and its S256 challenge.
pub fn pkce_pair() -> (String, String) {
    use rand::Rng;
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    let mut rng = rand::rng();
    let verifier: String = (0..64).map(|_| CHARS[rng.random_range(0..CHARS.len())] as char).collect();
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

pub fn random_state() -> String {
    use rand::Rng;
    let mut rng = rand::rng();
    (0..24).map(|_| format!("{:x}", rng.random_range(0..16u8))).collect()
}

pub fn authorize_url(client_id: &str, redirect: &str, scopes: &[&str], challenge: &str, state: &str) -> String {
    let mut u = url::Url::parse(AUTH_URL).expect("static url");
    u.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", redirect)
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", challenge)
        .append_pair("state", state)
        .append_pair("scope", &scopes.join(" "));
    u.to_string()
}

/// `http://127.0.0.1:5588/login` → ("127.0.0.1:5588", "/login").
pub fn redirect_parts(redirect: &str) -> anyhow::Result<(String, String)> {
    let u = url::Url::parse(redirect).context("bad redirect uri")?;
    let host = u.host_str().ok_or_else(|| anyhow!("redirect uri without host"))?;
    let port = u.port().ok_or_else(|| anyhow!("redirect uri without port"))?;
    Ok((format!("{host}:{port}"), u.path().to_string()))
}

/// The page the browser shows after the redirect (UI language).
fn result_page(ok: bool) -> String {
    let (title, text) = if ok {
        (tr("spotify.auth.doneTitle", "Done"), tr("spotify.auth.doneText", "Riff is connected to Spotify. You can close this window."))
    } else {
        (tr("spotify.auth.failTitle", "Sign-in failed"), tr("spotify.auth.failText", "Go back to Riff and try again."))
    };
    let lang = riff_core::i18n::lang();
    format!(
        "<!doctype html><html lang=\"{}\"><meta charset=utf-8><title>Riff</title>\
<body style=\"font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:90vh\">\
<div><h2>{}</h2><p>{}</p></div>",
        html_escape(&lang),
        html_escape(&title),
        html_escape(&text)
    )
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn respond(mut s: &TcpStream, status: &str, body: &str) {
    let r = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = s.write_all(r.as_bytes());
    let _ = s.flush();
}

/// Parse the request target of a callback (`/login?code=..&state=..`). Returns the code.
pub fn parse_callback(target: &str, path: &str, state: &str) -> Result<Option<String>, String> {
    let u = url::Url::parse(&format!("http://localhost{target}")).map_err(|e| e.to_string())?;
    if u.path() != path {
        return Ok(None); // favicon or anything else — keep waiting
    }
    let q: std::collections::HashMap<String, String> = u.query_pairs().into_owned().collect();
    // Only the redirect of OUR authorize request knows the state. Anything else that hits the
    // loopback port (another local program, a stale browser tab, a forged `error=`) is ignored
    // and the login keeps waiting — it must not be able to abort or hijack it.
    if q.get("state").map(String::as_str) != Some(state) {
        return Ok(None);
    }
    if let Some(e) = q.get("error") {
        return Err(if e == "access_denied" { tr("spotify.auth.denied", "Access was not granted in the browser") } else { format!("Spotify: {e}") });
    }
    q.get("code").cloned().map(Some).ok_or_else(|| tr("spotify.auth.noCode", "the answer has no authorization code"))
}

/// First line of an HTTP request, or None when the client is too slow / sends garbage. Bounded in
/// time (`budget` in total, however slowly the bytes trickle in) and size, so a stuck local client
/// cannot stall the login loop past its timeout or its cancel flag.
fn read_request_line(stream: &TcpStream, budget: Duration) -> Option<String> {
    const MAX: usize = 8192;
    let t0 = Instant::now();
    let mut r = BufReader::new(stream);
    let mut line = Vec::new();
    loop {
        let left = budget.checked_sub(t0.elapsed()).filter(|d| !d.is_zero())?;
        stream.set_read_timeout(Some(left)).ok()?; // a timeout ends the budget → None on the next turn
        let (used, done) = match r.fill_buf() {
            Ok([]) => return None, // closed before a full line
            Ok(buf) => match buf.iter().position(|b| *b == b'\n') {
                Some(i) => {
                    line.extend_from_slice(&buf[..i]);
                    (i + 1, true)
                }
                None => {
                    line.extend_from_slice(buf);
                    (buf.len(), false)
                }
            },
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut | std::io::ErrorKind::Interrupted) => continue,
            Err(_) => return None,
        };
        r.consume(used);
        if done {
            return String::from_utf8(line).ok();
        }
        if line.len() > MAX {
            return None;
        }
    }
}

/// Listen on the loopback redirect until the browser comes back with `?code=`.
/// Cancellable via `cancel`; gives up after `timeout`.
pub fn wait_for_code(listener: &TcpListener, path: &str, state: &str, cancel: &AtomicBool, timeout: Duration) -> anyhow::Result<String> {
    listener.set_nonblocking(true)?;
    let t0 = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            bail!(tr("spotify.auth.cancelled", "sign-in cancelled"));
        }
        if t0.elapsed() > timeout {
            bail!(tr("spotify.auth.timedOut", "sign-in timed out"));
        }
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false)?;
                let Some(line) = read_request_line(&stream, Duration::from_secs(3)) else { continue };
                let target = line.split_whitespace().nth(1).unwrap_or("/");
                match parse_callback(target, path, state) {
                    Ok(Some(code)) => {
                        respond(&stream, "200 OK", &result_page(true));
                        return Ok(code);
                    }
                    Ok(None) => respond(&stream, "404 Not Found", ""),
                    Err(e) => {
                        respond(&stream, "400 Bad Request", &result_page(false));
                        bail!(e);
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(e.into()),
        }
    }
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Deserialize)]
struct TokenErr {
    #[serde(default)]
    error: String,
    #[serde(default)]
    error_description: String,
}

/// Why a token request failed. Only [`AuthError::Rejected`] means the stored refresh token is dead.
#[derive(Debug, PartialEq)]
pub enum AuthError {
    /// `invalid_grant`: the refresh token / authorization code is revoked or expired → re-login.
    Rejected(String),
    /// The token endpoint could not answer properly right now (network error, 429, 5xx, garbage).
    /// The stored token is NOT affected — try again later (`retry_after` seconds when the server said so).
    Unavailable { reason: String, retry_after: Option<u64>, rate_limited: bool },
    /// Any other refusal (wrong client id / redirect, bad request …): a configuration problem,
    /// not a dead token — nothing is deleted.
    Refused(String),
}

/// User-facing (UI language): these errors reach the Spotify view.
impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let s = match self {
            AuthError::Rejected(d) => tr_args("spotify.auth.rejected", "Spotify rejected the authorization: {detail}", &[("detail", d)]),
            AuthError::Unavailable { reason, .. } => {
                tr_args("spotify.auth.serverUnavailable", "the Spotify authorization server is unavailable ({reason})", &[("reason", reason)])
            }
            AuthError::Refused(d) => tr_args("spotify.auth.refused", "Spotify refused the authorization: {detail}", &[("detail", d)]),
        };
        f.write_str(&s)
    }
}

impl std::error::Error for AuthError {}

/// Map a non-2xx answer of the token endpoint to an [`AuthError`].
///
/// Spotify answers `400 {"error":"invalid_grant"}` for a revoked/expired refresh token (and for a
/// used authorization code). Everything else — 429, 5xx, an HTML error page from a proxy, a 400
/// with another error code — must not log the user out.
pub fn classify_token_error(status: u16, body: &[u8], retry_after: Option<&str>) -> AuthError {
    let e: Option<TokenErr> = serde_json::from_slice(body).ok();
    let (code, desc) = e.map(|e| (e.error, e.error_description)).unwrap_or_default();
    let text = format!("{code} {desc}").trim().to_string();
    let retry_after = retry_after.and_then(|s| s.trim().parse::<u64>().ok());
    match status {
        400 | 401 if code == "invalid_grant" => AuthError::Rejected(text),
        429 => AuthError::Unavailable { reason: "429".into(), retry_after, rate_limited: true },
        500..=599 => AuthError::Unavailable { reason: status.to_string(), retry_after, rate_limited: false },
        _ if text.is_empty() => AuthError::Refused(format!("HTTP {status}")),
        _ => AuthError::Refused(text),
    }
}

fn unavailable(reason: &str) -> anyhow::Error {
    AuthError::Unavailable { reason: reason.into(), retry_after: None, rate_limited: false }.into()
}

async fn token_request(http: &reqwest::Client, token_url: &str, client_id: &str, form: &[(&str, &str)], old_refresh: Option<&str>) -> anyhow::Result<StoredToken> {
    // `without_url`: never put request details into an error that may be logged.
    let resp = http.post(token_url).form(form).send().await.map_err(|e| {
        log::debug!("spotify: token endpoint: {}", e.without_url());
        unavailable(&tr("spotify.auth.noNetwork", "no network"))
    })?;
    let status = resp.status();
    let retry_after = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_string);
    let body = resp.bytes().await.map_err(|_| unavailable(&tr("spotify.auth.connectionLost", "connection lost")))?;
    if !status.is_success() {
        bail!(classify_token_error(status.as_u16(), &body, retry_after.as_deref()));
    }
    // A 200 that is not a token (captive portal, proxy page) is a transient problem too.
    let t: TokenResponse = serde_json::from_slice(&body).map_err(|_| unavailable(&tr("spotify.auth.unexpectedAnswer", "unexpected answer")))?;
    if t.access_token.is_empty() {
        return Err(unavailable(&tr("spotify.auth.emptyToken", "empty token")));
    }
    Ok(StoredToken {
        client_id: client_id.to_string(),
        access_token: t.access_token,
        refresh_token: t.refresh_token.filter(|r| !r.is_empty()).or_else(|| old_refresh.map(str::to_string)).unwrap_or_default(),
        expires_at: now_unix() + t.expires_in.unwrap_or(3600),
        scopes: t.scope.map(|s| s.split(' ').map(str::to_string).collect()).unwrap_or_default(),
    })
}

pub async fn exchange_code(http: &reqwest::Client, token_url: &str, client_id: &str, code: &str, redirect: &str, verifier: &str) -> anyhow::Result<StoredToken> {
    token_request(
        http,
        token_url,
        client_id,
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect),
            ("client_id", client_id),
            ("code_verifier", verifier),
        ],
        None,
    )
    .await
}

/// New access token from the refresh token. Errors are [`AuthError`]s (downcast to decide what to do).
pub async fn refresh(http: &reqwest::Client, token_url: &str, tok: &StoredToken) -> anyhow::Result<StoredToken> {
    if tok.refresh_token.is_empty() {
        bail!(AuthError::Rejected("no refresh token".into()));
    }
    token_request(
        http,
        token_url,
        &tok.client_id,
        &[("grant_type", "refresh_token"), ("refresh_token", &tok.refresh_token), ("client_id", &tok.client_id)],
        Some(&tok.refresh_token),
    )
    .await
}

/// Delay before the next token-endpoint attempt after `failures` consecutive transient failures
/// (5 s, 15 s, 30 s, 60 s, 2 min, then 5 min), or the server's `Retry-After` when it is longer
/// (capped at 10 min).
pub fn refresh_backoff_secs(failures: u32, retry_after: Option<u64>) -> u64 {
    const STEPS: [u64; 6] = [5, 15, 30, 60, 120, 300];
    let base = STEPS[(failures.saturating_sub(1) as usize).min(STEPS.len() - 1)];
    base.max(retry_after.unwrap_or(0)).min(600)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_is_valid() {
        let (v, c) = pkce_pair();
        assert_eq!(v.len(), 64);
        assert!(v.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b)));
        // RFC 7636 appendix B vector.
        let c2 = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(sha2::Sha256::digest(b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"));
        assert_eq!(c2, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        assert_eq!(c.len(), 43);
    }

    #[test]
    fn authorize_url_has_params() {
        let u = authorize_url("cid", KEYMASTER_REDIRECT, SCOPES, "chal", "st");
        let p = url::Url::parse(&u).unwrap();
        let q: std::collections::HashMap<_, _> = p.query_pairs().into_owned().collect();
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:5588/login");
        assert_eq!(q["code_challenge_method"], "S256");
        assert!(q["scope"].contains("streaming"));
    }

    #[test]
    fn callback_parsing() {
        assert_eq!(parse_callback("/login?code=abc&state=s1", "/login", "s1"), Ok(Some("abc".into())));
        assert_eq!(parse_callback("/favicon.ico", "/login", "s1"), Ok(None));
        // A request without OUR state is not our redirect: ignored, the login keeps waiting.
        assert_eq!(parse_callback("/login?code=abc&state=bad", "/login", "s1"), Ok(None));
        assert_eq!(parse_callback("/login?error=access_denied", "/login", "s1"), Ok(None));
        assert_eq!(parse_callback("/login?error=access_denied&state=nope", "/login", "s1"), Ok(None));
        assert!(parse_callback("/login?error=access_denied&state=s1", "/login", "s1").is_err());
        assert!(parse_callback("/login?state=s1", "/login", "s1").is_err());
        assert_eq!(redirect_parts(CUSTOM_REDIRECT).unwrap(), ("127.0.0.1:43219".into(), "/callback".into()));
    }

    #[test]
    fn loopback_flow() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let h = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(b"GET /favicon.ico HTTP/1.1\r\n\r\n").unwrap();
            drop(s);
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(b"GET /cb?code=XYZ&state=st HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
            let mut out = String::new();
            let _ = std::io::Read::read_to_string(&mut s, &mut out);
            out
        });
        let cancel = AtomicBool::new(false);
        let code = wait_for_code(&l, "/cb", "st", &cancel, Duration::from_secs(10)).unwrap();
        assert_eq!(code, "XYZ");
        assert!(h.join().unwrap().starts_with("HTTP/1.1 200"));
    }

    #[test]
    fn slow_or_stray_clients_do_not_stall_or_abort_the_login() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let h = std::thread::spawn(move || {
            // 1) connects and never sends a full line; 2) forged error without the state; 3) the real redirect.
            let mut stuck = TcpStream::connect(addr).unwrap();
            stuck.write_all(b"GET /cb?co").unwrap();
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(b"GET /cb?error=access_denied HTTP/1.1\r\n\r\n").unwrap();
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(b"GET /cb?code=OK&state=st HTTP/1.1\r\n\r\n").unwrap();
            let mut out = String::new();
            let _ = std::io::Read::read_to_string(&mut s, &mut out);
            drop(stuck);
            out
        });
        let cancel = AtomicBool::new(false);
        let t0 = Instant::now();
        let code = wait_for_code(&l, "/cb", "st", &cancel, Duration::from_secs(20)).unwrap();
        assert_eq!(code, "OK");
        assert!(t0.elapsed() < Duration::from_secs(10), "the stuck client is dropped after its 3 s budget");
        assert!(h.join().unwrap().starts_with("HTTP/1.1 200"));
    }

    #[test]
    fn token_errors_are_classified() {
        use AuthError::*;
        // Only invalid_grant kills the stored token.
        assert!(matches!(classify_token_error(400, br#"{"error":"invalid_grant","error_description":"Refresh token revoked"}"#, None), Rejected(m) if m.contains("revoked")));
        // Rate limit / server trouble / proxies: transient, token untouched.
        assert_eq!(classify_token_error(429, b"", Some("17")), Unavailable { reason: "429".into(), retry_after: Some(17), rate_limited: true });
        for st in [500, 502, 503, 504] {
            assert!(matches!(classify_token_error(st, b"<html>Bad gateway</html>", None), Unavailable { rate_limited: false, .. }), "{st}");
        }
        // invalid_grant in a 5xx body is still a server problem.
        assert!(matches!(classify_token_error(503, br#"{"error":"invalid_grant"}"#, None), Unavailable { .. }));
        // Other refusals: a config problem, not a dead token.
        assert_eq!(classify_token_error(400, br#"{"error":"invalid_client","error_description":"Invalid client"}"#, None), Refused("invalid_client Invalid client".into()));
        assert_eq!(classify_token_error(403, b"nope", None), Refused("HTTP 403".into()));
    }

    #[test]
    fn backoff_grows_and_respects_retry_after() {
        assert_eq!([1, 2, 3, 4, 5, 6, 60].map(|n| refresh_backoff_secs(n, None)), [5, 15, 30, 60, 120, 300, 300]);
        assert_eq!(refresh_backoff_secs(0, None), 5);
        assert_eq!(refresh_backoff_secs(1, Some(40)), 40);
        assert_eq!(refresh_backoff_secs(1, Some(100_000)), 600);
    }

    #[test]
    fn token_debug_redacts() {
        let t = StoredToken { client_id: "c".into(), access_token: "SECRET1".into(), refresh_token: "SECRET2".into(), expires_at: 0, scopes: vec![] };
        let s = format!("{t:?}");
        assert!(!s.contains("SECRET"));
    }
}
