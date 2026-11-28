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
//! # Off by default
//!
//! Spotify mode is a UI setting that is OFF by default, and the backend follows it: until
//! [`Spotify::set_enabled`]`(true)` (the UI calls it at boot when the setting is on, and on toggle)
//! the instance is inert — no tokio runtime, no token files read, no session, no network, no
//! threads. Everything is created lazily on first use *after* that call:
//!
//! | state                               | what works                                                        |
//! |-------------------------------------|-------------------------------------------------------------------|
//! | never enabled (`config.enabled` off)| `track()` / `sp:` covers from disk; `source()` → None; rest → [`SpError::Disabled`] |
//! | enabled last run, UI not up yet     | additionally `source()` resolves (a restored session keeps its Spotify track); still no network |
//! | `set_enabled(true)` this run        | everything                                                        |
//!
//! # The process must survive librespot
//!
//! Upstream librespot-core calls `std::process::exit(1)` when the access point reports a
//! non-Premium account. Three layers keep that from ever taking Riff down:
//! 1. the workspace patches librespot-core (`vendor/librespot-core`): the session is invalidated
//!    instead of exiting;
//! 2. a session is only opened after the Web API confirmed `product == "premium"`
//!    (`Spotify::ensure_premium`); a non-Premium answer from the access point blocks further
//!    connects until the next login;
//! 3. a crash-guard marker (`data/spotify/connecting`) counts connects that never came back; after
//!    one, the automatic prewarm is skipped, after two, connecting is refused until re-login.
//!
//! Locks: see `locks.rs` for the one lock order of the crate.
//!
//! All public methods are blocking (call from a worker thread); async work runs on an internal tokio
//! runtime. Secrets (tokens, credentials) are never logged.

pub mod auth;
pub mod decoder;
mod locks;
pub mod store;
pub mod webapi;

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context};
use librespot_core::authentication::Credentials;
use librespot_core::cache::Cache;
use librespot_core::{Session, SessionConfig};
use parking_lot::{Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use riff_core::i18n::{tr, tr_args};
use riff_core::{Track, TrackId};
use riff_engine::TrackSource;
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use auth::{AuthError, StoredToken};
use locks::{Held, Level};
use store::{CachedList, Config, IdMap, Norm, Paths, TrackStore};
use webapi::*;

pub use webapi::{SpAlbum, SpArtist, SpPlaylist, SpUser};

/// Size limit of librespot's encrypted audio cache (data/spotify/files).
const AUDIO_CACHE_BYTES: u64 = 1 << 30;
/// Cached lists older than this are refreshed in the background when opened.
const STALE_SAVED_SECS: i64 = 10 * 60;
const STALE_PLAYLIST_SECS: i64 = 6 * 3600;
const STALE_PLAYLISTS_SECS: i64 = 5 * 60;
/// After a failed background refresh the same list is not retried for this long.
const REFRESH_RETRY_COOLDOWN: Duration = Duration::from_secs(60);
/// One access-point connect attempt (librespot tries several access points inside).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(12);

fn connect_timeout_text() -> String {
    tr_args(
        "spotify.err.connectTimeout",
        "no connection to Spotify: the server didn't answer in {secs} s",
        &[("secs", &CONNECT_TIMEOUT.as_secs())],
    )
}

fn bad_page_url() -> anyhow::Error {
    anyhow!(tr("spotify.err.badPageUrl", "Spotify API: unexpected page address"))
}
/// A confirmed Premium account is trusted for this long before `/me` is asked again.
const PREMIUM_RECHECK: Duration = Duration::from_secs(6 * 3600);
/// Connects that never came back (crash guard) before connecting is refused until re-login.
const MAX_CONNECT_STRIKES: u32 = 2;
/// The cover cache (`data/covers/spotify/`) may grow to this size …
const COVERS_MAX_BYTES: u64 = 200 << 20;
/// … and a cover nobody has looked at for this long is removed.
const COVERS_MAX_AGE: Duration = Duration::from_secs(120 * 86_400);
/// The cache is checked again after this many downloads.
const COVERS_PRUNE_EVERY: u32 = 200;

/// Safety net for paged endpoints (500 pages × 50 items covers the 20 000-item caps).
const MAX_PAGES: usize = 500;
/// «No network» is logged at most this often.
const OFFLINE_LOG_EVERY: Duration = Duration::from_secs(60);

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
    /// A background refresh is running; `spotify:changed` (`list`) follows when it ends.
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

/// Which OAuth token: the built-in keymaster client (streaming + Web API) or the user's own
/// Client ID (Web API only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenKind {
    Keymaster = 0,
    Own = 1,
}

/// Which token a Web API request uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ApiAuth {
    /// Own Client ID when connected, else keymaster.
    Web,
    Keymaster,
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
    /// The account was confirmed Premium (Web API) at this time.
    premium_ok: Option<Instant>,
    /// The access point reported this non-Premium account type → no connects until re-login.
    not_premium: Option<String>,
}

impl State {
    fn tok(&self, k: TokenKind) -> Option<&StoredToken> {
        match k {
            TokenKind::Keymaster => self.token.as_ref(),
            TokenKind::Own => self.web_token.as_ref(),
        }
    }
    fn set_tok(&mut self, k: TokenKind, t: Option<StoredToken>) {
        match k {
            TokenKind::Keymaster => self.token = t,
            TokenKind::Own => self.web_token = t,
        }
    }
}

/// Token-endpoint backoff of one token kind (after transient refresh failures).
#[derive(Default, Clone, Copy)]
struct Backoff {
    failures: u32,
    until: Option<Instant>,
    rate_limited: bool,
}

/// Web API pacing shared by all requests: the current 429 window and log throttling.
#[derive(Default)]
struct ApiGate {
    limited_until: Option<Instant>,
    offline_logged: Option<Instant>,
}

/// The tokio runtime + HTTP client. Created on first use after Spotify was enabled.
struct Net {
    rt: Option<tokio::runtime::Runtime>,
    http: reqwest::Client,
}

impl Net {
    fn new() -> anyhow::Result<Net> {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).thread_name("riff-spotify").enable_all().build()?;
        let http = reqwest::Client::builder()
            .user_agent("Riff/0.1")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Net { rt: Some(rt), http })
    }
    fn rt(&self) -> &tokio::runtime::Runtime {
        self.rt.as_ref().expect("runtime lives as long as Net")
    }
}

impl Drop for Net {
    fn drop(&mut self) {
        // The last reference may die on a runtime thread (a finishing task): a blocking runtime
        // drop would panic there.
        if let Some(rt) = self.rt.take() {
            rt.shutdown_background();
        }
    }
}

/// Id map, track store and normalisation data. Read from disk on first use (never at startup).
struct Disk {
    ids: Mutex<IdMap>,
    tracks: RwLock<TrackStore>,
    norms: Mutex<HashMap<TrackId, Norm>>,
}

impl Disk {
    fn load(paths: &Paths) -> Disk {
        let ids = IdMap::load(&paths.ids());
        let mut tracks = TrackStore::load(&paths.tracks());
        // The id map is the authority. Tracks (and cached lists) that refer to ids it does not
        // know — it was lost, unreadable, or older than them — would play the wrong track.
        let dropped = tracks.retain_consistent(&ids);
        if dropped > 0 {
            log::warn!("spotify: dropped {dropped} cached tracks whose ids no longer match ids.json");
        }
        if ids.is_empty() {
            // Track lists only: the profile and the playlist / album overviews hold no track ids.
            const NO_TRACK_IDS: [&str; 3] = ["me.json", "playlists.json", "albums.json"];
            let mut removed = 0;
            for e in std::fs::read_dir(paths.lists_dir()).into_iter().flatten().flatten() {
                let keep = e.file_name().to_str().is_some_and(|n| NO_TRACK_IDS.contains(&n));
                if !keep && std::fs::remove_file(e.path()).is_ok() {
                    removed += 1;
                }
            }
            if removed > 0 {
                log::warn!("spotify: ids.json is missing or unreadable — dropped {removed} cached lists that referred to it");
            }
        }
        let norms = store::read_json::<Vec<(TrackId, Norm)>>(&paths.norm()).unwrap_or_default().into_iter().collect();
        Disk { ids: Mutex::new(ids), tracks: RwLock::new(tracks), norms: Mutex::new(norms) }
    }
}

/// Server addresses (tests point them at a local mock).
#[derive(Clone)]
struct Endpoints {
    token: String,
    api: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Endpoints { token: auth::TOKEN_URL.to_string(), api: webapi::API.to_string() }
    }
}

type Listener = Arc<dyn Fn(SpEvent) + Send + Sync>;

pub struct Spotify {
    me: Weak<Spotify>,
    paths: Paths,
    endpoints: Endpoints,
    /// The Spotify switch as far as *offline* behaviour goes: starts as the persisted
    /// `config.enabled` (so a restored session resolves its Spotify track before the UI is up).
    enabled: AtomicBool,
    /// `set_enabled(true)` / `activate()` was called in this process → network allowed.
    online: AtomicBool,
    net: OnceLock<Net>,
    disk: OnceLock<Disk>,
    state: Mutex<State>,
    session: tokio::sync::Mutex<Option<Session>>,
    refresh_lock: tokio::sync::Mutex<()>,
    web_refresh_lock: tokio::sync::Mutex<()>,
    backoff: Mutex<[Backoff; 2]>,
    api_gate: Mutex<ApiGate>,
    cancel_login: AtomicBool,
    refreshing: Mutex<HashSet<String>>,
    refresh_failed: Mutex<HashMap<String, Instant>>,
    /// Bumped on logout / login / disable: work started before must not store its results.
    generation: AtomicU64,
    dirty: AtomicBool,
    saver: std::sync::Once,
    /// Covers downloaded in this run (the cache is pruned every `COVERS_PRUNE_EVERY`).
    cover_downloads: std::sync::atomic::AtomicU32,
    listener: RwLock<Option<Listener>>,
    // Untracked outermost locks (see `locks`).
    switch_lock: Mutex<()>,
    net_init: Mutex<()>,
    flush_lock: Mutex<()>,
}

static INSTANCE: OnceLock<Arc<Spotify>> = OnceLock::new();

/// The process-wide instance (after [`Spotify::init`]).
pub fn get() -> Option<&'static Arc<Spotify>> {
    INSTANCE.get()
}

#[derive(Debug)]
pub enum SpError {
    /// Spotify mode is off (the default) — nothing Spotify-related runs.
    Disabled,
    NotLoggedIn,
    Offline,
    RateLimited,
    Forbidden(String),
    NotFound,
    /// Streaming needs Premium; lists and search still work.
    NotPremium(String),
    /// The account type could not be confirmed, so no streaming session is opened.
    PremiumUnknown,
    /// Connecting killed the process repeatedly (crash guard).
    CrashGuard,
}

/// User-facing (UI language): these errors reach the Spotify view and the player's error toast.
impl std::fmt::Display for SpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let s = match self {
            SpError::Disabled => tr("spotify.err.disabled", "Spotify is off"),
            SpError::NotLoggedIn => tr("spotify.err.notLoggedIn", "Spotify: not signed in"),
            SpError::Offline => tr("spotify.err.offline", "Spotify is unavailable (no network?)"),
            SpError::RateLimited => tr("spotify.err.rateLimited", "Spotify limited the request rate — try again later"),
            SpError::Forbidden(d) => tr_args("spotify.err.forbidden", "Spotify: access denied ({detail})", &[("detail", d)]),
            SpError::NotFound => tr("spotify.err.notFound", "Spotify: not found"),
            SpError::NotPremium(t) => {
                tr_args("spotify.err.notPremium", "playback needs Spotify Premium (account type: {type})", &[("type", t)])
            }
            SpError::PremiumUnknown => tr(
                "spotify.err.premiumUnknown",
                "couldn't check the Spotify account type — playback works only with Premium, try again later",
            ),
            SpError::CrashGuard => tr(
                "spotify.err.crashGuard",
                "connecting to Spotify crashed Riff twice — Spotify playback is stopped. Sign out of Spotify and sign in again to retry",
            ),
        };
        f.write_str(&s)
    }
}

impl std::error::Error for SpError {}

fn leaf<T>(m: &Mutex<T>) -> Held<MutexGuard<'_, T>> {
    Held::new(Level::Leaf, || m.lock())
}

impl Spotify {
    /// Create (once) the instance rooted at `data_dir` and register the `spotify:` decoder scheme.
    /// Cheap and inert: reads `config.json` only (see the crate docs, «Off by default»).
    pub fn init(data_dir: &Path) -> Arc<Spotify> {
        if let Some(s) = INSTANCE.get() {
            return s.clone();
        }
        let sp = Self::build(data_dir, Endpoints::default());
        if INSTANCE.set(sp.clone()).is_err() {
            return INSTANCE.get().cloned().unwrap_or(sp);
        }
        let me = Arc::downgrade(&sp);
        riff_engine::register_decoder_scheme(
            "spotify:",
            Arc::new(move |uri: &str, start: f64, end: Option<f64>| {
                let sp = me.upgrade().ok_or_else(|| anyhow!("Spotify is shut down"))?;
                decoder::open(&sp, uri, start, end)
            }),
        );
        sp
    }

    fn build(data_dir: &Path, endpoints: Endpoints) -> Arc<Spotify> {
        let paths = Paths::new(data_dir);
        let config: Config = store::read_json(&paths.config()).unwrap_or_default();
        Arc::new_cyclic(|me| Spotify {
            me: me.clone(),
            enabled: AtomicBool::new(config.enabled),
            online: AtomicBool::new(false),
            net: OnceLock::new(),
            disk: OnceLock::new(),
            state: Mutex::new(State { config, ..Default::default() }),
            paths,
            endpoints,
            session: tokio::sync::Mutex::new(None),
            refresh_lock: tokio::sync::Mutex::new(()),
            web_refresh_lock: tokio::sync::Mutex::new(()),
            backoff: Mutex::new(Default::default()),
            api_gate: Mutex::new(ApiGate::default()),
            cancel_login: AtomicBool::new(false),
            refreshing: Mutex::new(HashSet::new()),
            refresh_failed: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
            dirty: AtomicBool::new(false),
            saver: std::sync::Once::new(),
            cover_downloads: std::sync::atomic::AtomicU32::new(0),
            listener: RwLock::new(None),
            switch_lock: Mutex::new(()),
            net_init: Mutex::new(()),
            flush_lock: Mutex::new(()),
        })
    }

    /// Called on every change (status, lists) — the app forwards it as the `spotify:changed` event.
    pub fn set_listener(&self, f: impl Fn(SpEvent) + Send + Sync + 'static) {
        *self.listener.write() = Some(Arc::new(f));
    }

    /// Never call while holding a lock (the listener is foreign code).
    fn emit(&self, e: SpEvent) {
        let l = self.listener.read().clone();
        if let Some(l) = l {
            l(e);
        }
    }

    // ------------------------------------------------------------------ locks (order: see `locks`)

    fn st(&self) -> Held<MutexGuard<'_, State>> {
        leaf(&self.state)
    }

    /// Id map / tracks / norms, loaded from disk on first use.
    fn disk(&self) -> &Disk {
        self.disk.get_or_init(|| Disk::load(&self.paths))
    }

    fn ids(&self) -> Held<MutexGuard<'_, IdMap>> {
        let d = self.disk();
        Held::new(Level::Ids, || d.ids.lock())
    }

    fn tracks_r(&self) -> Held<RwLockReadGuard<'_, TrackStore>> {
        let d = self.disk();
        Held::new(Level::Tracks, || d.tracks.read())
    }

    fn tracks_w(&self) -> Held<RwLockWriteGuard<'_, TrackStore>> {
        let d = self.disk();
        Held::new(Level::Tracks, || d.tracks.write())
    }

    fn norms(&self) -> Held<MutexGuard<'_, HashMap<TrackId, Norm>>> {
        let d = self.disk();
        Held::new(Level::Norms, || d.norms.lock())
    }

    // ------------------------------------------------------------------ the switch

    /// Spotify was switched on in this process (network allowed).
    pub fn is_enabled(&self) -> bool {
        self.online.load(Ordering::Acquire)
    }

    fn require_enabled(&self) -> Result<(), SpError> {
        if self.is_enabled() {
            Ok(())
        } else {
            Err(SpError::Disabled)
        }
    }

    fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// The UI's «Spotify» switch (`settings.spotifyEnabled`): called at boot when it is on, and on
    /// every toggle. Persisted in `config.json`, so the next start knows whether negative track ids
    /// should resolve before the UI is up. Turning it on reads the stored tokens — nothing touches
    /// the network until a list / login / [`prewarm`](Self::prewarm) asks for it. Turning it off
    /// drops the session and forgets the tokens in memory (the login on disk stays).
    pub fn set_enabled(&self, on: bool) -> anyhow::Result<()> {
        let _g = self.switch_lock.lock();
        let changed = {
            let mut s = self.st();
            let c = s.config.enabled != on;
            s.config.enabled = on;
            c
        };
        if on {
            self.activate();
        } else {
            self.deactivate();
        }
        if changed {
            log::info!("spotify: {}", if on { "enabled" } else { "disabled" });
            self.save_config()?;
        }
        Ok(())
    }

    /// Switch on for this process without persisting the choice (CLI, tests).
    pub fn activate(&self) {
        self.enabled.store(true, Ordering::Release);
        if self.online.swap(true, Ordering::AcqRel) {
            return;
        }
        let token = StoredToken::load(&self.paths.token());
        let client = self.st().config.client_id.clone();
        let web_token = StoredToken::load(&self.paths.token_webapi()).filter(|t| client.as_deref() == Some(t.client_id.as_str()));
        let user: Option<SpUser> = if token.is_some() { store::read_json(&self.paths.list("me")) } else { None };
        {
            let mut s = self.st();
            s.token = token;
            s.web_token = web_token;
            s.user = user;
        }
        self.emit(SpEvent::Status);
        // The cover cache only grows while Spotify is on: bring it back within its limits now
        // (disk only, a few thousand directory entries — but not on the caller's thread).
        if let Some(me) = self.me.upgrade() {
            let _ = std::thread::Builder::new().name("riff-spotify-covers".into()).spawn(move || {
                me.prune_covers();
            });
        }
    }

    fn deactivate(&self) {
        self.enabled.store(false, Ordering::Release);
        if !self.online.swap(false, Ordering::AcqRel) {
            return;
        }
        self.generation.fetch_add(1, Ordering::AcqRel);
        self.cancel_login.store(true, Ordering::Relaxed);
        self.drop_session();
        {
            let mut s = self.st();
            s.token = None;
            s.web_token = None;
            s.user = None;
            s.error = None;
            s.streaming = StreamState::Idle;
            s.premium_ok = None;
            s.not_premium = None;
        }
        self.flush();
        self.emit(SpEvent::Status);
    }

    /// Runtime + HTTP client, created on first use — and only once Spotify is enabled.
    fn net(&self) -> anyhow::Result<&Net> {
        self.require_enabled()?;
        if let Some(n) = self.net.get() {
            return Ok(n);
        }
        let _g = self.net_init.lock();
        if let Some(n) = self.net.get() {
            return Ok(n);
        }
        let n = Net::new().with_context(|| tr("spotify.err.netThread", "Spotify: couldn't start the network thread"))?;
        log::info!("spotify: network runtime started");
        Ok(self.net.get_or_init(|| n))
    }

    /// Run a future on the internal runtime and wait for it (from any non-runtime thread).
    pub(crate) fn run<T: Send + 'static>(&self, fut: impl Future<Output = anyhow::Result<T>> + Send + 'static) -> anyhow::Result<T> {
        debug_assert!(tokio::runtime::Handle::try_current().is_err(), "Spotify::run would block a runtime thread");
        let net = self.net()?;
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        net.rt().spawn(async move {
            let _ = tx.send(fut.await);
        });
        // The sender is dropped without a value only if the task panicked or the runtime is gone.
        rx.recv().map_err(|_| anyhow!(tr("spotify.err.taskAborted", "Spotify: an internal task was interrupted")))?
    }

    /// Start a background task. False (nothing started) while Spotify is disabled.
    fn spawn(&self, fut: impl Future<Output = ()> + Send + 'static) -> bool {
        match self.net() {
            Ok(n) => {
                n.rt().spawn(fut);
                true
            }
            Err(_) => false,
        }
    }

    fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Release);
        self.saver.call_once(|| {
            let w = self.me.clone();
            std::thread::Builder::new()
                .name("riff-spotify-saver".into())
                .spawn(move || loop {
                    std::thread::sleep(Duration::from_secs(3));
                    let Some(me) = w.upgrade() else { break };
                    me.flush();
                })
                .ok();
        });
    }

    /// Persist the id map, track store and normalisation data if anything changed.
    pub fn flush(&self) {
        if self.disk.get().is_none() {
            return;
        }
        let _g = self.flush_lock.lock();
        if !self.dirty.swap(false, Ordering::AcqRel) {
            return;
        }
        // Serialize under each lock, write outside it (`source()` runs on the engine thread).
        let r = (|| -> anyhow::Result<()> {
            let ids = serde_json::to_vec(&*self.ids())?;
            store::write_atomic(&self.paths.ids(), &ids)?; // ids first: tracks/lists refer to them
            let tracks = self.tracks_r().to_json()?;
            store::write_atomic(&self.paths.tracks(), &tracks)?;
            let n: Vec<(TrackId, Norm)> = self.norms().iter().map(|(k, v)| (*k, *v)).collect();
            store::write_json(&self.paths.norm(), &n)?;
            Ok(())
        })();
        if let Err(e) = r {
            log::warn!("spotify: save state: {e:#}");
        }
    }

    /// App exit: save what is pending. A normal exit is not a crash → clear the crash guard.
    pub fn shutdown(&self) {
        self.flush();
        if self.marker_count() > 0 {
            self.marker_write(0);
        }
    }

    // ------------------------------------------------------------------ status / config

    pub fn is_logged_in(&self) -> bool {
        self.st().token.is_some()
    }

    pub fn config(&self) -> Config {
        self.st().config.clone()
    }

    pub fn status(&self) -> SpStatus {
        let s = self.st();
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
            let mut s = self.st();
            let c = s.error != e;
            s.error = e;
            c
        };
        if changed {
            self.emit(SpEvent::Status);
        }
    }

    fn save_config(&self) -> anyhow::Result<()> {
        let c = self.st().config.clone();
        store::write_json(&self.paths.config(), &c)
    }

    /// Set (or clear with None/empty) the user's own Client ID for Web API calls.
    pub fn set_client_id(&self, id: Option<String>) -> anyhow::Result<()> {
        let id = id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        if let Some(i) = &id {
            if i.len() != 32 || !i.bytes().all(|b| b.is_ascii_hexdigit()) {
                bail!(tr("spotify.err.badClientId", "A Client ID is 32 hexadecimal characters"));
            }
        }
        let changed = {
            let mut s = self.st();
            let c = s.config.client_id != id;
            if c {
                s.web_token = None;
            }
            s.config.client_id = id;
            c
        };
        if changed {
            let _ = std::fs::remove_file(self.paths.token_webapi());
            *leaf(&self.backoff) = Default::default();
        }
        self.save_config()?;
        self.emit(SpEvent::Status);
        Ok(())
    }

    pub fn set_bitrate(&self, kbps: u32) -> anyhow::Result<()> {
        self.st().config.bitrate = kbps;
        self.save_config()?;
        self.emit(SpEvent::Status);
        Ok(())
    }

    // ------------------------------------------------------------------ login / logout

    /// Interactive login: opens the system browser and waits (≤ 5 min) for the loopback redirect.
    /// `own_client = true` authorizes the configured Client ID for Web API calls instead.
    pub fn login(self: &Arc<Self>, own_client: bool) -> anyhow::Result<SpStatus> {
        self.require_enabled()?;
        let (client_id, redirect) = if own_client {
            let id = self.config().client_id.ok_or_else(|| anyhow!(tr("spotify.err.noClientId", "enter the Client ID first")))?;
            (id, auth::CUSTOM_REDIRECT)
        } else {
            (auth::KEYMASTER_CLIENT_ID.to_string(), auth::KEYMASTER_REDIRECT)
        };
        {
            let mut s = self.st();
            if s.logging_in {
                bail!(tr("spotify.err.loginRunning", "sign-in is already in progress"));
            }
            s.logging_in = true;
            s.error = None;
        }
        self.cancel_login.store(false, Ordering::Relaxed);
        self.emit(SpEvent::Status);
        let r = self.login_inner(&client_id, redirect, own_client);
        {
            let mut s = self.st();
            s.logging_in = false;
            if let Err(e) = &r {
                s.error = Some(format!("{e:#}"));
            }
        }
        self.emit(SpEvent::Status);
        r?;
        if !own_client {
            // Login is DONE once we hold a token. The profile is fetched in the background: the
            // shared keymaster quota often answers 429 with a ~60 s Retry-After, which must not
            // block the login UI. The streaming session follows it (it needs the account type).
            let me = self.clone();
            let gen = self.generation();
            self.spawn(async move {
                match me.fetch_me(ApiAuth::Web, true).await {
                    Ok(user) => me.store_user(user, gen),
                    Err(e) => log::warn!("spotify: profile fetch after login: {e:#}"),
                }
                if me.generation() == gen {
                    if let Err(e) = me.session().await {
                        log::warn!("spotify: session: {e:#}");
                    }
                }
            });
        }
        Ok(self.status())
    }

    fn login_inner(&self, client_id: &str, redirect: &str, own_client: bool) -> anyhow::Result<()> {
        let http = self.net()?.http.clone();
        let (addr, path) = auth::redirect_parts(redirect)?;
        let listener = std::net::TcpListener::bind(&addr).with_context(|| tr_args("spotify.err.portBusy", "port {addr} is used by another application", &[("addr", &addr)]))?;
        let (verifier, challenge) = auth::pkce_pair();
        let state = auth::random_state();
        let url = auth::authorize_url(client_id, redirect, auth::SCOPES, &challenge, &state);
        if let Err(e) = open::that_detached(&url) {
            log::warn!("spotify: cannot open browser: {e}");
            bail!(tr("spotify.err.noBrowser", "couldn't open the browser"));
        }
        let code = auth::wait_for_code(&listener, &path, &state, &self.cancel_login, Duration::from_secs(300))?;
        drop(listener);
        let (cid, red, token_url) = (client_id.to_string(), redirect.to_string(), self.endpoints.token.clone());
        let tok = self.run(async move { auth::exchange_code(&http, &token_url, &cid, &code, &red, &verifier).await })?;
        self.require_enabled()?; // switched off while the browser was open
        if own_client {
            tok.save(&self.paths.token_webapi())?;
            self.st().web_token = Some(tok);
            leaf(&self.backoff)[TokenKind::Own as usize] = Backoff::default();
            return Ok(());
        }
        tok.save(&self.paths.token())?;
        // A different account may have logged in: forget librespot's stored credentials + session,
        // the previous account's profile and everything decided about it.
        self.generation.fetch_add(1, Ordering::AcqRel);
        let _ = std::fs::remove_file(self.paths.root.join("credentials.json"));
        let _ = std::fs::remove_file(self.paths.list("me"));
        self.marker_write(0);
        self.drop_session();
        {
            let mut s = self.st();
            s.token = Some(tok);
            s.user = None;
            s.premium_ok = None;
            s.not_premium = None;
            s.streaming = StreamState::Idle;
        }
        leaf(&self.backoff)[TokenKind::Keymaster as usize] = Backoff::default();
        Ok(())
    }

    pub fn cancel_login(&self) {
        self.cancel_login.store(true, Ordering::Relaxed);
    }

    /// Explicit logout: forget tokens, credentials and cached lists (ids/track metadata are kept so
    /// ids stay stable). In-flight work is cancelled (its results are not stored).
    pub fn logout(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        for p in [self.paths.token(), self.paths.token_webapi(), self.paths.root.join("credentials.json"), self.paths.list("me")] {
            let _ = std::fs::remove_file(p);
        }
        let _ = std::fs::remove_dir_all(self.paths.lists_dir());
        self.marker_write(0);
        self.drop_session();
        {
            let mut s = self.st();
            s.token = None;
            s.web_token = None;
            s.user = None;
            s.error = None;
            s.streaming = StreamState::Idle;
            s.premium_ok = None;
            s.not_premium = None;
        }
        *leaf(&self.backoff) = Default::default();
        self.emit(SpEvent::Status);
    }

    /// The refresh token is dead (`invalid_grant`): a new login is needed. Unlike [`logout`](Self::logout)
    /// this keeps the cached lists — the offline (read-only) view keeps working.
    fn invalidate_login(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        for p in [self.paths.token(), self.paths.root.join("credentials.json")] {
            let _ = std::fs::remove_file(p);
        }
        self.drop_session();
        {
            let mut s = self.st();
            s.token = None;
            s.user = None;
            s.streaming = StreamState::Idle;
            s.premium_ok = None;
            s.error = Some(tr("spotify.err.sessionExpired", "The Spotify session has expired — sign in again"));
        }
        self.emit(SpEvent::Status);
    }

    fn drop_session(&self) {
        // Busy = a connect is in flight; `session()` notices the generation change and drops it.
        if let Ok(mut g) = self.session.try_lock() {
            if let Some(s) = g.take() {
                s.shutdown();
            }
        }
    }

    /// Connect the streaming session in the background (first track starts faster). Does nothing
    /// while disabled / logged out, or after a connect that never came back (crash guard).
    pub fn prewarm(self: &Arc<Self>) {
        if !self.is_enabled() || !self.is_logged_in() {
            return;
        }
        if self.marker_count() > 0 {
            log::warn!("spotify: the previous session connect did not finish (crash?) — automatic connect skipped");
            self.set_error(Some(tr(
                "spotify.err.lastConnectCrashed",
                "The last connection to Spotify broke off — auto-connect skipped. Play a track to connect",
            )));
            return;
        }
        let me = self.clone();
        self.spawn(async move {
            if let Err(e) = me.session().await {
                log::warn!("spotify: session: {e:#}");
            }
        });
    }

    // ------------------------------------------------------------------ tokens

    fn set_streaming(&self, s: StreamState) {
        let changed = {
            let mut st = self.st();
            let c = st.streaming != s;
            st.streaming = s;
            c
        };
        if changed {
            self.emit(SpEvent::Status);
        }
    }

    /// Valid access token of `kind`, refreshed when < 2 min are left or when `force` (the server
    /// just answered 401 to the current one). `Ok(None)`: no own-Client-ID token (any more).
    ///
    /// - **Single flight**: one refresh per kind at a time; a caller that waited for the lock takes
    ///   the token the previous holder fetched instead of spending the (possibly rotated) refresh
    ///   token a second time.
    /// - **Only `invalid_grant` ends the login.** Network errors, 429 and 5xx keep the stored token
    ///   and start a backoff ([`auth::refresh_backoff_secs`]) during which the token endpoint is not
    ///   asked again; a still-valid access token keeps being used meanwhile.
    async fn token_for(&self, kind: TokenKind, force: bool) -> anyhow::Result<Option<String>> {
        let missing = || match kind {
            TokenKind::Own => Ok(None),
            TokenKind::Keymaster => Err(SpError::NotLoggedIn.into()),
        };
        let seen = {
            let s = self.st();
            match s.tok(kind) {
                None => return missing(),
                Some(t) if !force && !t.expires_within(120) => return Ok(Some(t.access_token.clone())),
                Some(t) => t.access_token.clone(),
            }
        };
        let lock = match kind {
            TokenKind::Keymaster => &self.refresh_lock,
            TokenKind::Own => &self.web_refresh_lock,
        };
        let _g = lock.lock().await;
        let gen = self.generation();
        let Some(tok) = self.st().tok(kind).cloned() else { return missing() };
        if tok.access_token != seen && !tok.expires_within(120) {
            return Ok(Some(tok.access_token)); // refreshed while we waited for the lock
        }
        // Usable for the request at hand even if the refresh cannot happen right now.
        let still_valid = (!force && !tok.expires_within(5)).then(|| tok.access_token.clone());
        let pending = {
            let b = leaf(&self.backoff)[kind as usize];
            b.until.filter(|u| *u > Instant::now()).map(|_| b.rate_limited)
        };
        if let Some(rate_limited) = pending {
            return match still_valid {
                Some(a) => Ok(Some(a)),
                None if rate_limited => Err(SpError::RateLimited.into()),
                None => Err(SpError::Offline.into()),
            };
        }
        let http = self.net()?.http.clone();
        match auth::refresh(&http, &self.endpoints.token, &tok).await {
            Ok(t) => {
                if self.generation() != gen {
                    return Err(SpError::NotLoggedIn.into()); // logged out / disabled meanwhile
                }
                let path = match kind {
                    TokenKind::Keymaster => self.paths.token(),
                    TokenKind::Own => self.paths.token_webapi(),
                };
                if let Err(e) = t.save(&path) {
                    // Kept in memory; if the refresh token was rotated, the next start needs a login.
                    log::warn!("spotify: cannot save the refreshed token: {e:#}");
                }
                let a = t.access_token.clone();
                self.st().set_tok(kind, Some(t));
                leaf(&self.backoff)[kind as usize] = Backoff::default();
                Ok(Some(a))
            }
            Err(e) => match e.downcast_ref::<AuthError>() {
                Some(AuthError::Rejected(_)) => {
                    if self.generation() != gen {
                        return Err(SpError::NotLoggedIn.into());
                    }
                    match kind {
                        TokenKind::Keymaster => {
                            log::warn!("spotify: the refresh token was rejected (invalid_grant) — login required");
                            self.invalidate_login();
                            Err(SpError::NotLoggedIn.into())
                        }
                        TokenKind::Own => {
                            log::warn!("spotify: the own Client ID token was rejected — using the built-in client");
                            self.st().web_token = None;
                            let _ = std::fs::remove_file(self.paths.token_webapi());
                            self.emit(SpEvent::Status);
                            Ok(None)
                        }
                    }
                }
                other => {
                    let (retry_after, rate_limited) = match other {
                        Some(AuthError::Unavailable { retry_after, rate_limited, .. }) => (*retry_after, *rate_limited),
                        _ => (None, false),
                    };
                    let secs = {
                        let mut b = leaf(&self.backoff);
                        let b = &mut b[kind as usize];
                        b.failures += 1;
                        let secs = auth::refresh_backoff_secs(b.failures, retry_after);
                        b.until = Some(Instant::now() + Duration::from_secs(secs));
                        b.rate_limited = rate_limited;
                        secs
                    };
                    // One line per backoff window: nothing asks the endpoint again before it ends.
                    log::warn!("spotify: token refresh failed ({e}); the login is kept, next attempt in {secs} s");
                    match still_valid {
                        Some(a) => Ok(Some(a)),
                        None if rate_limited => Err(SpError::RateLimited.into()),
                        None if matches!(other, Some(AuthError::Refused(_))) => Err(e),
                        None => Err(SpError::Offline.into()),
                    }
                }
            },
        }
    }

    /// Valid keymaster access token (streaming session + Web API fallback).
    async fn keymaster_token(&self, force: bool) -> anyhow::Result<String> {
        self.token_for(TokenKind::Keymaster, force).await?.ok_or_else(|| SpError::NotLoggedIn.into())
    }

    /// Token for Web API calls: own Client ID when connected, else keymaster.
    async fn web_token(&self, force: bool) -> anyhow::Result<String> {
        if let Some(a) = self.token_for(TokenKind::Own, force).await? {
            return Ok(a);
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

    /// Crash guard: how many session connects started and never came back (0 = none).
    fn marker_count(&self) -> u32 {
        match std::fs::read_to_string(self.paths.connecting()) {
            Ok(s) => s.trim().parse::<u32>().unwrap_or(1).max(1),
            Err(_) => 0,
        }
    }

    fn marker_write(&self, n: u32) {
        let p = self.paths.connecting();
        let r = if n == 0 {
            match std::fs::remove_file(&p) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
                _ => Ok(()),
            }
        } else {
            store::write_atomic(&p, n.to_string().as_bytes())
        };
        if let Err(e) = r {
            log::warn!("spotify: crash guard marker: {e:#}");
        }
    }

    fn store_user(&self, user: SpUser, gen: u64) {
        if self.generation() != gen {
            return;
        }
        if let Err(e) = store::write_json(&self.paths.list("me"), &user) {
            log::warn!("spotify: cache write: {e:#}");
        }
        self.st().user = Some(user);
        self.emit(SpEvent::Status);
    }

    /// Gate in front of every librespot connect: the account must be known to be Premium.
    ///
    /// Asks `/me` once (single attempt, no waiting out a rate limit), falls back to the cached
    /// profile when the Web API cannot answer, and refuses when neither says `premium`. A
    /// confirmed answer is trusted for [`PREMIUM_RECHECK`].
    async fn ensure_premium(&self) -> anyhow::Result<()> {
        let (cached, own) = {
            let s = self.st();
            if s.premium_ok.is_some_and(|t| t.elapsed() < PREMIUM_RECHECK) {
                return Ok(());
            }
            (s.user.as_ref().and_then(|u| u.product.clone()), s.web_token.is_some())
        };
        let gen = self.generation();
        // Development-Mode client ids may get a trimmed profile: ask with the built-in client too.
        let mut fresh = None;
        for auth in [ApiAuth::Web, ApiAuth::Keymaster].into_iter().take(if own { 2 } else { 1 }) {
            match self.fetch_me(auth, false).await {
                Ok(mut user) => {
                    let known = user.product.is_some();
                    fresh = user.product.clone();
                    if !known {
                        user.product = cached.clone();
                    }
                    self.store_user(user, gen);
                    if known {
                        break;
                    }
                }
                Err(e) => log::info!("spotify: account check unavailable ({e:#}); using the cached profile"),
            }
        }
        match fresh.or(cached).as_deref() {
            Some("premium") => {
                self.st().premium_ok = Some(Instant::now());
                Ok(())
            }
            Some(other) => Err(SpError::NotPremium(other.to_string()).into()),
            None => Err(SpError::PremiumUnknown.into()),
        }
    }

    /// True once the access point has told the account type. A non-Premium one invalidates the
    /// session (the patched librespot does that itself) and blocks connects until the next login.
    fn note_account_type(&self, s: &Session) -> bool {
        let Some(t) = s.get_user_attribute("type") else { return false };
        if t != "premium" {
            log::warn!("spotify: the access point reports a {t:?} account — streaming needs Premium");
            s.shutdown();
            {
                let mut st = self.st();
                st.premium_ok = None;
                st.streaming = StreamState::Error;
                st.error = Some(SpError::NotPremium(t.clone()).to_string());
                st.not_premium = Some(t);
            }
            self.emit(SpEvent::Status);
        }
        true
    }

    /// After a connect: wait for the product info, then clear the crash guard — the process
    /// survived the point where upstream librespot would have exited.
    fn watch_session(&self, s: Session) {
        let Some(me) = self.me.upgrade() else { return };
        self.spawn(async move {
            for _ in 0..40 {
                if me.note_account_type(&s) || s.is_invalid() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            me.marker_write(0);
        });
    }

    /// Connected librespot session (connects on first use, reconnects after a drop).
    pub(crate) async fn session(&self) -> anyhow::Result<Session> {
        self.require_enabled()?;
        let mut g = self.session.lock().await;
        if let Some(s) = g.as_ref() {
            if !s.is_invalid() {
                return Ok(s.clone());
            }
            self.note_account_type(s); // invalidated because the account is not Premium?
        }
        *g = None;
        let gen = self.generation();
        self.set_streaming(StreamState::Connecting);
        let r = self.connect().await;
        if self.generation() != gen || !self.is_enabled() {
            // Logged out / switched off while connecting: the session must not outlive that.
            if let Ok(s) = &r {
                s.shutdown();
                self.marker_write(0); // it connected and came back: not a crash
            }
            self.set_streaming(StreamState::Idle);
            return Err(if self.is_enabled() { SpError::NotLoggedIn } else { SpError::Disabled }.into());
        }
        match &r {
            Ok(s) => {
                *g = Some(s.clone());
                self.set_streaming(StreamState::Ready);
                self.watch_session(s.clone());
            }
            Err(e) => {
                self.set_streaming(StreamState::Error);
                self.set_error(Some(format!("{e:#}")));
            }
        }
        r
    }

    async fn connect(&self) -> anyhow::Result<Session> {
        if let Some(t) = self.st().not_premium.clone() {
            return Err(SpError::NotPremium(t).into());
        }
        let strikes = self.marker_count();
        if strikes >= MAX_CONNECT_STRIKES {
            return Err(SpError::CrashGuard.into());
        }
        self.ensure_premium().await?;
        // From here until the product info arrived a crash of the process leaves the marker behind.
        self.marker_write(strikes + 1);
        let r = self.connect_inner().await;
        if r.is_err() {
            self.marker_write(strikes); // it came back with an error: not a crash
        }
        r
    }

    async fn connect_inner(&self) -> anyhow::Result<Session> {
        let cache = Cache::new(Some(self.paths.root.clone()), None, Some(self.paths.files()), Some(AUDIO_CACHE_BYTES))
            .map_err(|e| anyhow!("cache: {e}"))?;
        let cfg = SessionConfig { device_id: self.device_id(), ..Default::default() };
        if let Some(creds) = cache.credentials() {
            let s = Session::new(cfg.clone(), Some(cache.clone()));
            match tokio::time::timeout(CONNECT_TIMEOUT, s.connect(creds, true)).await {
                Ok(Ok(())) => return Ok(s),
                Ok(Err(e)) => log::info!("spotify: stored credentials rejected ({e}); using OAuth token"),
                Err(_) => {
                    s.shutdown();
                    bail!(connect_timeout_text());
                }
            }
        }
        let token = self.keymaster_token(false).await?;
        let s = Session::new(cfg, Some(cache));
        match tokio::time::timeout(CONNECT_TIMEOUT, s.connect(Credentials::with_access_token(token), true)).await {
            Ok(Ok(())) => Ok(s),
            Ok(Err(e)) => {
                let m = format!("{e:?}");
                Err(if m.contains("Premium") {
                    anyhow!(tr("spotify.err.needPremium", "playback needs Spotify Premium"))
                } else if m.contains("BadCredentials") {
                    anyhow!(tr("spotify.err.badCredentials", "Spotify rejected the playback sign-in — sign out and sign in again"))
                } else {
                    anyhow!(tr_args("spotify.err.noConnection", "no connection to Spotify: {error}", &[("error", &e)]))
                })
            }
            Err(_) => {
                s.shutdown();
                Err(anyhow!(connect_timeout_text()))
            }
        }
    }

    // ------------------------------------------------------------------ Web API

    /// Time left in the current 429 window, if any.
    fn rate_limit_left(&self) -> Option<Duration> {
        leaf(&self.api_gate).limited_until.and_then(|u| u.checked_duration_since(Instant::now())).filter(|d| !d.is_zero())
    }

    /// A 429 arrived: every request waits out the window (instead of each one running into its own
    /// 429), and the log gets ONE line per window, however many requests are queued.
    fn note_rate_limit(&self, secs: u64) {
        let now = Instant::now();
        let until = now + Duration::from_secs(secs);
        let new_window = {
            let mut g = leaf(&self.api_gate);
            let new_window = g.limited_until.is_none_or(|u| u <= now);
            if g.limited_until.is_none_or(|u| u < until) {
                g.limited_until = Some(until);
            }
            new_window
        };
        if new_window {
            log::info!("spotify api: rate limited (429) — requests paused for {secs} s");
        }
    }

    fn log_offline(&self, what: &str, e: &dyn std::fmt::Display) {
        let due = {
            let mut g = leaf(&self.api_gate);
            let due = g.offline_logged.is_none_or(|t| t.elapsed() >= OFFLINE_LOG_EVERY);
            if due {
                g.offline_logged = Some(Instant::now());
            }
            due
        };
        if due {
            log::warn!("spotify api {what}: {e} (further network errors are not logged for {} s)", OFFLINE_LOG_EVERY.as_secs());
        }
    }

    async fn api_get<T: DeserializeOwned>(&self, path: &str) -> anyhow::Result<T> {
        self.api_request(path, ApiAuth::Web, true).await
    }

    /// GET an API path (or a paging `next` URL). `patient = false`: a single attempt that never
    /// waits (used where a quick «don't know» beats a late answer).
    async fn api_request<T: DeserializeOwned>(&self, path: &str, auth: ApiAuth, patient: bool) -> anyhow::Result<T> {
        let url = api_url(&self.endpoints.api, path).ok_or_else(bad_page_url)?;
        // Never log the query string (it holds the search text).
        let what = path.split('?').next().unwrap_or("").trim_start_matches(self.endpoints.api.as_str()).to_string();
        let http = self.net()?.http.clone();
        let mut reauthed = false;
        let mut force = false;
        let mut attempt = 0u32;
        loop {
            attempt += 1;
            if let Some(wait) = self.rate_limit_left() {
                if !patient {
                    return Err(SpError::RateLimited.into());
                }
                tokio::time::sleep(wait).await;
            }
            self.require_enabled()?; // switched off while waiting
            let force_now = std::mem::take(&mut force);
            let token = match auth {
                ApiAuth::Web => self.web_token(force_now).await?,
                ApiAuth::Keymaster => self.keymaster_token(force_now).await?,
            };
            let resp = match http.get(&url).bearer_auth(&token).send().await {
                Ok(r) => r,
                Err(e) => {
                    if patient && attempt < 3 {
                        tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                        continue;
                    }
                    self.log_offline(&what, &e.without_url());
                    return Err(SpError::Offline.into());
                }
            };
            let status = resp.status().as_u16();
            if (200..300).contains(&status) {
                let b = resp.bytes().await.map_err(|_| SpError::Offline)?;
                return serde_json::from_slice(&b).with_context(|| format!("bad JSON from {what}"));
            }
            let ra = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_string);
            if status == 429 {
                self.note_rate_limit(ra.as_deref().and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(2).clamp(1, 60));
            }
            match retry_policy(status, ra.as_deref(), attempt, reauthed) {
                Retry::Reauth => {
                    reauthed = true;
                    force = true;
                }
                Retry::After(_) if !patient => {
                    return Err(if status == 429 { SpError::RateLimited } else { SpError::Offline }.into());
                }
                // A 429 waits at the top of the loop (shared window); 5xx waits here.
                Retry::After(s) if status != 429 => tokio::time::sleep(Duration::from_secs(s)).await,
                Retry::After(_) => {}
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
        let mut seen = HashSet::new();
        while let Some(u) = next.take() {
            let abs = api_url(&self.endpoints.api, &u).ok_or_else(bad_page_url)?;
            if !seen.insert(abs) {
                break; // a `next` that points at an earlier page would never end
            }
            let p: Paging<T> = self.api_get(&u).await?;
            out.extend(p.items.into_iter().flatten());
            if out.len() >= cap || seen.len() >= MAX_PAGES {
                break;
            }
            next = p.next;
        }
        Ok(out)
    }

    async fn fetch_me(&self, auth: ApiAuth, patient: bool) -> anyhow::Result<SpUser> {
        let m: Me = self.api_request("/me", auth, patient).await?;
        let cover_key = self.ids().cover_key(m.images.as_ref());
        self.mark_dirty();
        Ok(SpUser {
            name: m.display_name.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| m.id.clone()),
            id: m.id,
            product: m.product,
            country: m.country,
            cover_key,
        })
    }

    fn bitrate(&self) -> u32 {
        self.st().config.bitrate()
    }

    /// Register tracks (ids + store) and return their ids in order.
    fn ingest<'a>(&self, items: impl IntoIterator<Item = (&'a TrackObj, Option<&'a AlbumObj>, i64)>) -> Vec<TrackId> {
        let br = self.bitrate();
        let mut out = Vec::new();
        {
            // Lock order: ids → tracks → norms.
            let mut ids = self.ids();
            let mut store = self.tracks_w();
            let norms = self.norms();
            for (t, al, added) in items {
                if let Some(mut tr) = to_track(&mut ids, t, al, added, br) {
                    if let Some(old) = store.map.get(&tr.id) {
                        tr.play_count = old.play_count;
                        tr.last_played = old.last_played;
                        if tr.added_at == 0 {
                            tr.added_at = old.added_at;
                        }
                    }
                    if let Some(n) = norms.get(&tr.id) {
                        apply_norm(&mut tr, n);
                    }
                    out.push(tr.id);
                    store.map.insert(tr.id, tr);
                }
            }
        }
        self.mark_dirty();
        out
    }

    pub(crate) fn learn_norm(&self, uri: &str, n: Norm) {
        let Some(id) = self.ids().get(uri) else { return };
        let changed = self.norms().insert(id, n) != Some(n);
        if changed {
            if let Some(t) = self.tracks_w().map.get_mut(&id) {
                apply_norm(t, &n);
            }
            self.mark_dirty();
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
        let store = self.tracks_r();
        let mut seen = HashSet::new();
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

    /// Write a cache file for work that started at generation `gen`. Skipped after a logout /
    /// disable in between (the cache must not come back). The id map is flushed first: a list on
    /// disk must never refer to ids that are not (audit: quit within the saver's 3 s → wrong tracks).
    fn write_cache<T: Serialize>(&self, path: &Path, v: &T, gen: u64) -> bool {
        if self.generation() != gen {
            return false;
        }
        self.flush();
        match store::write_json(path, v) {
            Ok(()) => true,
            Err(e) => {
                log::warn!("spotify: cache write: {e:#}");
                false
            }
        }
    }

    /// A background refresh of `key` failed recently — don't start another one yet.
    fn cooling_down(&self, key: &str) -> bool {
        leaf(&self.refresh_failed).get(key).is_some_and(|t| t.elapsed() < REFRESH_RETRY_COOLDOWN)
    }

    /// Claim the background refresh of `key` (false: one is running, or it failed a moment ago).
    fn begin_refresh(&self, key: &str) -> bool {
        !self.cooling_down(key) && leaf(&self.refreshing).insert(key.to_string())
    }

    fn end_refresh(&self, key: &str, ok: bool) {
        leaf(&self.refreshing).remove(key);
        if ok {
            leaf(&self.refresh_failed).remove(key);
        } else {
            leaf(&self.refresh_failed).insert(key.to_string(), Instant::now());
        }
    }

    /// Tracks of a list: `"saved"`, `"playlist:<id>"`, `"album:<id>"`, `"artist:<id>"` (top tracks).
    /// Cached lists return instantly (stale ones refresh in the background → `SpEvent::List`).
    pub fn list(self: &Arc<Self>, key: &str, force: bool) -> anyhow::Result<SpList> {
        self.require_enabled()?;
        let path = self.paths.list(key);
        let cached: Option<CachedList> = store::read_json(&path);
        if let (Some(c), false) = (&cached, force) {
            let refreshing = self.is_logged_in() && self.is_stale(key, c) && self.refresh_in_background(key);
            return Ok(self.list_result(key, c, refreshing));
        }
        let me = self.clone();
        let k = key.to_string();
        let gen = self.generation();
        match self.run(async move { me.fetch_list(&k).await }) {
            Ok(c) => {
                self.write_cache(&path, &c, gen);
                self.set_error(None);
                Ok(self.list_result(key, &c, false))
            }
            Err(e) => match cached {
                Some(c) => Ok(self.list_result(key, &c, false)), // offline: serve what we have
                None => Err(e),
            },
        }
    }

    /// True when a refresh is (now) running. `SpEvent::List` follows when it ends — changed or
    /// not, failed or not — so the UI can drop its «refreshing» state.
    fn refresh_in_background(self: &Arc<Self>, key: &str) -> bool {
        if leaf(&self.refreshing).contains(key) {
            return true;
        }
        if !self.begin_refresh(key) {
            return false;
        }
        let me = self.clone();
        let k = key.to_string();
        let gen = self.generation();
        let started = self.spawn(async move {
            let r = me.fetch_list(&k).await;
            me.end_refresh(&k, r.is_ok());
            match r {
                Ok(c) => {
                    me.write_cache(&me.paths.list(&k), &c, gen);
                }
                Err(e) => log::info!("spotify: refresh {k}: {e:#}"),
            }
            if me.generation() == gen {
                me.emit(SpEvent::List { key: k });
            }
        });
        if !started {
            leaf(&self.refreshing).remove(key);
        }
        started
    }

    fn cached_playlists(&self) -> Option<CachedPlaylists> {
        store::read_json(&self.paths.list("playlists"))
    }

    async fn fetch_playlists(&self) -> anyhow::Result<Vec<SpPlaylist>> {
        let v: Vec<PlaylistObj> = self.api_paged("/me/playlists?limit=50", 5000).await?;
        let me = self.st().user.as_ref().map(|u| u.id.clone());
        let out = {
            let mut ids = self.ids();
            v.iter().map(|p| to_playlist(&mut ids, p, me.as_deref())).collect()
        };
        self.mark_dirty();
        Ok(out)
    }

    /// The user's playlists (own + followed). Cached; refreshes in the background when stale.
    pub fn playlists(self: &Arc<Self>, force: bool) -> anyhow::Result<Vec<SpPlaylist>> {
        self.require_enabled()?;
        let gen = self.generation();
        if let (Some(c), false) = (self.cached_playlists(), force) {
            if self.is_logged_in() && auth::now_unix() - c.fetched_at > STALE_PLAYLISTS_SECS && self.begin_refresh("playlists") {
                let me = self.clone();
                let started = self.spawn(async move {
                    let r = me.fetch_playlists().await;
                    me.end_refresh("playlists", r.is_ok());
                    if let Ok(v) = r {
                        let changed = me.cached_playlists().map(|c| c.items) != Some(v.clone());
                        if me.write_cache(&me.paths.list("playlists"), &CachedPlaylists { fetched_at: auth::now_unix(), items: v }, gen) && changed {
                            me.emit(SpEvent::Playlists);
                        }
                    }
                });
                if !started {
                    leaf(&self.refreshing).remove("playlists");
                }
            }
            return Ok(c.items);
        }
        let me = self.clone();
        match self.run(async move { me.fetch_playlists().await }) {
            Ok(v) => {
                self.write_cache(&self.paths.list("playlists"), &CachedPlaylists { fetched_at: auth::now_unix(), items: v.clone() }, gen);
                Ok(v)
            }
            Err(e) => self.cached_playlists().map(|c| c.items).ok_or(e),
        }
    }

    async fn fetch_albums(&self) -> anyhow::Result<Vec<SpAlbum>> {
        let v: Vec<SavedAlbum> = self.api_paged("/me/albums?limit=50&market=from_token", 5000).await?;
        let out = {
            let mut ids = self.ids();
            v.iter().filter_map(|s| to_album(&mut ids, &s.album)).collect()
        };
        self.mark_dirty();
        Ok(out)
    }

    /// Saved albums («Альбомы» in the Spotify view). Cached; a stale cache is returned at once and
    /// refreshed in the background (`SpEvent::Albums` follows if it changed).
    pub fn saved_albums(self: &Arc<Self>, force: bool) -> anyhow::Result<Vec<SpAlbum>> {
        self.require_enabled()?;
        let path = self.paths.list("albums");
        let gen = self.generation();
        let cached: Option<CachedAlbums> = store::read_json(&path);
        if let (Some(c), false) = (&cached, force) {
            if self.is_logged_in() && auth::now_unix() - c.fetched_at > STALE_SAVED_SECS && self.begin_refresh("albums") {
                let me = self.clone();
                let (p, old) = (path.clone(), c.items.clone());
                let started = self.spawn(async move {
                    let r = me.fetch_albums().await;
                    me.end_refresh("albums", r.is_ok());
                    if let Ok(v) = r {
                        let changed = old != v;
                        if me.write_cache(&p, &CachedAlbums { fetched_at: auth::now_unix(), items: v }, gen) && changed {
                            me.emit(SpEvent::Albums);
                        }
                    }
                });
                if !started {
                    leaf(&self.refreshing).remove("albums");
                }
            }
            return Ok(c.items.clone());
        }
        let me = self.clone();
        match self.run(async move { me.fetch_albums().await }) {
            Ok(v) => {
                self.write_cache(&path, &CachedAlbums { fetched_at: auth::now_unix(), items: v.clone() }, gen);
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
        self.require_enabled()?;
        // Development-Mode client ids are capped at limit=10 since Feb 2026.
        let limit = if self.st().web_token.is_some() { 10 } else { 20 };
        let me = self.clone();
        let url = format!("/search?q={}&type=track,album,artist,playlist&limit={limit}&market=from_token", encode_query(q));
        let r: SearchResp = self.run(async move { me.api_get(&url).await })?;
        Ok(self.search_result(q, r))
    }

    /// Turn a search response into ids / models. Lock order (see `locks`): everything that needs
    /// the id map happens before the track store is read — the old code read-locked the tracks and
    /// then took the id map, the reverse of `ingest`, which could deadlock both for good.
    fn search_result(&self, q: &str, r: SearchResp) -> SpSearch {
        let tracks: Vec<TrackObj> = r.tracks.map(|p| p.items.into_iter().flatten().collect()).unwrap_or_default();
        let track_ids = self.ingest(tracks.iter().map(|t| (t, None, 0)));
        let me_id = self.st().user.as_ref().map(|u| u.id.clone());
        let (albums, artists, playlists) = {
            let mut idm = self.ids();
            (
                r.albums.map(|p| p.items.iter().flatten().filter_map(|a| to_album(&mut idm, a)).collect()).unwrap_or_default(),
                r.artists.map(|p| p.items.iter().flatten().filter_map(|a| to_artist(&mut idm, a)).collect()).unwrap_or_default(),
                r.playlists.map(|p| p.items.iter().flatten().map(|x| to_playlist(&mut idm, x, me_id.as_deref())).collect()).unwrap_or_default(),
            )
        };
        self.mark_dirty();
        let tracks = {
            let store = self.tracks_r();
            track_ids.iter().filter_map(|i| store.map.get(i).cloned()).collect()
        };
        SpSearch { query: q.to_string(), tracks, track_ids, albums, artists, playlists }
    }

    // ------------------------------------------------------------------ track identity (engine/app)
    // These work from disk whether or not Spotify is enabled (SMTC / tray metadata, covers).

    pub fn track(&self, id: TrackId) -> Option<Track> {
        self.tracks_r().map.get(&id).cloned()
    }

    pub fn tracks(&self, ids: &[TrackId]) -> Vec<Track> {
        let s = self.tracks_r();
        ids.iter().filter_map(|i| s.map.get(i).cloned()).collect()
    }

    /// Every Spotify track seen so far (UI merges them on startup so restored queues render).
    pub fn known_tracks(&self) -> Vec<Track> {
        self.tracks_r().map.values().cloned().collect()
    }

    pub fn uri_of(&self, id: TrackId) -> Option<String> {
        self.ids().uri(id).map(str::to_string)
    }

    /// What the engine needs to play a negative id (cheap: no network, three short locks).
    /// None while Spotify is switched off — the engine then skips the track like any missing one.
    pub fn source(&self, id: TrackId) -> Option<TrackSource> {
        if !self.enabled.load(Ordering::Acquire) {
            return None;
        }
        let uri = self.uri_of(id)?;
        if !uri.starts_with("spotify:track:") {
            return None;
        }
        let t = self.track(id);
        let n = self.norms().get(&id).copied();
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

    /// Count a play that began now (see [`Spotify::record_play_at`]).
    pub fn record_play(&self, id: TrackId) -> bool {
        self.record_play_at(id, auth::now_unix() * 1000)
    }

    /// Count a play of a Spotify track that began at `started_at` (unix ms): the play count goes
    /// up and `last_played` moves forward to it (never back). The app calls this when a play
    /// has passed its scrobble rule — the same one as for library tracks — not when a track
    /// merely starts. False = unknown track (nothing changed).
    pub fn record_play_at(&self, id: TrackId, started_at: i64) -> bool {
        let hit = match self.tracks_w().map.get_mut(&id) {
            Some(t) => {
                t.play_count += 1;
                t.last_played = Some(t.last_played.map_or(started_at, |l| l.max(started_at)));
                true
            }
            None => false,
        };
        if hit {
            self.mark_dirty();
        }
        hit
    }

    // ------------------------------------------------------------------ covers

    fn cover_path(&self, url: &str) -> PathBuf {
        use sha2::Digest;
        let h = sha2::Sha256::digest(url.as_bytes());
        let name: String = h[..10].iter().map(|b| format!("{b:02x}")).collect();
        self.paths.covers.join(format!("{name}.jpg"))
    }

    /// Image bytes for a `sp:` cover key at ≥ `size` px, downloaded once into data/covers/spotify/.
    /// While Spotify is switched off only what is already on disk is served (any size).
    pub fn cover_bytes(&self, key: &str, size: u32) -> Option<(String, Vec<u8>)> {
        let (url, all) = {
            let ids = self.ids();
            (ids.cover_url(key, size)?, ids.cover_urls(key))
        };
        let path = self.cover_path(&url);
        if let Ok(b) = std::fs::read(&path) {
            store::touch_cover(&path); // least-recently-used order for `prune_covers`
            return Some((sniff_mime(&b).into(), b));
        }
        if !self.is_enabled() {
            return all.iter().find_map(|u| std::fs::read(self.cover_path(u)).ok()).map(|b| (sniff_mime(&b).into(), b));
        }
        let http = self.net().ok()?.http.clone();
        let b = self
            .run(async move {
                let r = http.get(&url).send().await.map_err(|e| anyhow!("{}", e.without_url()))?;
                if !r.status().is_success() {
                    bail!("HTTP {}", r.status().as_u16());
                }
                Ok(r.bytes().await.map_err(|e| anyhow!("{}", e.without_url()))?.to_vec())
            })
            .ok()?;
        let _ = store::write_atomic(&path, &b);
        // a long browsing session must not outgrow the limit before the next start
        if self.cover_downloads.fetch_add(1, Ordering::AcqRel) % COVERS_PRUNE_EVERY == COVERS_PRUNE_EVERY - 1 {
            self.prune_covers();
        }
        Some((sniff_mime(&b).into(), b))
    }

    /// Keep `data/covers/spotify/` within [`COVERS_MAX_BYTES`] / [`COVERS_MAX_AGE`] (see
    /// `store::prune_cover_cache`). Disk only; called once when Spotify is switched on and
    /// after every [`COVERS_PRUNE_EVERY`] downloads. Returns (files removed, bytes freed).
    pub fn prune_covers(&self) -> (usize, u64) {
        let (n, bytes) = store::prune_cover_cache(&self.paths.covers, COVERS_MAX_BYTES, COVERS_MAX_BYTES / 4 * 3, COVERS_MAX_AGE, std::time::SystemTime::now());
        if n > 0 {
            log::info!("spotify: cover cache: removed {n} files ({} MB)", bytes >> 20);
        }
        (n, bytes)
    }
}

fn apply_norm(t: &mut Track, n: &Norm) {
    t.rg_track_gain = Some(n.track_gain);
    t.rg_track_peak = Some(n.track_peak);
    t.rg_album_gain = Some(n.album_gain);
    t.rg_album_peak = Some(n.album_peak);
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
pub fn new_detached(data_dir: &Path) -> Arc<Spotify> {
    Spotify::build(data_dir, Endpoints::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::atomic::AtomicUsize;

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

    // -------------------------------------------------------------- a local HTTP mock

    struct Mock {
        url: String,
        hits: Arc<AtomicUsize>,
    }

    impl Mock {
        fn hits(&self) -> usize {
            self.hits.load(Ordering::SeqCst)
        }
        fn endpoints(&self) -> Endpoints {
            Endpoints { token: format!("{}/api/token", self.url), api: format!("{}/v1", self.url) }
        }
    }

    type Reply = (u16, Vec<(&'static str, String)>, String);

    /// Minimal HTTP/1.1 server on 127.0.0.1: `handler(hit number (1-based), base url, target, body)`.
    fn mock(handler: impl Fn(usize, &str, &str, &str) -> Reply + Send + Sync + 'static) -> Mock {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let (h2, base, handler) = (hits.clone(), url.clone(), Arc::new(handler));
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { break };
                let (hits, base, handler) = (h2.clone(), base.clone(), handler.clone());
                std::thread::spawn(move || {
                    let (mut buf, mut chunk) = (Vec::new(), [0u8; 4096]);
                    let head_end = loop {
                        match s.read(&mut chunk) {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break i + 4;
                        }
                    };
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let len = head
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                        .unwrap_or(0);
                    while buf.len() < head_end + len {
                        match s.read(&mut chunk) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let body = String::from_utf8_lossy(&buf[head_end..]).to_string();
                    let n = hits.fetch_add(1, Ordering::SeqCst) + 1;
                    let (status, headers, out) = handler(n, &base, &target, &body);
                    let mut r = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n", out.len());
                    for (k, v) in headers {
                        r += &format!("{k}: {v}\r\n");
                    }
                    r += "\r\n";
                    r += &out;
                    let _ = s.write_all(r.as_bytes());
                });
            }
        });
        Mock { url, hits }
    }

    fn token_file(d: &Path, name: &str, client_id: &str, expires_in: i64) {
        let t = StoredToken {
            client_id: client_id.into(),
            access_token: "old-access".into(),
            refresh_token: "old-refresh".into(),
            expires_at: auth::now_unix() + expires_in,
            scopes: vec![],
        };
        t.save(&Paths::new(d).root.join(name)).unwrap();
    }

    fn is_err<T>(r: anyhow::Result<T>, want: fn(&SpError) -> bool) -> bool {
        match r {
            Ok(_) => false,
            Err(e) => e.downcast_ref::<SpError>().is_some_and(want),
        }
    }

    const NEW_TOKEN: &str = r#"{"access_token":"new-access","refresh_token":"rotated","expires_in":3600}"#;

    // -------------------------------------------------------------- off by default

    #[test]
    fn inert_until_enabled() {
        let d = tmp("inert");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
        let cover_key = {
            // State left behind by an earlier run with Spotify on (the switch itself was never persisted).
            let sp = new_detached(&d);
            sp.activate();
            sp.ingest([(&track_json("aaa"), None, 0)]);
            sp.flush();
            let t = sp.track(-1).unwrap();
            std::fs::create_dir_all(&sp.paths.covers).unwrap();
            std::fs::write(sp.cover_path("https://i.scdn.co/image/x"), [0xff, 0xd8, 0xff]).unwrap();
            t.cover_key.unwrap()
        };

        let sp = new_detached(&d);
        assert!(!sp.is_enabled());
        assert!(sp.net.get().is_none() && sp.disk.get().is_none(), "nothing is created or read at startup");
        assert!(!sp.status().logged_in, "the token file is not read while disabled");
        let errs = [
            sp.list("saved", false).map(|_| ()),
            sp.playlists(false).map(|_| ()),
            sp.saved_albums(false).map(|_| ()),
            sp.search("x").map(|_| ()),
            sp.login(false).map(|_| ()), // must fail before a browser is opened
        ];
        for r in errs {
            let e = r.unwrap_err();
            assert!(matches!(e.downcast_ref::<SpError>(), Some(SpError::Disabled)), "{e:#}");
            assert_eq!(format!("{e:#}"), "Spotify is off");
        }
        sp.prewarm();
        assert!(sp.source(-1).is_none(), "a restored Spotify track is skipped, not resolved");
        assert!(sp.disk.get().is_none(), "…without even reading the id map");
        assert!(sp.net.get().is_none(), "no runtime while disabled");
        // Metadata and covers that are on disk are still served (tray / SMTC / `sp:` covers).
        assert_eq!(sp.track(-1).unwrap().title, "T aaa");
        assert_eq!(sp.cover_bytes(&cover_key, 64).unwrap().0, "image/jpeg");
        assert!(sp.cover_bytes("sp:0000000000000000", 64).is_none());
        assert!(sp.net.get().is_none(), "a cover miss does not go to the network while disabled");

        // The UI switch: tokens are read; still no runtime until something needs the network.
        sp.set_enabled(true).unwrap();
        assert!(sp.is_enabled() && sp.status().logged_in);
        assert!(sp.source(-1).is_some());
        assert!(sp.net.get().is_none());

        // Persisted: the next start resolves ids for the session restore, but stays offline
        // until the UI reports the switch again.
        let next = new_detached(&d);
        assert!(next.source(-1).is_some());
        assert!(!next.is_enabled() && !next.status().logged_in && next.net.get().is_none());
        assert!(is_err(next.list("saved", false), |e| matches!(e, SpError::Disabled)));

        // Off again: inert, persisted, and the login stays on disk.
        sp.set_enabled(false).unwrap();
        assert!(!sp.is_enabled() && !sp.status().logged_in && sp.source(-1).is_none());
        assert!(new_detached(&d).source(-1).is_none());
        assert!(Paths::new(&d).token().exists());
    }

    #[test]
    fn logged_out_state_and_ids_persist() {
        let d = tmp("ids");
        let sp = new_detached(&d);
        sp.activate();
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
        assert!(sp.record_play_at(-3, 2_000_000));
        assert!(sp.record_play_at(-3, 1_000_000), "a play reported late still counts …");
        assert_eq!(sp.track(-3).unwrap().last_played, Some(2_000_000), "… but does not move `last_played` back");
        assert!(!sp.record_play_at(-99, 5), "unknown track");
        assert!(!sp.record_play(-2), "an album id is not a track");
        sp.flush();
        drop(sp);
        let sp = new_detached(&d);
        sp.activate();
        assert_eq!(sp.uri_of(-3).as_deref(), Some("spotify:track:bbb"));
        let t = sp.track(-3).unwrap();
        assert_eq!((t.play_count, t.added_at, t.title.as_str()), (2, 5, "T bbb"));
        assert_eq!(sp.track(-1).unwrap().rg_track_gain, Some(-5.0));
        assert_eq!(sp.known_tracks().len(), 2);
        // Re-ingesting keeps ids and play counts.
        let ids = sp.ingest([(&b, None, 0)]);
        assert_eq!(ids, vec![-3]);
        assert_eq!(sp.track(-3).unwrap().play_count, 2);
    }

    #[test]
    fn lost_id_map_drops_what_referred_to_it() {
        let d = tmp("lostids");
        let sp = new_detached(&d);
        let ids = sp.ingest([(&track_json("aaa"), None, 0)]);
        sp.flush();
        store::write_json(&sp.paths.list("playlist:p1"), &CachedList { fetched_at: 1, snapshot_id: None, track_ids: ids }).unwrap();
        store::write_json(&sp.paths.list("me"), &serde_json::json!({"id":"u","name":"U","product":"premium","country":null,"coverKey":null})).unwrap();
        drop(sp);
        std::fs::write(Paths::new(&d).ids(), b"{ truncated").unwrap();
        let sp = new_detached(&d);
        assert!(sp.known_tracks().is_empty(), "tracks whose ids are unknown must not be served");
        assert!(!sp.paths.list("playlist:p1").exists(), "…nor lists that refer to them");
        assert!(sp.paths.list("me").exists());
        // Numbering restarts consistently.
        assert_eq!(sp.ingest([(&track_json("zzz"), None, 0)]), vec![-1]);
        assert_eq!(sp.track(-1).unwrap().title, "T zzz");
    }

    #[test]
    fn lists_without_login_fail_cleanly_and_cache_serves() {
        let d = tmp("lists");
        let sp = new_detached(&d);
        sp.activate();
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
        let sp = new_detached(&d);
        assert!(sp.set_client_id(Some("nope".into())).is_err());
        sp.set_client_id(Some("0123456789abcdef0123456789ABCDEF".into())).unwrap();
        assert_eq!(sp.status().client_id.as_deref(), Some("0123456789abcdef0123456789ABCDEF"));
        sp.set_client_id(Some(" ".into())).unwrap();
        assert_eq!(sp.status().client_id, None);
        sp.set_bitrate(160).unwrap();
        assert_eq!(new_detached(&d).status().bitrate, 160);
    }

    #[test]
    fn engine_scheme_routes_to_spotify() {
        let d = tmp("scheme");
        let sp = Spotify::init(&d);
        let open = || match riff_engine::open_decoder(Path::new("spotify:track:4uLU6hMCjMI75M1A2tKUQC"), 0.0, None) {
            Ok(_) => panic!("must fail"),
            Err(e) => format!("{e:#}"),
        };
        // Disabled: the registered factory answers at once (instead of "file not found") and
        // starts nothing.
        assert_eq!(open(), "Spotify is off");
        assert!(sp.net.get().is_none());
        // Enabled but not logged in.
        sp.activate();
        let e = open();
        assert!(e.contains("not signed in"), "{e}");
    }

    // -------------------------------------------------------------- tokens

    #[test]
    fn transient_token_errors_keep_the_login() {
        for (status, retry_after, want_rate_limited) in [(503u16, None, false), (429, Some("40"), true), (500, None, false)] {
            let m = mock(move |_, _, _, _| (status, retry_after.map(|v| ("retry-after", v.to_string())).into_iter().collect(), "<html>oops</html>".into()));
            let d = tmp(&format!("tok{status}"));
            token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, -10); // expired: a refresh is needed
            let sp = Spotify::build(&d, m.endpoints());
            sp.activate();
            store::write_json(&sp.paths.list("saved"), &CachedList::default()).unwrap();
            std::fs::write(sp.paths.root.join("credentials.json"), b"{}").unwrap();

            let me = sp.clone();
            let r = sp.run(async move { me.keymaster_token(false).await });
            if want_rate_limited {
                assert!(is_err(r, |e| matches!(e, SpError::RateLimited)));
            } else {
                assert!(is_err(r, |e| matches!(e, SpError::Offline)));
            }
            assert!(sp.status().logged_in, "{status} must not log the user out");
            assert!(sp.paths.token().exists() && sp.paths.list("saved").exists() && sp.paths.root.join("credentials.json").exists());
            assert_eq!(StoredToken::load(&sp.paths.token()).unwrap().refresh_token, "old-refresh");
            assert_eq!(m.hits(), 1);

            // Backoff: the endpoint is left alone until the window ends (also by Web API calls).
            for _ in 0..3 {
                let me = sp.clone();
                assert!(sp.run(async move { me.web_token(false).await }).is_err());
            }
            assert_eq!(m.hits(), 1, "no hammering inside the backoff window");
            let b = leaf(&sp.backoff)[TokenKind::Keymaster as usize];
            let left = b.until.unwrap().saturating_duration_since(Instant::now()).as_secs();
            let want = if status == 429 { 35..=40 } else { 1..=5 };
            assert!(want.contains(&left), "{status}: backoff {left} s");
        }
    }

    #[test]
    fn a_still_valid_token_survives_a_failed_early_refresh() {
        let m = mock(|_, _, _, _| (502, vec![], String::new()));
        let d = tmp("tokearly");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 60); // inside the 2 min refresh margin
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        let me = sp.clone();
        assert_eq!(sp.run(async move { me.keymaster_token(false).await }).unwrap(), "old-access");
        let me = sp.clone();
        assert_eq!(sp.run(async move { me.keymaster_token(false).await }).unwrap(), "old-access");
        assert_eq!(m.hits(), 1);
        // …but a token the server just refused (401 → force) is not handed out again.
        let me = sp.clone();
        assert!(is_err(sp.run(async move { me.keymaster_token(true).await }), |e| matches!(e, SpError::Offline)));
    }

    #[test]
    fn invalid_grant_ends_the_login_but_keeps_the_cache() {
        let m = mock(|_, _, _, _| (400, vec![], r#"{"error":"invalid_grant","error_description":"Refresh token revoked"}"#.into()));
        let d = tmp("tokgrant");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, -10);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        store::write_json(&sp.paths.list("saved"), &CachedList::default()).unwrap();
        let me = sp.clone();
        assert!(is_err(sp.run(async move { me.keymaster_token(false).await }), |e| matches!(e, SpError::NotLoggedIn)));
        let st = sp.status();
        assert!(!st.logged_in);
        assert!(st.error.unwrap().contains("sign in again"));
        assert!(!sp.paths.token().exists());
        assert!(sp.paths.list("saved").exists(), "the offline cache survives an expired session");
        // A config-type refusal (wrong client) is not a dead token either.
        let m = mock(|_, _, _, _| (400, vec![], r#"{"error":"invalid_client"}"#.into()));
        let d = tmp("tokclient");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, -10);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        let me = sp.clone();
        assert!(sp.run(async move { me.keymaster_token(false).await }).is_err());
        assert!(sp.status().logged_in && sp.paths.token().exists());
    }

    #[test]
    fn refresh_is_single_flight_for_both_clients() {
        const OWN: &str = "0123456789abcdef0123456789abcdef";
        for kind in [TokenKind::Keymaster, TokenKind::Own] {
            // Spotify rotates refresh tokens: only the first request with the old one succeeds.
            let m = mock(|n, _, _, body| {
                std::thread::sleep(Duration::from_millis(150));
                if n == 1 && body.contains("refresh_token=old-refresh") {
                    (200, vec![], NEW_TOKEN.into())
                } else {
                    (400, vec![], r#"{"error":"invalid_grant"}"#.into())
                }
            });
            let d = tmp(&format!("flight{}", kind as usize));
            let sp = Spotify::build(&d, m.endpoints());
            sp.set_client_id(Some(OWN.into())).unwrap();
            token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, if kind == TokenKind::Keymaster { -10 } else { 3600 });
            if kind == TokenKind::Own {
                token_file(&d, "token_webapi.json", OWN, -10);
            }
            sp.activate();
            let got: Vec<String> = std::thread::scope(|s| {
                let hs: Vec<_> = (0..8)
                    .map(|_| {
                        let sp = sp.clone();
                        s.spawn(move || {
                            let me = sp.clone();
                            sp.run(async move { me.web_token(false).await }).unwrap()
                        })
                    })
                    .collect();
                hs.into_iter().map(|h| h.join().unwrap()).collect()
            });
            // Keymaster case: there is no own token, so web_token falls through to keymaster.
            assert!(got.iter().all(|t| t == "new-access"), "{kind:?}: {got:?}");
            assert_eq!(m.hits(), 1, "{kind:?}: one refresh for 8 concurrent callers");
            let st = sp.status();
            assert!(st.logged_in && (kind == TokenKind::Keymaster || st.client_id_connected));
            let file = if kind == TokenKind::Keymaster { sp.paths.token() } else { sp.paths.token_webapi() };
            assert_eq!(StoredToken::load(&file).unwrap().refresh_token, "rotated");
            // A forced refresh by a caller that saw the OLD token is satisfied by the new one too.
            let me = sp.clone();
            assert_eq!(sp.run(async move { me.token_for(kind, false).await }).unwrap().as_deref(), Some("new-access"));
            assert_eq!(m.hits(), 1);
        }
    }

    // -------------------------------------------------------------- the process must survive

    fn me_json(product: &str) -> String {
        format!(r#"{{"id":"u1","display_name":"U","product":{product},"country":"KZ"}}"#)
    }

    fn premium_check(sp: &Arc<Spotify>) -> anyhow::Result<()> {
        let me = sp.clone();
        sp.run(async move { me.ensure_premium().await })
    }

    #[test]
    fn no_session_without_confirmed_premium() {
        // Free account: refused before librespot is touched.
        let m = mock(|_, _, target, _| if target.starts_with("/v1/me") { (200, vec![], me_json("\"free\"")) } else { (404, vec![], String::new()) });
        let d = tmp("free");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        assert!(is_err(premium_check(&sp), |e| matches!(e, SpError::NotPremium(t) if t == "free")));
        let me = sp.clone();
        let r = sp.run(async move { me.session().await.map(|_| ()) });
        assert!(is_err(r, |e| matches!(e, SpError::NotPremium(_))));
        assert!(!sp.paths.connecting().exists(), "no connect was started");
        assert!(!sp.paths.root.join("credentials.json").exists());
        let st = sp.status();
        assert_eq!(st.streaming, StreamState::Error);
        assert!(st.error.unwrap().contains("Premium"));
        assert_eq!(st.user.unwrap().product.as_deref(), Some("free"), "the profile is cached for the UI");

        // Premium: confirmed once, then trusted without asking again.
        let m = mock(|_, _, _, _| (200, vec![], me_json("\"premium\"")));
        let d = tmp("premium");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        premium_check(&sp).unwrap();
        premium_check(&sp).unwrap();
        assert_eq!(m.hits(), 1);

        // Web API down / rate limited: the cached profile decides; without one it is a refusal.
        for (status, cached, ok) in [(500u16, Some("premium"), true), (429, Some("premium"), true), (500, Some("open"), false), (429, None, false), (500, None, false)] {
            let m = mock(move |_, _, _, _| (status, vec![("retry-after", "30".to_string())], String::new()));
            let d = tmp(&format!("me{status}{}", cached.unwrap_or("none")));
            token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
            let sp = Spotify::build(&d, m.endpoints());
            if let Some(p) = cached {
                store::write_json(&sp.paths.list("me"), &SpUser { id: "u1".into(), name: "U".into(), product: Some(p.into()), country: None, cover_key: None }).unwrap();
            }
            sp.activate();
            let t0 = Instant::now();
            let r = premium_check(&sp);
            assert!(t0.elapsed() < Duration::from_secs(5), "the check never waits out a rate limit");
            match (ok, cached) {
                (true, _) => r.unwrap(),
                (false, Some(_)) => assert!(is_err(r, |e| matches!(e, SpError::NotPremium(t) if t == "open"))),
                (false, None) => assert!(is_err(r, |e| matches!(e, SpError::PremiumUnknown))),
            }
            assert_eq!(m.hits(), 1, "single attempt");
        }

        // A profile without `product` (trimmed Development-Mode answer) keeps the cached value.
        let m = mock(|_, _, _, _| (200, vec![], me_json("null")));
        let d = tmp("menull");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        assert!(is_err(premium_check(&sp), |e| matches!(e, SpError::PremiumUnknown)));
    }

    #[test]
    fn crash_guard_blocks_reconnects() {
        let m = mock(|_, _, _, _| (200, vec![], me_json("\"premium\"")));
        let d = tmp("guard");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        assert_eq!(sp.marker_count(), 0);

        // One connect never came back (the process died in it): no automatic prewarm.
        sp.marker_write(1);
        sp.prewarm();
        assert!(sp.net.get().is_none(), "prewarm did not even start the runtime");
        assert!(sp.status().error.unwrap().contains("auto-connect"));

        // Two: connecting is refused outright — before any request.
        sp.marker_write(2);
        let me = sp.clone();
        let r = sp.run(async move { me.session().await.map(|_| ()) });
        assert!(is_err(r, |e| matches!(e, SpError::CrashGuard)));
        assert_eq!(m.hits(), 0);
        assert_eq!(sp.marker_count(), 2, "a refusal is not a new strike");

        // A garbage marker still counts; a normal exit or a logout clears it.
        std::fs::write(sp.paths.connecting(), b"??").unwrap();
        assert_eq!(sp.marker_count(), 1);
        sp.shutdown();
        assert_eq!(sp.marker_count(), 0);
        sp.marker_write(2);
        sp.logout();
        assert_eq!(sp.marker_count(), 0);
    }

    // -------------------------------------------------------------- locks, pacing, hygiene

    #[test]
    fn search_and_ingest_share_one_lock_order() {
        let d = tmp("locks");
        let sp = new_detached(&d);
        let resp = |n: usize| -> SearchResp {
            serde_json::from_str(&format!(
                r#"{{"tracks":{{"items":[{{"id":"s{n}","uri":"spotify:track:s{n}","name":"S","duration_ms":1000,"artists":[{{"name":"A"}}]}}]}},
                    "albums":{{"items":[{{"id":"al{n}","name":"Al","images":[{{"url":"https://i.scdn.co/image/a{n}","width":300}}]}}]}},
                    "artists":{{"items":[{{"id":"ar{n}","name":"Ar"}}]}},
                    "playlists":{{"items":[null,{{"id":"p{n}","name":"P"}}]}}}}"#
            ))
            .unwrap()
        };
        let r = sp.search_result("q", resp(999_999));
        assert_eq!((r.tracks.len(), r.track_ids.len(), r.albums.len(), r.artists.len(), r.playlists.len()), (1, 1, 1, 1, 1));
        assert!(r.albums[0].cover_key.is_some());
        // Everything that nests locks, from several threads at once. A wrong order panics here
        // (debug assertion in `locks`) instead of deadlocking once in a blue moon.
        std::thread::scope(|s| {
            for th in 0..3 {
                let sp = &sp;
                s.spawn(move || {
                    for i in 0..150 {
                        let r = sp.search_result("q", resp(th * 1000 + i));
                        assert_eq!(r.tracks.len(), 1);
                    }
                });
                s.spawn(move || {
                    for i in 0..150 {
                        let t = track_json(&format!("i{th}x{i}"));
                        let id = sp.ingest([(&t, None, 0)])[0];
                        sp.learn_norm(&format!("spotify:track:i{th}x{i}"), Norm { track_gain: -1.0, track_peak: 0.5, album_gain: -1.0, album_peak: 0.5 });
                        assert!(sp.track(id).is_some());
                        sp.record_play(id);
                        let _ = sp.cover_bytes("sp:nope", 64);
                        if i % 50 == 0 {
                            sp.flush();
                        }
                    }
                });
            }
        });
        sp.flush();
        assert_eq!(new_detached(&d).known_tracks().len(), 1 + 3 * 150 * 2);
    }

    #[test]
    fn one_rate_limit_window_for_all_requests() {
        let m = mock(|_, _, _, _| (429, vec![("retry-after", "30".to_string())], String::new()));
        let d = tmp("rate");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        let quick = |sp: &Arc<Spotify>| {
            let me = sp.clone();
            sp.run(async move { me.api_request::<serde_json::Value>("/me", ApiAuth::Web, false).await })
        };
        assert!(is_err(quick(&sp), |e| matches!(e, SpError::RateLimited)));
        assert_eq!(m.hits(), 1);
        let left = sp.rate_limit_left().unwrap().as_secs();
        assert!((25..=30).contains(&left), "{left}");
        // Inside the window nothing is sent (and nothing is logged again).
        for _ in 0..5 {
            assert!(is_err(quick(&sp), |e| matches!(e, SpError::RateLimited)));
        }
        assert_eq!(m.hits(), 1);
        // A later, shorter 429 does not shorten the window.
        sp.note_rate_limit(2);
        assert!(sp.rate_limit_left().unwrap().as_secs() >= 25);
    }

    #[test]
    fn paging_ends_and_never_leaves_the_api_host() {
        let m = mock(|_, base, target, _| match target {
            "/v1/loop" => (200, vec![], format!(r#"{{"items":[{{"id":"p","name":"P"}}],"next":"{base}/v1/loop"}}"#)),
            "/v1/two" => (200, vec![], format!(r#"{{"items":[{{"id":"a","name":"A"}}],"next":"{base}/v1/two?page=2"}}"#)),
            "/v1/two?page=2" => (200, vec![], r#"{"items":[{"id":"b","name":"B"}],"next":null}"#.into()),
            "/v1/evil" => (200, vec![], r#"{"items":[{"id":"p","name":"P"}],"next":"https://evil.example/v1/steal"}"#.into()),
            _ => (404, vec![], String::new()),
        });
        let d = tmp("paging");
        token_file(&d, "token.json", auth::KEYMASTER_CLIENT_ID, 3600);
        let sp = Spotify::build(&d, m.endpoints());
        sp.activate();
        let paged = |path: &'static str| {
            let me = sp.clone();
            sp.run(async move { me.api_paged::<PlaylistObj>(path, 1000).await })
        };
        assert_eq!(paged("/two").unwrap().len(), 2);
        assert_eq!(paged("/loop").unwrap().len(), 1, "a page that points at itself ends the walk");
        let hits = m.hits();
        let e = paged("/evil").unwrap_err();
        assert!(format!("{e:#}").contains("unexpected page address"), "{e:#}");
        assert_eq!(m.hits(), hits + 1, "the token is not sent to the foreign `next` host");
    }

    #[test]
    fn results_of_cancelled_work_are_dropped() {
        let d = tmp("gen");
        let sp = new_detached(&d);
        sp.activate();
        let path = sp.paths.list("saved");
        let gen = sp.generation();
        assert!(sp.write_cache(&path, &CachedList::default(), gen));
        sp.logout();
        assert!(!path.exists());
        assert!(!sp.write_cache(&path, &CachedList::default(), gen), "a refresh that finishes after logout must not recreate the cache");
        assert!(!path.exists());
        // Background refresh bookkeeping: one at a time, and a failure cools down.
        assert!(sp.begin_refresh("k"));
        assert!(!sp.begin_refresh("k"));
        sp.end_refresh("k", false);
        assert!(!sp.begin_refresh("k"), "no immediate retry after a failure");
        sp.end_refresh("k", true);
        assert!(sp.begin_refresh("k"));
    }
}
