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
const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";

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

const DONE_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Riff</title>\
<body style=\"font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:90vh\">\
<div><h2>Готово</h2><p>Riff подключён к Spotify. Это окно можно закрыть.</p></div>";
const FAIL_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Riff</title>\
<body style=\"font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:90vh\">\
<div><h2>Вход не выполнен</h2><p>Вернитесь в Riff и попробуйте ещё раз.</p></div>";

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
    if let Some(e) = q.get("error") {
        return Err(if e == "access_denied" { "Доступ не разрешён в браузере".into() } else { format!("Spotify: {e}") });
    }
    if q.get("state").map(String::as_str) != Some(state) {
        return Err("неверный state в ответе авторизации".into());
    }
    q.get("code").cloned().map(Some).ok_or_else(|| "в ответе нет кода авторизации".into())
}

/// Listen on the loopback redirect until the browser comes back with `?code=`.
/// Cancellable via `cancel`; gives up after `timeout`.
pub fn wait_for_code(listener: &TcpListener, path: &str, state: &str, cancel: &AtomicBool, timeout: Duration) -> anyhow::Result<String> {
    listener.set_nonblocking(true)?;
    let t0 = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            bail!("вход отменён");
        }
        if t0.elapsed() > timeout {
            bail!("время ожидания входа истекло");
        }
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false)?;
                stream.set_read_timeout(Some(Duration::from_secs(5)))?;
                let mut line = String::new();
                if BufReader::new(&stream).read_line(&mut line).is_err() {
                    continue;
                }
                let target = line.split_whitespace().nth(1).unwrap_or("/");
                match parse_callback(target, path, state) {
                    Ok(Some(code)) => {
                        respond(&stream, "200 OK", DONE_PAGE);
                        return Ok(code);
                    }
                    Ok(None) => respond(&stream, "404 Not Found", ""),
                    Err(e) => {
                        respond(&stream, "400 Bad Request", FAIL_PAGE);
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

async fn token_request(http: &reqwest::Client, client_id: &str, form: &[(&str, &str)], old_refresh: Option<&str>) -> anyhow::Result<StoredToken> {
    let resp = http.post(TOKEN_URL).form(form).send().await.context("token endpoint unreachable")?;
    let status = resp.status();
    let body = resp.bytes().await?;
    if !status.is_success() {
        let e: TokenErr = serde_json::from_slice(&body).unwrap_or(TokenErr { error: status.to_string(), error_description: String::new() });
        bail!(AuthError::Rejected(format!("{} {}", e.error, e.error_description).trim().to_string()));
    }
    let t: TokenResponse = serde_json::from_slice(&body).context("bad token response")?;
    Ok(StoredToken {
        client_id: client_id.to_string(),
        access_token: t.access_token,
        refresh_token: t.refresh_token.or_else(|| old_refresh.map(str::to_string)).unwrap_or_default(),
        expires_at: now_unix() + t.expires_in.unwrap_or(3600),
        scopes: t.scope.map(|s| s.split(' ').map(str::to_string).collect()).unwrap_or_default(),
    })
}

pub async fn exchange_code(http: &reqwest::Client, client_id: &str, code: &str, redirect: &str, verifier: &str) -> anyhow::Result<StoredToken> {
    token_request(
        http,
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

pub async fn refresh(http: &reqwest::Client, tok: &StoredToken) -> anyhow::Result<StoredToken> {
    if tok.refresh_token.is_empty() {
        bail!(AuthError::Rejected("no refresh token".into()));
    }
    token_request(
        http,
        &tok.client_id,
        &[("grant_type", "refresh_token"), ("refresh_token", &tok.refresh_token), ("client_id", &tok.client_id)],
        Some(&tok.refresh_token),
    )
    .await
}

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    /// The token endpoint refused (revoked refresh token, wrong client id/redirect …) → re-login.
    #[error("Spotify отклонил авторизацию: {0}")]
    Rejected(String),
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
        assert!(parse_callback("/login?code=abc&state=bad", "/login", "s1").is_err());
        assert!(parse_callback("/login?error=access_denied&state=s1", "/login", "s1").is_err());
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
    fn token_debug_redacts() {
        let t = StoredToken { client_id: "c".into(), access_token: "SECRET1".into(), refresh_token: "SECRET2".into(), expires_at: 0, scopes: vec![] };
        let s = format!("{t:?}");
        assert!(!s.contains("SECRET"));
    }
}
