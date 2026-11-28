//! riff-spotify — Spotify inside Riff (M7).
//!
//! - **Auth** ([`auth`]): OAuth PKCE in the system browser with Spotify's keymaster client id (the one
//!   librespot uses), so one login gives both a librespot streaming session and Web API access. An
//!   optional user-owned Client ID can be configured for Web API calls only.
//! - **Library** (Web API, [`webapi`]): playlists, playlist items, saved tracks/albums, album tracks,
//!   artist top tracks, search. 429/401/5xx handled; everything cached on disk ([`store`]) so the view
//!   opens instantly and works offline (read-only).
//! - **Playback** ([`decoder`]): `spotify:track:<id>` is registered as a riff-engine decoder scheme, so
//!   Spotify audio goes through Riff's own pipeline (EQ, ReplayGain, WASAPI exclusive, viz, gapless).
//! - **Identity**: Spotify tracks get negative `TrackId`s from an append-only URI map persisted in
//!   `data/spotify/ids.json`; their synthesized `Track`s live in `tracks.json`.
//!
//! All public methods are blocking (call from a worker thread); async work runs on an internal tokio
//! runtime. Secrets (tokens, credentials) are never logged.

pub mod auth;
pub mod decoder;
pub mod store;
pub mod webapi;

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use librespot_core::authentication::Credentials;
use librespot_core::cache::Cache;
use librespot_core::{Session, SessionConfig};
use parking_lot::{Mutex, RwLock};
use riff_core::{Track, TrackId};
use riff_engine::TrackSource;
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use auth::StoredToken;
use store::{CachedList, Config, IdMap, Norm, Paths, TrackStore};
use webapi::*;

pub use webapi::{SpAlbum, SpArtist, SpPlaylist, SpUser};

/// Size limit of librespot's encrypted audio cache (data/spotify/files).
const AUDIO_CACHE_BYTES: u64 = 1 << 30;
/// Cached lists older than this are refreshed in the background when opened.
const STALE_SAVED_SECS: i64 = 10 * 60;
const STALE_PLAYLIST_SECS: i64 = 6 * 3600;
const STALE_PLAYLISTS_SECS: i64 = 5 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum StreamState {
    #[default]
    Idle,
    Connecting,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpStatus {
    pub logged_in: bool,
    pub logging_in: bool,
    pub user: Option<SpUser>,
    /// User's own Client ID (Web API), if configured.
    pub client_id: Option<String>,
    /// A token for the own Client ID exists.
    pub client_id_connected: bool,
    pub bitrate: u32,
    pub streaming: StreamState,
    /// Last user-facing problem (login failed, rate limited, offline …).
    pub error: Option<String>,
}

/// One list of tracks (playlist contents, saved tracks, album, artist top tracks).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpList {
    pub key: String,
    pub track_ids: Vec<TrackId>,
    /// The tracks referenced by `track_ids` (deduplicated) — merge into the UI library store.
    pub tracks: Vec<Track>,
    pub fetched_at: i64,
    /// A background refresh is running; `spotify:changed` follows.
    pub refreshing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpSearch {
    pub query: String,
    pub track_ids: Vec<TrackId>,
    pub tracks: Vec<Track>,
    pub albums: Vec<SpAlbum>,
    pub artists: Vec<SpArtist>,
    pub playlists: Vec<SpPlaylist>,
}

/// What changed (payload of the `spotify:changed` event).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SpEvent {
    Status,
    Playlists,
    Albums,
    List { key: String },
}

#[derive(Serialize, Deserialize)]
struct CachedPlaylists {
    fetched_at: i64,
    items: Vec<SpPlaylist>,
}

#[derive(Serialize, Deserialize)]
struct CachedAlbums {
    fetched_at: i64,
    items: Vec<SpAlbum>,
}

#[derive(Default)]
struct State {
    token: Option<StoredToken>,
    web_token: Option<StoredToken>,
    config: Config,
    user: Option<SpUser>,
    logging_in: bool,
    streaming: StreamState,
    error: Option<String>,
}

type Listener = Arc<dyn Fn(SpEvent) + Send + Sync>;

pub struct Spotify {
    paths: Paths,
    rt: tokio::runtime::Runtime,
    http: reqwest::Client,
    st: Mutex<State>,
    ids: Mutex<IdMap>,
    tracks: RwLock<TrackStore>,
    norms: Mutex<HashMap<TrackId, Norm>>,
    session: tokio::sync::Mutex<Option<Session>>,
    refresh_lock: tokio::sync::Mutex<()>,
    cancel_login: AtomicBool,
    refreshing: Mutex<std::collections::HashSet<String>>,
    dirty: AtomicBool,
    listener: RwLock<Option<Listener>>,
}

static INSTANCE: OnceLock<Arc<Spotify>> = OnceLock::new();

/// The process-wide instance (after [`Spotify::init`]).
pub fn get() -> Option<&'static Arc<Spotify>> {
    INSTANCE.get()
}

#[derive(Debug, thiserror::Error)]
pub enum SpError {
    #[error("Spotify: вход не выполнен")]
    NotLoggedIn,
    #[error("Spotify недоступен (нет сети?)")]
    Offline,
    #[error("Spotify ограничил частоту запросов — попробуйте позже")]
    RateLimited,
    #[error("Spotify: доступ запрещён ({0})")]
    Forbidden(String),
    #[error("Spotify: не найдено")]
    NotFound,
}

impl Spotify {
    /// Create (once) the instance rooted at `data_dir` and register the `spotify:` decoder scheme.
    pub fn init(data_dir: &Path) -> anyhow::Result<Arc<Spotify>> {
        if let Some(s) = INSTANCE.get() {
            return Ok(s.clone());
        }
        let sp = Arc::new(Self::new(data_dir)?);
        let _ = INSTANCE.set(sp.clone());
        let me = Arc::downgrade(&sp);
        riff_engine::register_decoder_scheme(
            "spotify:",
            Arc::new(move |uri: &str, start: f64, end: Option<f64>| {
                let sp = me.upgrade().ok_or_else(|| anyhow!("Spotify is shut down"))?;
                decoder::open(&sp, uri, start, end)
            }),
        );
        sp.spawn_saver();
        Ok(INSTANCE.get().cloned().unwrap_or(sp))
    }

    fn new(data_dir: &Path) -> anyhow::Result<Spotify> {
        let paths = Paths::new(data_dir);
        std::fs::create_dir_all(&paths.root)?;
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("riff-spotify")
            .enable_all()
            .build()?;
        let http = reqwest::Client::builder()
            .user_agent("Riff/0.1")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()?;
        let config: Config = store::read_json(&paths.config()).unwrap_or_default();
        let token = StoredToken::load(&paths.token());
        let web_token = StoredToken::load(&paths.token_webapi()).filter(|t| config.client_id.as_deref() == Some(t.client_id.as_str()));
        let user: Option<SpUser> = if token.is_some() { store::read_json(&paths.list("me")) } else { None };
        let norms: HashMap<TrackId, Norm> = store::read_json::<Vec<(TrackId, Norm)>>(&paths.norm()).unwrap_or_default().into_iter().collect();
        Ok(Spotify {
            ids: Mutex::new(IdMap::load(&paths.ids())),
            tracks: RwLock::new(TrackStore::load(&paths.tracks())),
            norms: Mutex::new(norms),
            st: Mutex::new(State { token, web_token, config, user, ..Default::default() }),
            paths,
            rt,
            http,
            session: tokio::sync::Mutex::new(None),
            refresh_lock: tokio::sync::Mutex::new(()),
            cancel_login: AtomicBool::new(false),
            refreshing: Mutex::new(Default::default()),
            dirty: AtomicBool::new(false),
            listener: RwLock::new(None),
        })
    }

    /// Called on every change (status, lists) — the app forwards it as the `spotify:changed` event.
    pub fn set_listener(&self, f: impl Fn(SpEvent) + Send + Sync + 'static) {
        *self.listener.write() = Some(Arc::new(f));
    }

    fn emit(&self, e: SpEvent) {
        let l = self.listener.read().clone();
        if let Some(l) = l {
            l(e);
        }
    }

    /// Run a future on the internal runtime and wait for it (works from any thread).
    pub(crate) fn run<T: Send + 'static>(&self, fut: impl Future<Output = T> + Send + 'static) -> T {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.rt.spawn(async move {
            let _ = tx.send(fut.await);
        });
        rx.recv().expect("spotify runtime task dropped")
    }

    fn spawn_saver(self: &Arc<Self>) {
        let w = Arc::downgrade(self);
        std::thread::Builder::new()
            .name("riff-spotify-saver".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_secs(3));
                let Some(me) = w.upgrade() else { break };
                me.flush();
            })
            .ok();
    }

    /// Persist the id map, track store and normalisation data if anything changed.
    pub fn flush(&self) {
        if !self.dirty.swap(false, Ordering::AcqRel) {
            return;
        }
        let r = (|| -> anyhow::Result<()> {
            store::write_json(&self.paths.ids(), &*self.ids.lock())?;
            self.tracks.read().save(&self.paths.tracks())?;
            let n: Vec<(TrackId, Norm)> = self.norms.lock().iter().map(|(k, v)| (*k, *v)).collect();
            store::write_json(&self.paths.norm(), &n)?;
            Ok(())
        })();
        if let Err(e) = r {
            log::warn!("spotify: save state: {e:#}");
        }
    }

    // ------------------------------------------------------------------ status / config

    pub fn is_logged_in(&self) -> bool {
        self.st.lock().token.is_some()
    }

    pub fn config(&self) -> Config {
        self.st.lock().config.clone()
    }

    pub fn status(&self) -> SpStatus {
        let s = self.st.lock();
        SpStatus {
            logged_in: s.token.is_some(),
            logging_in: s.logging_in,
            user: s.user.clone(),
            client_id: s.config.client_id.clone(),
            client_id_connected: s.web_token.is_some(),
            bitrate: s.config.bitrate(),
            streaming: s.streaming,
            error: s.error.clone(),
        }
    }

    fn set_error(&self, e: Option<String>) {
        let changed = {
            let mut s = self.st.lock();
            let c = s.error != e;
            s.error = e;
            c
        };
        if changed {
            self.emit(SpEvent::Status);
        }
    }

    fn save_config(&self) -> anyhow::Result<()> {
        let c = self.st.lock().config.clone();
        store::write_json(&self.paths.config(), &c)
    }

    /// Set (or clear with None/empty) the user's own Client ID for Web API calls.
    pub fn set_client_id(&self, id: Option<String>) -> anyhow::Result<()> {
        let id = id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        if let Some(i) = &id {
            if i.len() != 32 || !i.bytes().all(|b| b.is_ascii_hexdigit()) {
                bail!("Client ID — это 32 шестнадцатеричных символа");
            }
        }
        {
            let mut s = self.st.lock();
            if s.config.client_id != id {
                s.web_token = None;
                let _ = std::fs::remove_file(self.paths.token_webapi());
            }
            s.config.client_id = id;
        }
        self.save_config()?;
        self.emit(SpEvent::Status);
        Ok(())
    }

    pub fn set_bitrate(&self, kbps: u32) -> anyhow::Result<()> {
        self.st.lock().config.bitrate = kbps;
        self.save_config()?;
        self.emit(SpEvent::Status);
        Ok(())
    }

    // ------------------------------------------------------------------ login / logout

    /// Interactive login: opens the system browser and waits (≤ 5 min) for the loopback redirect.
    /// `own_client = true` authorizes the configured Client ID for Web API calls instead.
    pub fn login(self: &Arc<Self>, own_client: bool) -> anyhow::Result<SpStatus> {
        let (client_id, redirect) = if own_client {
            let id = self.config().client_id.ok_or_else(|| anyhow!("сначала укажите Client ID"))?;
            (id, auth::CUSTOM_REDIRECT)
        } else {
            (auth::KEYMASTER_CLIENT_ID.to_string(), auth::KEYMASTER_REDIRECT)
        };
        {
            let mut s = self.st.lock();
            if s.logging_in {
                bail!("вход уже выполняется");
            }
            s.logging_in = true;
            s.error = None;
        }
        self.cancel_login.store(false, Ordering::Relaxed);
        self.emit(SpEvent::Status);
        let r = self.login_inner(&client_id, redirect, own_client);
        self.st.lock().logging_in = false;
        if let Err(e) = &r {
            self.st.lock().error = Some(format!("{e:#}"));
        }
        self.emit(SpEvent::Status);
        r?;
        if !own_client {
            self.prewarm();
        }
        Ok(self.status())
    }

    fn login_inner(self: &Arc<Self>, client_id: &str, redirect: &str, own_client: bool) -> anyhow::Result<()> {
        let (addr, path) = auth::redirect_parts(redirect)?;
        let listener = std::net::TcpListener::bind(&addr).with_context(|| format!("порт {addr} занят другим приложением"))?;
        let (verifier, challenge) = auth::pkce_pair();
        let state = auth::random_state();
        let url = auth::authorize_url(client_id, redirect, auth::SCOPES, &challenge, &state);
        if let Err(e) = open::that_detached(&url) {
            log::warn!("spotify: cannot open browser: {e}");
            bail!("не удалось открыть браузер");
        }
        let code = auth::wait_for_code(&listener, &path, &state, &self.cancel_login, Duration::from_secs(300))?;
        drop(listener);
        let http = self.http.clone();
        let (cid, red) = (client_id.to_string(), redirect.to_string());
        let tok = self.run(async move { auth::exchange_code(&http, &cid, &code, &red, &verifier).await })?;
        if own_client {
            tok.save(&self.paths.token_webapi())?;
            self.st.lock().web_token = Some(tok);
            return Ok(());
        }
        tok.save(&self.paths.token())?;
        // A different account may have logged in: forget librespot's stored credentials + session.
        let _ = std::fs::remove_file(self.paths.root.join("credentials.json"));
        self.drop_session();
        self.st.lock().token = Some(tok);
        // Login is DONE once we hold a token. The profile is fetched in the background: the shared
        // keymaster quota often answers 429 with a ~60 s Retry-After, which must not block the login UI.
        let me = self.clone();
        self.rt.spawn(async move {
            match me.fetch_me().await {
                Ok(user) => {
                    let _ = store::write_json(&me.paths.list("me"), &user);
                    me.st.lock().user = Some(user);
                    me.emit(SpEvent::Status);
                }
                Err(e) => log::warn!("spotify: profile fetch after login: {e:#}"),
            }
        });
        Ok(())
    }

    pub fn cancel_login(&self) {
        self.cancel_login.store(true, Ordering::Relaxed);
    }

    /// Forget tokens, credentials and cached lists (ids/track metadata are kept so ids stay stable).
    pub fn logout(&self) {
        for p in [self.paths.token(), self.paths.token_webapi(), self.paths.root.join("credentials.json"), self.paths.list("me")] {
            let _ = std::fs::remove_file(p);
        }
        let _ = std::fs::remove_dir_all(self.paths.root.join("lists"));
        self.drop_session();
        {
            let mut s = self.st.lock();
            s.token = None;
            s.web_token = None;
            s.user = None;
            s.error = None;
            s.streaming = StreamState::Idle;
        }
        self.emit(SpEvent::Status);
    }

    fn drop_session(&self) {
        if let Ok(mut g) = self.session.try_lock() {
            if let Some(s) = g.take() {
                s.shutdown();
            }
        }
    }

    /// Connect the streaming session in the background (first track starts faster).
    pub fn prewarm(self: &Arc<Self>) {
        if !self.is_logged_in() {
            return;
        }
        let me = self.clone();
        self.rt.spawn(async move {
            if let Err(e) = me.session().await {
                log::warn!("spotify: session: {e:#}");
            }
        });
    }

    // ------------------------------------------------------------------ tokens

    fn set_streaming(&self, s: StreamState) {
        let changed = {
            let mut st = self.st.lock();
            let c = st.streaming != s;
            st.streaming = s;
            c
        };
        if changed {
            self.emit(SpEvent::Status);
        }
    }

    /// Valid keymaster access token (refreshed when < 2 min left, or when `force`).
    async fn keymaster_token(&self, force: bool) -> anyhow::Result<String> {
        let _g = self.refresh_lock.lock().await;
        let tok = self.st.lock().token.clone().ok_or(SpError::NotLoggedIn)?;
        if !force && !tok.expires_within(120) {
            return Ok(tok.access_token);
        }
        match auth::refresh(&self.http, &tok).await {
            Ok(t) => {
                let _ = t.save(&self.paths.token());
                let a = t.access_token.clone();
                self.st.lock().token = Some(t);
                Ok(a)
            }
            Err(e) if e.downcast_ref::<auth::AuthError>().is_some() => {
                log::warn!("spotify: refresh rejected, logging out");
                self.logout();
                self.set_error(Some("Сессия Spotify истекла — войдите снова".into()));
                Err(SpError::NotLoggedIn.into())
            }
            Err(_) => Err(SpError::Offline.into()),
        }
    }

    /// Token for Web API calls: own Client ID when connected, else keymaster.
    async fn web_token(&self, force: bool) -> anyhow::Result<String> {
        let own = self.st.lock().web_token.clone();
        if let Some(tok) = own {
            if !force && !tok.expires_within(120) {
                return Ok(tok.access_token);
            }
            let _g = self.refresh_lock.lock().await;
            match auth::refresh(&self.http, &tok).await {
                Ok(t) => {
                    let _ = t.save(&self.paths.token_webapi());
                    let a = t.access_token.clone();
                    self.st.lock().web_token = Some(t);
                    return Ok(a);
                }
                Err(e) if e.downcast_ref::<auth::AuthError>().is_some() => {
                    self.st.lock().web_token = None;
                    let _ = std::fs::remove_file(self.paths.token_webapi());
                    self.emit(SpEvent::Status);
                }
                Err(_) => return Err(SpError::Offline.into()),
            }
        }
        self.keymaster_token(force).await
    }

    // ------------------------------------------------------------------ librespot session

    fn device_id(&self) -> String {
        let p = self.paths.device_id();
        if let Ok(s) = std::fs::read_to_string(&p) {
            let s = s.trim().to_string();
            if s.len() >= 16 {
                return s;
            }
        }
        let id = SessionConfig::default().device_id;
        let _ = store::write_atomic(&p, id.as_bytes());
        id
    }

    /// Connected librespot session (connects on first use, reconnects after a drop).
    pub(crate) async fn session(&self) -> anyhow::Result<Session> {
        let mut g = self.session.lock().await;
        if let Some(s) = g.as_ref() {
            if !s.is_invalid() {
                return Ok(s.clone());
            }
        }
        *g = None;
        self.set_streaming(StreamState::Connecting);
        let r = self.connect().await;
        match &r {
            Ok(s) => {
                *g = Some(s.clone());
                self.set_streaming(StreamState::Ready);
            }
            Err(e) => {
                self.set_streaming(StreamState::Error);
                self.set_error(Some(format!("{e:#}")));
            }
        }
        r
    }

    async fn connect(&self) -> anyhow::Result<Session> {
        let cache = Cache::new(Some(self.paths.root.clone()), None, Some(self.paths.files()), Some(AUDIO_CACHE_BYTES))
            .map_err(|e| anyhow!("cache: {e}"))?;
        let cfg = SessionConfig { device_id: self.device_id(), ..Default::default() };
        if let Some(creds) = cache.credentials() {
            let s = Session::new(cfg.clone(), Some(cache.clone()));
            match s.connect(creds, true).await {
                Ok(()) => return Ok(s),
                Err(e) => log::info!("spotify: stored credentials rejected ({e}); using OAuth token"),
            }
        }
        let token = self.keymaster_token(false).await?;
        let s = Session::new(cfg, Some(cache));
        s.connect(Credentials::with_access_token(token), true).await.map_err(|e| {
            let m = format!("{e:?}");
            if m.contains("Premium") {
                anyhow!("для воспроизведения нужен Spotify Premium")
            } else if m.contains("BadCredentials") {
                anyhow!("Spotify отклонил вход для воспроизведения — выйдите и войдите снова")
            } else {
                anyhow!("нет соединения с Spotify: {e}")
            }
        })?;
        Ok(s)
    }

    // ------------------------------------------------------------------ Web API

    async fn api_get<T: DeserializeOwned>(&self, path: &str) -> anyhow::Result<T> {
        let url = api_url(path);
        let mut reauthed = false;
        let mut attempt = 0u32;
        loop {
            attempt += 1;
            let token = self.web_token(reauthed).await?;
            let resp = match self.http.get(&url).bearer_auth(&token).send().await {
                Ok(r) => r,
                Err(e) => {
                    if attempt < 3 {
                        tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                        continue;
                    }
                    log::warn!("spotify api {}: {e}", path.split('?').next().unwrap_or(""));
                    return Err(SpError::Offline.into());
                }
            };
            let status = resp.status().as_u16();
            if (200..300).contains(&status) {
                let b = resp.bytes().await.map_err(|_| SpError::Offline)?;
                return serde_json::from_slice(&b).with_context(|| format!("bad JSON from {}", path.split('?').next().unwrap_or("")));
            }
            let ra = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_string);
            match retry_policy(status, ra.as_deref(), attempt, reauthed) {
                Retry::Reauth => reauthed = true,
                Retry::After(s) => {
                    if status == 429 {
                        log::info!("spotify api: 429, retry in {s}s");
                    }
                    tokio::time::sleep(Duration::from_secs(s)).await;
                }
                Retry::Fail => {
                    let body = resp.text().await.unwrap_or_default();
                    let msg = serde_json::from_str::<serde_json::Value>(&body)
                        .ok()
                        .and_then(|v| v["error"]["message"].as_str().map(str::to_string))
                        .unwrap_or_default();
                    return Err(match status {
                        401 => SpError::NotLoggedIn.into(),
                        403 => SpError::Forbidden(msg).into(),
                        404 => SpError::NotFound.into(),
                        429 => SpError::RateLimited.into(),
                        _ => anyhow!("Spotify API {status}: {msg}"),
                    });
                }
            }
        }
    }

    /// Follow `next` links. `cap` limits the number of items (safety for huge libraries).
    async fn api_paged<T: DeserializeOwned>(&self, first: &str, cap: usize) -> anyhow::Result<Vec<T>> {
        let mut out = Vec::new();
        let mut next = Some(first.to_string());
        while let Some(u) = next.take() {
            let p: Paging<T> = self.api_get(&u).await?;
            out.extend(p.items.into_iter().flatten());
            if out.len() >= cap {
                break;
            }
            next = p.next;
        }
        Ok(out)
    }

    async fn fetch_me(&self) -> anyhow::Result<SpUser> {
        let m: Me = self.api_get("/me").await?;
        let cover_key = self.ids.lock().cover_key(m.images.as_ref());
        self.dirty.store(true, Ordering::Release);
        Ok(SpUser {
            name: m.display_name.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| m.id.clone()),
            id: m.id,
            product: m.product,
            country: m.country,
            cover_key,
        })
    }

    fn bitrate(&self) -> u32 {
        self.st.lock().config.bitrate()
    }

    /// Register tracks (ids + store) and return their ids in order.
    fn ingest<'a>(&self, items: impl IntoIterator<Item = (&'a TrackObj, Option<&'a AlbumObj>, i64)>) -> Vec<TrackId> {
        let br = self.bitrate();
        let mut ids = self.ids.lock();
        let mut store = self.tracks.write();
        let mut out = Vec::new();
        for (t, al, added) in items {
            if let Some(mut tr) = to_track(&mut ids, t, al, added, br) {
                if let Some(old) = store.map.get(&tr.id) {
                    tr.play_count = old.play_count;
                    tr.last_played = old.last_played;
                    if tr.added_at == 0 {
                        tr.added_at = old.added_at;
                    }
                }
                self.apply_norm(&mut tr);
                out.push(tr.id);
                store.map.insert(tr.id, tr);
            }
        }
        self.dirty.store(true, Ordering::Release);
        out
    }

    fn apply_norm(&self, t: &mut Track) {
        if let Some(n) = self.norms.lock().get(&t.id) {
            t.rg_track_gain = Some(n.track_gain);
            t.rg_track_peak = Some(n.track_peak);
            t.rg_album_gain = Some(n.album_gain);
            t.rg_album_peak = Some(n.album_peak);
        }
    }

    pub(crate) fn learn_norm(&self, uri: &str, n: Norm) {
        let Some(id) = self.ids.lock().get(uri) else { return };
        if self.norms.lock().insert(id, n) != Some(n) {
            if let Some(t) = self.tracks.write().map.get_mut(&id) {
                t.rg_track_gain = Some(n.track_gain);
                t.rg_track_peak = Some(n.track_peak);
                t.rg_album_gain = Some(n.album_gain);
                t.rg_album_peak = Some(n.album_peak);
            }
            self.dirty.store(true, Ordering::Release);
        }
    }

    async fn fetch_list(&self, key: &str) -> anyhow::Result<CachedList> {
        let (kind, id) = key.split_once(':').unwrap_or((key, ""));
        let id = bare_id(id).to_string();
        let mut snapshot = None;
        let ids: Vec<TrackId> = match kind {
            "saved" => {
                let v: Vec<SavedTrack> = self.api_paged("/me/tracks?limit=50&market=from_token", 20_000).await?;
                let added: Vec<i64> = v.iter().map(|s| s.added_at.as_deref().and_then(iso_to_ms).unwrap_or(0)).collect();
                self.ingest(v.iter().zip(added).filter_map(|(s, a)| Some((s.track.as_ref()?, None, a))))
            }
            "playlist" => {
                let first = format!("/playlists/{id}/items?limit=100&market=from_token&additional_types=track");
                let v: Vec<PlaylistItem> = match self.api_paged(&first, 20_000).await {
                    Ok(v) => v,
                    Err(e) if matches!(e.downcast_ref::<SpError>(), Some(SpError::NotFound | SpError::Forbidden(_))) => {
                        self.api_paged(&format!("/playlists/{id}/tracks?limit=100&market=from_token"), 20_000).await?
                    }
                    Err(e) => return Err(e),
                };
                snapshot = self.cached_playlists().and_then(|c| c.items.into_iter().find(|p| p.id == id)).and_then(|p| p.snapshot_id);
                let added: Vec<i64> = v.iter().map(|s| s.added_at.as_deref().and_then(iso_to_ms).unwrap_or(0)).collect();
                self.ingest(v.iter().zip(added).filter_map(|(it, a)| Some((it.item.as_ref().or(it.track.as_ref())?, None, a))))
            }
            "album" => {
                let al: AlbumObj = self.api_get(&format!("/albums/{id}?market=from_token")).await?;
                let mut tr: Vec<TrackObj> = Vec::new();
                if let Some(p) = &al.tracks {
                    tr.extend(p.items.iter().flatten().cloned());
                    if let Some(n) = &p.next {
                        tr.extend(self.api_paged::<TrackObj>(n, 2000).await?);
                    }
                }
                self.ingest(tr.iter().map(|t| (t, Some(&al), 0)))
            }
            "artist" => {
                let r: anyhow::Result<TopTracks> = self.api_get(&format!("/artists/{id}/top-tracks?market=from_token")).await;
                let tracks = match r {
                    Ok(t) => t.tracks,
                    Err(_) => {
                        // Development-Mode apps lost top-tracks (Feb 2026): fall back to a search.
                        let a: ArtistRef = self.api_get(&format!("/artists/{id}")).await?;
                        let q = encode_query(&format!("artist:\"{}\"", a.name));
                        let s: SearchResp = self.api_get(&format!("/search?q={q}&type=track&limit=10&market=from_token")).await?;
                        s.tracks.map(|p| p.items.into_iter().flatten().collect()).unwrap_or_default()
                    }
                };
                self.ingest(tracks.iter().map(|t| (t, None, 0)))
            }
            _ => bail!("unknown list {key}"),
        };
        Ok(CachedList { fetched_at: auth::now_unix(), snapshot_id: snapshot, track_ids: ids })
    }

    fn list_result(&self, key: &str, c: &CachedList, refreshing: bool) -> SpList {
        let store = self.tracks.read();
        let mut seen = std::collections::HashSet::new();
        let tracks = c.track_ids.iter().filter(|id| seen.insert(**id)).filter_map(|id| store.map.get(id).cloned()).collect();
        SpList { key: key.to_string(), track_ids: c.track_ids.clone(), tracks, fetched_at: c.fetched_at, refreshing }
    }

    fn is_stale(&self, key: &str, c: &CachedList) -> bool {
        let age = auth::now_unix() - c.fetched_at;
        match key.split_once(':').map(|x| x.0).unwrap_or(key) {
            "saved" => age > STALE_SAVED_SECS,
            "playlist" => {
                let id = bare_id(key.split_once(':').map(|x| x.1).unwrap_or(""));
                let snap = self.cached_playlists().and_then(|p| p.items.into_iter().find(|p| p.id == id)).and_then(|p| p.snapshot_id);
                (snap.is_some() && snap != c.snapshot_id) || age > STALE_PLAYLIST_SECS
            }
            "artist" => age > 7 * 86400,
            _ => age > 30 * 86400,
        }
    }

    /// Tracks of a list: `"saved"`, `"playlist:<id>"`, `"album:<id>"`, `"artist:<id>"` (top tracks).
    /// Cached lists return instantly (stale ones refresh in the background → `SpEvent::List`).
    pub fn list(self: &Arc<Self>, key: &str, force: bool) -> anyhow::Result<SpList> {
        let path = self.paths.list(key);
        let cached: Option<CachedList> = store::read_json(&path);
        if let (Some(c), false) = (&cached, force) {
            let stale = self.is_logged_in() && self.is_stale(key, c);
            if stale {
                self.refresh_in_background(key);
            }
            return Ok(self.list_result(key, c, stale));
        }
        let me = self.clone();
        let k = key.to_string();
        match self.run(async move { me.fetch_list(&k).await }) {
            Ok(c) => {
                let _ = store::write_json(&path, &c);
                self.set_error(None);
                Ok(self.list_result(key, &c, false))
            }
            Err(e) => match cached {
                Some(c) => Ok(self.list_result(key, &c, false)), // offline: serve what we have
                None => Err(e),
            },
        }
    }

    fn refresh_in_background(self: &Arc<Self>, key: &str) {
        if !self.refreshing.lock().insert(key.to_string()) {
            return;
        }
        let me = self.clone();
        let key = key.to_string();
        self.rt.spawn(async move {
            let r = me.fetch_list(&key).await;
            me.refreshing.lock().remove(&key);
            match r {
                Ok(c) => {
                    let path = me.paths.list(&key);
                    let old: Option<CachedList> = store::read_json(&path);
                    let _ = store::write_json(&path, &c);
                    if old.map(|o| o.track_ids) != Some(c.track_ids.clone()) {
                        me.emit(SpEvent::List { key });
                    }
                }
                Err(e) => log::info!("spotify: refresh {key}: {e:#}"),
            }
        });
    }

    fn cached_playlists(&self) -> Option<CachedPlaylists> {
        store::read_json(&self.paths.list("playlists"))
    }

    async fn fetch_playlists(&self) -> anyhow::Result<Vec<SpPlaylist>> {
        let v: Vec<PlaylistObj> = self.api_paged("/me/playlists?limit=50", 5000).await?;
        let me = self.st.lock().user.as_ref().map(|u| u.id.clone());
        let mut ids = self.ids.lock();
        self.dirty.store(true, Ordering::Release);
        Ok(v.iter().map(|p| to_playlist(&mut ids, p, me.as_deref())).collect())
    }

    /// The user's playlists (own + followed). Cached; refreshes in the background when stale.
    pub fn playlists(self: &Arc<Self>, force: bool) -> anyhow::Result<Vec<SpPlaylist>> {
        if let (Some(c), false) = (self.cached_playlists(), force) {
            if self.is_logged_in() && auth::now_unix() - c.fetched_at > STALE_PLAYLISTS_SECS && self.refreshing.lock().insert("playlists".into()) {
                let me = self.clone();
                self.rt.spawn(async move {
                    if let Ok(v) = me.fetch_playlists().await {
                        let changed = me.cached_playlists().map(|c| c.items) != Some(v.clone());
                        let _ = store::write_json(&me.paths.list("playlists"), &CachedPlaylists { fetched_at: auth::now_unix(), items: v });
                        if changed {
                            me.emit(SpEvent::Playlists);
                        }
                    }
                    me.refreshing.lock().remove("playlists");
                });
            }
            return Ok(c.items);
        }
        let me = self.clone();
        match self.run(async move { me.fetch_playlists().await }) {
            Ok(v) => {
                let _ = store::write_json(&self.paths.list("playlists"), &CachedPlaylists { fetched_at: auth::now_unix(), items: v.clone() });
                Ok(v)
            }
            Err(e) => self.cached_playlists().map(|c| c.items).ok_or(e),
        }
    }

    /// Saved albums («Альбомы» in the Spotify view).
    pub fn saved_albums(self: &Arc<Self>, force: bool) -> anyhow::Result<Vec<SpAlbum>> {
        let path = self.paths.list("albums");
        let cached: Option<CachedAlbums> = store::read_json(&path);
        if let (Some(c), false) = (&cached, force) {
            if auth::now_unix() - c.fetched_at < STALE_SAVED_SECS || !self.is_logged_in() {
                return Ok(c.items.clone());
            }
        }
        let me = self.clone();
        let r = self.run(async move {
            let v: Vec<SavedAlbum> = me.api_paged("/me/albums?limit=50&market=from_token", 5000).await?;
            let mut ids = me.ids.lock();
            me.dirty.store(true, Ordering::Release);
            anyhow::Ok(v.iter().filter_map(|s| to_album(&mut ids, &s.album)).collect::<Vec<_>>())
        });
        match r {
            Ok(v) => {
                let _ = store::write_json(&path, &CachedAlbums { fetched_at: auth::now_unix(), items: v.clone() });
                Ok(v)
            }
            Err(e) => cached.map(|c| c.items).ok_or(e),
        }
    }

    /// Search tracks, albums, artists and playlists.
    pub fn search(self: &Arc<Self>, query: &str) -> anyhow::Result<SpSearch> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(SpSearch::default());
        }
        // Development-Mode client ids are capped at limit=10 since Feb 2026.
        let limit = if self.st.lock().web_token.is_some() { 10 } else { 20 };
        let me = self.clone();
        let url = format!("/search?q={}&type=track,album,artist,playlist&limit={limit}&market=from_token", encode_query(q));
        let r: SearchResp = self.run(async move { me.api_get(&url).await })?;
        let tracks: Vec<TrackObj> = r.tracks.map(|p| p.items.into_iter().flatten().collect()).unwrap_or_default();
        let ids = self.ingest(tracks.iter().map(|t| (t, None, 0)));
        let store = self.tracks.read();
        let me_id = self.st.lock().user.as_ref().map(|u| u.id.clone());
        let mut idm = self.ids.lock();
        self.dirty.store(true, Ordering::Release);
        Ok(SpSearch {
            query: q.to_string(),
            tracks: ids.iter().filter_map(|i| store.map.get(i).cloned()).collect(),
            track_ids: ids,
            albums: r.albums.map(|p| p.items.iter().flatten().filter_map(|a| to_album(&mut idm, a)).collect()).unwrap_or_default(),
            artists: r.artists.map(|p| p.items.iter().flatten().filter_map(|a| to_artist(&mut idm, a)).collect()).unwrap_or_default(),
            playlists: r.playlists.map(|p| p.items.iter().flatten().map(|x| to_playlist(&mut idm, x, me_id.as_deref())).collect()).unwrap_or_default(),
        })
    }

    // ------------------------------------------------------------------ track identity (engine/app)

    pub fn track(&self, id: TrackId) -> Option<Track> {
        self.tracks.read().map.get(&id).cloned()
    }

    pub fn tracks(&self, ids: &[TrackId]) -> Vec<Track> {
        let s = self.tracks.read();
        ids.iter().filter_map(|i| s.map.get(i).cloned()).collect()
    }

    /// Every Spotify track seen so far (UI merges them on startup so restored queues render).
    pub fn known_tracks(&self) -> Vec<Track> {
        self.tracks.read().map.values().cloned().collect()
    }

    pub fn uri_of(&self, id: TrackId) -> Option<String> {
        self.ids.lock().uri(id).map(str::to_string)
    }

    /// What the engine needs to play a negative id (cheap: no network).
    pub fn source(&self, id: TrackId) -> Option<TrackSource> {
        let uri = self.uri_of(id)?;
        if !uri.starts_with("spotify:track:") {
            return None;
        }
        let t = self.track(id);
        let n = self.norms.lock().get(&id).copied();
        Some(TrackSource {
            path: PathBuf::from(uri),
            cue_start: None,
            cue_end: None,
            rg_track_gain: n.map(|n| n.track_gain),
            rg_album_gain: n.map(|n| n.album_gain),
            rg_track_peak: n.map(|n| n.track_peak),
            rg_album_peak: n.map(|n| n.album_peak),
            duration: t.as_ref().map(|t| t.duration).unwrap_or(0.0),
            album_id: t.map(|t| t.album_id),
            auto_eq: None,
        })
    }

    /// Count a play (TrackStarted).
    pub fn record_play(&self, id: TrackId) {
        if let Some(t) = self.tracks.write().map.get_mut(&id) {
            t.play_count += 1;
            t.last_played = Some(auth::now_unix() * 1000);
            self.dirty.store(true, Ordering::Release);
        }
    }

    // ------------------------------------------------------------------ covers

    /// Image bytes for a `sp:` cover key at ≥ `size` px, downloaded once into data/covers/spotify/.
    pub fn cover_bytes(&self, key: &str, size: u32) -> Option<(String, Vec<u8>)> {
        let url = self.ids.lock().cover_url(key, size)?;
        use sha2::Digest;
        let h = sha2::Sha256::digest(url.as_bytes());
        let name: String = h[..10].iter().map(|b| format!("{b:02x}")).collect();
        let path = self.paths.covers.join(format!("{name}.jpg"));
        if let Ok(b) = std::fs::read(&path) {
            return Some((sniff_mime(&b).into(), b));
        }
        let http = self.http.clone();
        let b = self.run(async move {
            let r = http.get(&url).send().await.ok()?;
            if !r.status().is_success() {
                return None;
            }
            r.bytes().await.ok().map(|b| b.to_vec())
        })?;
        let _ = store::write_atomic(&path, &b);
        Some((sniff_mime(&b).into(), b))
    }
}

fn sniff_mime(b: &[u8]) -> &'static str {
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if b.len() > 12 && &b[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/jpeg"
    }
}

/// Convenience for tests and the CLI: a fresh instance without the global/decoder registration.
#[doc(hidden)]
pub fn new_detached(data_dir: &Path) -> anyhow::Result<Arc<Spotify>> {
    Ok(Arc::new(Spotify::new(data_dir)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("riff-spotify-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn track_json(id: &str) -> TrackObj {
        serde_json::from_str(&format!(
            r#"{{"id":"{id}","uri":"spotify:track:{id}","name":"T {id}","duration_ms":180000,"artists":[{{"name":"A"}}],
               "album":{{"id":"al","uri":"spotify:album:al","name":"Al","release_date":"2020","images":[{{"url":"https://i.scdn.co/image/x","width":300}}]}}}}"#
        ))
        .unwrap()
    }

    #[test]
    fn logged_out_state_and_ids_persist() {
        let d = tmp("ids");
        let sp = new_detached(&d).unwrap();
        let st = sp.status();
        assert!(!st.logged_in);
        assert_eq!(st.bitrate, 320);
        let (a, b) = (track_json("aaa"), track_json("bbb"));
        let ids = sp.ingest([(&a, None, 0), (&b, None, 5)]);
        assert_eq!(ids, vec![-1, -3]); // -2 = the album
        let src = sp.source(-1).unwrap();
        assert_eq!(src.path, PathBuf::from("spotify:track:aaa"));
        assert_eq!(src.duration, 180.0);
        assert_eq!(src.album_id, Some(-2));
        assert!(sp.source(-2).is_none(), "albums are not playable");
        sp.learn_norm("spotify:track:aaa", Norm { track_gain: -5.0, track_peak: 0.9, album_gain: -6.0, album_peak: 1.0 });
        assert_eq!(sp.source(-1).unwrap().rg_track_gain, Some(-5.0));
        sp.record_play(-3);
        sp.flush();
        drop(sp);
        let sp = new_detached(&d).unwrap();
        assert_eq!(sp.uri_of(-3).as_deref(), Some("spotify:track:bbb"));
        let t = sp.track(-3).unwrap();
        assert_eq!((t.play_count, t.added_at, t.title.as_str()), (1, 5, "T bbb"));
        assert_eq!(sp.track(-1).unwrap().rg_track_gain, Some(-5.0));
        assert_eq!(sp.known_tracks().len(), 2);
        // Re-ingesting keeps ids and play counts.
        let ids = sp.ingest([(&b, None, 0)]);
        assert_eq!(ids, vec![-3]);
        assert_eq!(sp.track(-3).unwrap().play_count, 1);
    }

    #[test]
    fn lists_without_login_fail_cleanly_and_cache_serves() {
        let d = tmp("lists");
        let sp = new_detached(&d).unwrap();
        let e = sp.list("saved", false).unwrap_err();
        assert!(e.downcast_ref::<SpError>().is_some_and(|e| matches!(e, SpError::NotLoggedIn)), "{e:#}");
        // A cached list is served even when logged out (offline / read-only).
        let a = track_json("zzz");
        let ids = sp.ingest([(&a, None, 0)]);
        store::write_json(&sp.paths.list("playlist:p1"), &CachedList { fetched_at: 1, snapshot_id: None, track_ids: ids.clone() }).unwrap();
        let l = sp.list("playlist:p1", false).unwrap();
        assert_eq!(l.track_ids, ids);
        assert_eq!(l.tracks.len(), 1);
        assert!(!l.refreshing);
        assert!(sp.search("x").is_err());
        assert!(sp.search("  ").unwrap().tracks.is_empty());
    }

    #[test]
    fn client_id_validation() {
        let d = tmp("cfg");
        let sp = new_detached(&d).unwrap();
        assert!(sp.set_client_id(Some("nope".into())).is_err());
        sp.set_client_id(Some("0123456789abcdef0123456789ABCDEF".into())).unwrap();
        assert_eq!(sp.status().client_id.as_deref(), Some("0123456789abcdef0123456789ABCDEF"));
        sp.set_client_id(Some(" ".into())).unwrap();
        assert_eq!(sp.status().client_id, None);
        sp.set_bitrate(160).unwrap();
        assert_eq!(new_detached(&d).unwrap().status().bitrate, 160);
    }

    #[test]
    fn engine_scheme_routes_to_spotify() {
        let d = tmp("scheme");
        let _sp = Spotify::init(&d).unwrap();
        // Not logged in: the registered factory answers (instead of "file not found").
        let e = match riff_engine::open_decoder(Path::new("spotify:track:4uLU6hMCjMI75M1A2tKUQC"), 0.0, None) {
            Ok(_) => panic!("must fail without login"),
            Err(e) => format!("{e:#}"),
        };
        assert!(e.contains("Spotify"), "{e}");
    }
}
