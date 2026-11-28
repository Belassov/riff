//! Discord Rich Presence over Discord's local IPC pipe (`\\.\pipe\discord-ipc-N`) — a tiny
//! hand-written client: handshake, SET_ACTIVITY, clear. No dependency, no network access.
//!
//! Everything runs on one worker thread fed by a channel, so callers (engine event thread, UI
//! commands) never wait for Discord:
//!   - connects lazily (only when there is something to show), retries at most every 20 s;
//!   - identical updates are dropped, the rest is rate-limited (Discord allows 5 per 20 s);
//!   - `Paused` keeps the presence for 30 s, then clears it;
//!   - a refused handshake (wrong Application ID) is reported and not retried until the
//!     configuration changes.
//!
//! Wire format: `[opcode: u32 LE][length: u32 LE][JSON payload]`.

use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use riff_core::DiscordStatus;
use serde_json::{json, Value};

pub const OP_HANDSHAKE: u32 = 0;
pub const OP_FRAME: u32 = 1;
pub const OP_CLOSE: u32 = 2;
pub const OP_PING: u32 = 3;
pub const OP_PONG: u32 = 4;

const MAX_PAYLOAD: usize = 64 * 1024;
const CLEAR_AFTER_PAUSE: Duration = Duration::from_secs(30);
const RECONNECT_EVERY: Duration = Duration::from_secs(20);
const MIN_UPDATE_GAP: Duration = Duration::from_secs(4);
const REPLY_TIMEOUT: Duration = Duration::from_secs(2);

/// What is shown: «Слушает <app>» · `details` · `state` + elapsed / progress.
#[derive(Debug, Clone, PartialEq)]
pub struct Presence {
    /// "Artist — Title"
    pub details: String,
    /// Album (may be empty).
    pub state: String,
    /// Unix ms when the track (virtually) started = now − position.
    pub start_ms: i64,
    /// Unix ms when it ends (None = unknown duration).
    pub end_ms: Option<i64>,
}

impl Presence {
    /// Same content, start within 2 s → not worth another update (volume changes etc.).
    fn close_to(&self, other: &Presence) -> bool {
        self.details == other.details
            && self.state == other.state
            && (self.start_ms - other.start_ms).abs() < 2000
            && self.end_ms.is_some() == other.end_ms.is_some()
    }
}

pub fn encode_frame(op: u32, payload: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(8 + payload.len());
    f.extend_from_slice(&op.to_le_bytes());
    f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    f.extend_from_slice(payload);
    f
}

/// Header → (opcode, payload length); `None` for an implausible length.
pub fn decode_header(h: [u8; 8]) -> Option<(u32, usize)> {
    let op = u32::from_le_bytes([h[0], h[1], h[2], h[3]]);
    let len = u32::from_le_bytes([h[4], h[5], h[6], h[7]]) as usize;
    (len <= MAX_PAYLOAD).then_some((op, len))
}

pub fn handshake_json(app_id: &str) -> String {
    json!({ "v": 1, "client_id": app_id }).to_string()
}

/// Discord wants 2..=128 characters per text field; `None` = leave the field out.
pub fn text_field(s: &str) -> Option<String> {
    let s = s.trim();
    let n = s.chars().count();
    match n {
        0 => None,
        1 => Some(format!("{s}\u{3164}")), // pad with an invisible filler
        _ if n > 128 => Some(s.chars().take(127).chain(std::iter::once('…')).collect()),
        _ => Some(s.to_string()),
    }
}

/// SET_ACTIVITY command. `presence = None` clears. `modern` adds `status_display_type` (the
/// member list then shows «Слушает Artist — Title»); older clients may reject it → retried without.
pub fn activity_json(pid: u32, presence: Option<&Presence>, nonce: &str, modern: bool) -> String {
    let mut args = json!({ "pid": pid });
    if let Some(p) = presence {
        let mut a = json!({ "type": 2, "instance": false });
        if let Some(d) = text_field(&p.details) {
            a["details"] = Value::String(d);
        }
        if let Some(s) = text_field(&p.state) {
            a["state"] = Value::String(s);
        }
        let mut ts = json!({ "start": p.start_ms });
        if let Some(end) = p.end_ms.filter(|e| *e > p.start_ms) {
            ts["end"] = json!(end);
        }
        a["timestamps"] = ts;
        if modern {
            a["status_display_type"] = json!(2); // details
        }
        args["activity"] = a;
    }
    json!({ "cmd": "SET_ACTIVITY", "args": args, "nonce": nonce }).to_string()
}

/// A Discord Application ID is a snowflake: 15–25 decimal digits.
pub fn valid_app_id(id: &str) -> bool {
    (15..=25).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

/// User name from the READY dispatch.
pub fn ready_user(v: &Value) -> Option<String> {
    if v.get("evt").and_then(Value::as_str) != Some("READY") {
        return None;
    }
    let u = v.get("data")?.get("user")?;
    u.get("global_name").and_then(Value::as_str).or_else(|| u.get("username").and_then(Value::as_str)).map(str::to_string)
}

pub enum Msg {
    /// Feature switch / Application ID changed (always re-evaluated).
    Config { enabled: bool, app_id: String },
    Playing(Presence),
    /// Paused or stopped: the presence stays for 30 s, then it is cleared.
    Paused,
}

/// (status, user name, error text)
pub type StatusFn = Arc<dyn Fn(DiscordStatus, Option<String>, Option<String>) + Send + Sync>;

/// Handle to the worker thread. Cheap to call from anywhere; never blocks.
pub struct Discord {
    tx: Sender<Msg>,
}

impl Discord {
    pub fn spawn(on_status: StatusFn) -> Option<Self> {
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("riff-discord".into())
            .spawn(move || {
                // A panic (an unexpected frame from Discord …) must not end Rich Presence for the
                // session: start over with a fresh connection, keeping the configuration.
                let mut w = Worker::new(on_status.clone());
                for _restart in 0..5 {
                    if crate::recover::contain("discord worker", || w.run(&rx)).is_some() {
                        return; // channel closed: the app is exiting
                    }
                    let (enabled, app_id) = (w.enabled, std::mem::take(&mut w.app_id));
                    w = Worker::new(on_status.clone());
                    (w.enabled, w.app_id) = (enabled, app_id);
                    std::thread::sleep(Duration::from_secs(2));
                }
                log::error!("discord worker: gave up after repeated panics");
            })
            .map_err(|e| log::warn!("discord thread: {e}"))
            .ok()?;
        Some(Self { tx })
    }

    pub fn send(&self, m: Msg) {
        let _ = self.tx.send(m);
    }
}

struct Worker {
    on_status: StatusFn,
    enabled: bool,
    app_id: String,
    conn: Option<pipe::Conn>,
    /// What should be visible (None = nothing).
    desired: Option<Presence>,
    /// What this connection was last told (None = never told anything).
    sent: Option<Option<Presence>>,
    clear_at: Option<Instant>,
    last_update: Option<Instant>,
    next_connect: Instant,
    /// The handshake was refused (bad Application ID): wait for a config change.
    refused: bool,
    /// Discord accepts `status_display_type`.
    modern: bool,
    nonce: u64,
    status: (DiscordStatus, Option<String>, Option<String>),
}

impl Worker {
    fn new(on_status: StatusFn) -> Self {
        Self {
            on_status,
            enabled: false,
            app_id: String::new(),
            conn: None,
            desired: None,
            sent: None,
            clear_at: None,
            last_update: None,
            next_connect: Instant::now(),
            refused: false,
            modern: true,
            nonce: 0,
            status: (DiscordStatus::Off, None, None),
        }
    }

    fn set_status(&mut self, s: DiscordStatus, user: Option<String>, err: Option<String>) {
        let next = (s, user, err);
        if self.status != next {
            self.status = next.clone();
            (self.on_status)(next.0, next.1, next.2);
        }
    }

    fn run(&mut self, rx: &mpsc::Receiver<Msg>) {
        loop {
            let wait = self.next_wakeup();
            match rx.recv_timeout(wait) {
                Ok(m) => self.handle(m),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            // take everything that queued up meanwhile: only the latest state matters
            while let Ok(m) = rx.try_recv() {
                self.handle(m);
            }
            self.tick();
        }
        self.disconnect(true);
    }

    fn handle(&mut self, m: Msg) {
        match m {
            Msg::Config { enabled, app_id } => {
                let app_id = app_id.trim().to_string();
                if enabled != self.enabled || app_id != self.app_id {
                    self.disconnect(true);
                    self.enabled = enabled;
                    self.app_id = app_id;
                    self.refused = false;
                    self.modern = true;
                    self.next_connect = Instant::now();
                }
                if !self.enabled {
                    self.set_status(DiscordStatus::Off, None, None);
                } else if self.app_id.is_empty() {
                    self.set_status(DiscordStatus::NoAppId, None, None);
                } else if !valid_app_id(&self.app_id) {
                    self.set_status(DiscordStatus::Error, None, Some(riff_core::i18n::tr("discord.badAppId", "The Application ID is a number of 17–20 digits")));
                } else if self.conn.is_none() && !self.refused {
                    self.set_status(DiscordStatus::Waiting, None, None);
                }
            }
            Msg::Playing(p) => {
                self.clear_at = None;
                self.desired = Some(p);
            }
            Msg::Paused => {
                if self.desired.is_some() && self.clear_at.is_none() {
                    self.clear_at = Some(Instant::now() + CLEAR_AFTER_PAUSE);
                }
            }
        }
    }

    fn usable(&self) -> bool {
        self.enabled && valid_app_id(&self.app_id) && !self.refused
    }

    /// Does the connection (if any) show something different from `desired`?
    fn out_of_date(&self) -> bool {
        match (&self.sent, &self.desired) {
            (None, None) => false,
            (None, Some(_)) => true,
            (Some(None), None) => false,
            (Some(Some(a)), Some(b)) => !a.close_to(b),
            _ => true,
        }
    }

    fn next_wakeup(&self) -> Duration {
        let now = Instant::now();
        let mut at: Option<Instant> = self.clear_at;
        let mut consider = |t: Instant| at = Some(at.map_or(t, |a| a.min(t)));
        if self.usable() && self.out_of_date() {
            if self.conn.is_some() {
                consider(self.last_update.map_or(now, |t| t + MIN_UPDATE_GAP));
            } else if self.desired.is_some() {
                consider(self.next_connect);
            }
        }
        if self.conn.is_some() {
            consider(now + Duration::from_secs(15)); // answer pings, notice a closed pipe
        }
        at.map_or(Duration::from_secs(3600), |t| t.saturating_duration_since(now))
    }

    fn tick(&mut self) {
        let now = Instant::now();
        if self.clear_at.is_some_and(|t| t <= now) {
            self.clear_at = None;
            self.desired = None;
        }
        if !self.usable() {
            return;
        }
        // keep the pipe healthy
        if let Some(c) = self.conn.as_mut() {
            if let Err(e) = c.pump() {
                log::info!("discord: connection lost ({e})");
                self.disconnect(false);
                self.set_status(DiscordStatus::Waiting, None, None);
            }
        }
        if !self.out_of_date() {
            return;
        }
        if self.conn.is_none() {
            if self.desired.is_none() || now < self.next_connect {
                return; // nothing to show → no need to connect
            }
            self.next_connect = now + RECONNECT_EVERY;
            match pipe::Conn::connect(&self.app_id) {
                Ok((c, user)) => {
                    log::info!("discord: connected");
                    self.conn = Some(c);
                    self.sent = None;
                    self.last_update = None;
                    self.set_status(DiscordStatus::Connected, user, None);
                }
                Err(pipe::ConnectError::NotRunning) => {
                    self.set_status(DiscordStatus::Waiting, None, None);
                    return;
                }
                Err(pipe::ConnectError::Refused(msg)) => {
                    log::warn!("discord: handshake refused: {msg}");
                    self.refused = true;
                    self.set_status(DiscordStatus::Error, None, Some(msg));
                    return;
                }
            }
        }
        if self.last_update.is_some_and(|t| now < t + MIN_UPDATE_GAP) {
            return; // rate limit; next_wakeup() brings us back
        }
        self.push_activity();
    }

    fn push_activity(&mut self) {
        let desired = self.desired.clone();
        let attempt = |me: &mut Self| -> Result<bool, String> {
            me.nonce += 1;
            let nonce = format!("riff-{}", me.nonce);
            let payload = activity_json(std::process::id(), desired.as_ref(), &nonce, me.modern);
            let Some(c) = me.conn.as_mut() else { return Err("no connection".into()) };
            c.request(&payload, &nonce)
        };
        let mut r = attempt(self);
        if matches!(r, Ok(false)) && self.modern && desired.is_some() {
            self.modern = false; // older client: drop the newer field and try once more
            r = attempt(self);
        }
        self.last_update = Some(Instant::now());
        match r {
            Ok(true) => self.sent = Some(desired),
            Ok(false) => {
                log::warn!("discord: SET_ACTIVITY rejected");
                self.sent = Some(desired); // do not hammer Discord with the same rejected payload
            }
            Err(e) => {
                log::info!("discord: connection lost ({e})");
                self.disconnect(false);
                self.set_status(DiscordStatus::Waiting, None, None);
            }
        }
    }

    /// Drop the connection; `clear` first removes the presence (best effort).
    fn disconnect(&mut self, clear: bool) {
        if let Some(mut c) = self.conn.take() {
            if clear && matches!(self.sent, Some(Some(_))) {
                self.nonce += 1;
                let nonce = format!("riff-{}", self.nonce);
                let _ = c.request(&activity_json(std::process::id(), None, &nonce, false), &nonce);
            }
        }
        self.sent = None;
    }
}

#[cfg(windows)]
mod pipe {
    use super::*;
    use std::fs::File;
    use std::io::{Read, Write};
    use std::os::windows::io::AsRawHandle;

    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Pipes::PeekNamedPipe;

    pub enum ConnectError {
        /// No Discord client is listening.
        NotRunning,
        /// Discord answered the handshake with a close frame (e.g. "Invalid Client ID").
        Refused(String),
    }

    pub struct Conn {
        pipe: File,
        /// The first reply on this connection is logged in full (diagnosis: «no status in Discord»).
        logged_reply: bool,
    }

    impl Conn {
        pub fn connect(app_id: &str) -> Result<(Conn, Option<String>), ConnectError> {
            for i in 0..10 {
                let path = format!(r"\\.\pipe\discord-ipc-{i}");
                let Ok(pipe) = std::fs::OpenOptions::new().read(true).write(true).open(&path) else { continue };
                let mut c = Conn { pipe, logged_reply: false };
                if c.pipe.write_all(&encode_frame(OP_HANDSHAKE, handshake_json(app_id).as_bytes())).is_err() {
                    continue;
                }
                match c.read_frame(REPLY_TIMEOUT) {
                    Ok(Some((OP_FRAME, v))) => return Ok((c, ready_user(&v))),
                    Ok(Some((OP_CLOSE, v))) => {
                        let msg = v.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| riff_core::i18n::tr("discord.refused", "connection refused"));
                        return Err(ConnectError::Refused(msg));
                    }
                    _ => continue, // silent / garbage → try the next pipe
                }
            }
            Err(ConnectError::NotRunning)
        }

        fn available(&self) -> std::io::Result<usize> {
            let mut n = 0u32;
            // SAFETY: the handle is owned by `self.pipe` and stays open during the call.
            unsafe { PeekNamedPipe(HANDLE(self.pipe.as_raw_handle()), None, 0, None, Some(&mut n), None) }.map_err(|e| std::io::Error::other(e.message()))?;
            Ok(n as usize)
        }

        /// Wait (bounded) until `n` bytes can be read without blocking.
        fn wait_for(&self, n: usize, deadline: Instant) -> std::io::Result<bool> {
            loop {
                if self.available()? >= n {
                    return Ok(true);
                }
                if Instant::now() >= deadline {
                    return Ok(false);
                }
                std::thread::sleep(Duration::from_millis(15));
            }
        }

        /// One frame, or `None` when nothing (complete) arrived in time.
        fn read_frame(&mut self, timeout: Duration) -> std::io::Result<Option<(u32, Value)>> {
            let deadline = Instant::now() + timeout;
            if !self.wait_for(8, deadline)? {
                return Ok(None);
            }
            let mut h = [0u8; 8];
            self.pipe.read_exact(&mut h)?;
            let Some((op, len)) = decode_header(h) else { return Err(std::io::Error::other("oversized frame")) };
            // the payload follows immediately; give it a moment even if the deadline passed
            if !self.wait_for(len, deadline.max(Instant::now() + Duration::from_millis(500)))? {
                return Err(std::io::Error::other("truncated frame"));
            }
            let mut body = vec![0u8; len];
            self.pipe.read_exact(&mut body)?;
            Ok(Some((op, serde_json::from_slice(&body).unwrap_or(Value::Null))))
        }

        fn handle_control(&mut self, op: u32, v: &Value) -> std::io::Result<()> {
            match op {
                OP_PING => self.pipe.write_all(&encode_frame(OP_PONG, v.to_string().as_bytes())),
                OP_CLOSE => Err(std::io::Error::other("closed by Discord")),
                _ => Ok(()),
            }
        }

        /// Drain whatever Discord sent (pings, events); error = the pipe is dead.
        pub fn pump(&mut self) -> std::io::Result<()> {
            while self.available()? >= 8 {
                match self.read_frame(Duration::from_millis(200))? {
                    Some((op, v)) => self.handle_control(op, &v)?,
                    None => break,
                }
            }
            Ok(())
        }

        /// Send a command and wait for its reply. `Ok(false)` = Discord answered with an error.
        pub fn request(&mut self, payload: &str, nonce: &str) -> Result<bool, String> {
            self.pipe.write_all(&encode_frame(OP_FRAME, payload.as_bytes())).map_err(|e| e.to_string())?;
            let deadline = Instant::now() + REPLY_TIMEOUT;
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                match self.read_frame(left).map_err(|e| e.to_string())? {
                    None => {
                        if !std::mem::replace(&mut self.logged_reply, true) {
                            log::info!("discord: no reply to SET_ACTIVITY within {REPLY_TIMEOUT:?}, assuming it went through");
                        }
                        return Ok(true); // no reply in time: assume it went through
                    }
                    Some((OP_FRAME, v)) if v.get("nonce").and_then(Value::as_str) == Some(nonce) => {
                        let error = v.get("evt").and_then(Value::as_str) == Some("ERROR");
                        if error {
                            log::warn!("discord: SET_ACTIVITY error reply: {}", v.get("data").map_or_else(String::new, Value::to_string));
                        } else if !std::mem::replace(&mut self.logged_reply, true) {
                            // what Discord made of it: the activity as stored (name = the app's name, type, …)
                            log::info!("discord: SET_ACTIVITY accepted: {}", v.get("data").map_or_else(String::new, Value::to_string));
                        }
                        return Ok(!error);
                    }
                    Some((op, v)) => self.handle_control(op, &v).map_err(|e| e.to_string())?,
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod pipe {
    pub enum ConnectError {
        NotRunning,
        #[allow(dead_code)]
        Refused(String),
    }
    pub struct Conn;
    impl Conn {
        pub fn connect(_app_id: &str) -> Result<(Conn, Option<String>), ConnectError> {
            Err(ConnectError::NotRunning)
        }
        pub fn pump(&mut self) -> std::io::Result<()> {
            Ok(())
        }
        pub fn request(&mut self, _payload: &str, _nonce: &str) -> Result<bool, String> {
            Err("not supported".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(details: &str, state: &str, start: i64, end: Option<i64>) -> Presence {
        Presence { details: details.into(), state: state.into(), start_ms: start, end_ms: end }
    }

    #[test]
    fn frames_roundtrip() {
        let f = encode_frame(OP_FRAME, br#"{"a":1}"#);
        assert_eq!(&f[..8], &[1, 0, 0, 0, 7, 0, 0, 0]);
        assert_eq!(&f[8..], br#"{"a":1}"#);
        assert_eq!(decode_header(f[..8].try_into().unwrap()), Some((OP_FRAME, 7)));
        assert_eq!(decode_header([2, 0, 0, 0, 0xff, 0xff, 0xff, 0x7f]), None, "absurd length");
        let h: Value = serde_json::from_str(&handshake_json("1234567890123456789")).unwrap();
        assert_eq!(h, json!({ "v": 1, "client_id": "1234567890123456789" }));
    }

    #[test]
    fn activity_payload() {
        let v: Value = serde_json::from_str(&activity_json(42, Some(&p("Deftones — Mascara", "Around the Fur", 1000, Some(226_000))), "n1", true)).unwrap();
        assert_eq!(v["cmd"], "SET_ACTIVITY");
        assert_eq!(v["nonce"], "n1");
        assert_eq!(v["args"]["pid"], 42);
        let a = &v["args"]["activity"];
        assert_eq!(a["type"], 2, "listening");
        assert_eq!(a["details"], "Deftones — Mascara");
        assert_eq!(a["state"], "Around the Fur");
        assert_eq!(a["timestamps"]["start"], 1000);
        assert_eq!(a["timestamps"]["end"], 226_000);
        assert_eq!(a["status_display_type"], 2);
        // legacy client: no newer field; unknown duration: no end; empty album: no state
        let v: Value = serde_json::from_str(&activity_json(42, Some(&p("A — B", "", 5, None)), "n2", false)).unwrap();
        let a = &v["args"]["activity"];
        assert!(a.get("status_display_type").is_none() && a.get("state").is_none() && a["timestamps"].get("end").is_none());
        // clear = no activity at all
        let v: Value = serde_json::from_str(&activity_json(42, None, "n3", true)).unwrap();
        assert!(v["args"].get("activity").is_none());
    }

    #[test]
    fn text_fields_fit_discord_limits() {
        assert_eq!(text_field("  "), None);
        assert_eq!(text_field("X").unwrap().chars().count(), 2);
        assert_eq!(text_field(" ok "), Some("ok".into()));
        let long = "я".repeat(300);
        let t = text_field(&long).unwrap();
        assert_eq!(t.chars().count(), 128);
        assert!(t.ends_with('…'));
    }

    #[test]
    fn app_id_and_ready() {
        assert!(valid_app_id("1234567890123456789"));
        assert!(!valid_app_id(""));
        assert!(!valid_app_id("12345"));
        assert!(!valid_app_id("12345678901234567x9"));
        let ready = json!({ "cmd": "DISPATCH", "evt": "READY", "data": { "user": { "username": "miko", "global_name": "Мико" } } });
        assert_eq!(ready_user(&ready).as_deref(), Some("Мико"));
        assert_eq!(ready_user(&json!({ "evt": "READY", "data": { "user": { "username": "miko", "global_name": null } } })).as_deref(), Some("miko"));
        assert_eq!(ready_user(&json!({ "evt": "ERROR" })), None);
    }

    #[test]
    fn small_changes_are_not_resent() {
        let a = p("A — B", "C", 10_000, Some(200_000));
        assert!(a.close_to(&p("A — B", "C", 10_900, Some(200_900))), "volume change: same track, same start");
        assert!(!a.close_to(&p("A — B", "C", 40_000, Some(230_000))), "seek");
        assert!(!a.close_to(&p("A — D", "C", 10_000, Some(200_000))), "next track");
    }

    /// The worker's bookkeeping without a pipe: pause → clear after the delay, config gating.
    #[test]
    fn worker_state_machine() {
        let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let s2 = seen.clone();
        let mut w = Worker::new(Arc::new(move |s, _, e| s2.lock().push((s, e.is_some()))));
        assert!(!w.usable());
        w.handle(Msg::Config { enabled: true, app_id: " ".into() });
        w.handle(Msg::Config { enabled: true, app_id: "abc".into() });
        w.handle(Msg::Config { enabled: true, app_id: "1234567890123456789".into() });
        assert!(w.usable());
        assert_eq!(*seen.lock(), vec![(DiscordStatus::NoAppId, false), (DiscordStatus::Error, true), (DiscordStatus::Waiting, false)]);
        assert!(!w.out_of_date(), "nothing to show yet");
        w.handle(Msg::Playing(p("A — B", "C", 0, None)));
        assert!(w.out_of_date());
        w.handle(Msg::Paused);
        let at = w.clear_at.expect("clear scheduled");
        assert!(at > Instant::now() + Duration::from_secs(25));
        w.handle(Msg::Paused);
        assert_eq!(w.clear_at, Some(at), "a second pause event does not postpone the clear");
        w.handle(Msg::Playing(p("A — B", "C", 0, None)));
        assert!(w.clear_at.is_none(), "resumed → stays");
        // pretend it was sent, then the pause timer fires
        w.sent = Some(w.desired.clone());
        assert!(!w.out_of_date());
        w.handle(Msg::Paused);
        w.clear_at = Some(Instant::now() - Duration::from_millis(1));
        w.enabled = false; // keep tick() away from the real pipe
        w.tick();
        assert!(w.desired.is_none() && w.out_of_date(), "must clear the shown presence");
        w.handle(Msg::Config { enabled: false, app_id: String::new() });
        assert_eq!(seen.lock().last(), Some(&(DiscordStatus::Off, false)));
    }
}
