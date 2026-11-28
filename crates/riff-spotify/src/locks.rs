//! The crate's lock order — one place to read it, asserted in debug builds.
//!
//! **Async (tokio) locks**, outermost first — may be held across `.await`:
//!
//! 1. `session` — the librespot session slot (held while connecting)
//! 2. `refresh_lock` / `web_refresh_lock` — single-flight token refresh (never both at once)
//!
//! **Sync (parking_lot) locks** — never held across `.await` (their guards are `!Send`, so the
//! compiler enforces it for spawned tasks). A thread may only take them in this order:
//!
//! 1. [`Level::Ids`]    — URI ↔ id map + cover registry
//! 2. [`Level::Tracks`] — track store (read or write)
//! 3. [`Level::Norms`]  — normalisation gains
//! 4. [`Level::Leaf`]   — everything else (`st`, `refreshing`, `refresh_failed`, `backoff`,
//!    `api_gate`): taken alone or last, and never two of them at once
//!
//! Not tracked because nothing is ever taken under them in the opposite direction:
//! `switch_lock` (serialises `set_enabled`, outermost), `net_init` (runtime creation), `listener`
//! (cloned out before the callback runs — never emit an event while holding any lock).
//!
//! Taking a lock of a lower or equal level than one already held on the same thread is a bug
//! (two threads doing it in opposite order deadlock for good — audit finding 15: `search()` held
//! Tracks and wanted Ids while `ingest()` held Ids and wanted Tracks). Every acquisition goes
//! through [`Held::new`], which panics on such an attempt in debug builds (tests included) BEFORE
//! blocking, so a violation shows up as a test failure instead of a rare hang. Release builds
//! compile the bookkeeping out.

use std::ops::{Deref, DerefMut};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Level {
    Ids = 1,
    Tracks = 2,
    Norms = 3,
    Leaf = 4,
}

/// A lock guard that knows its [`Level`].
pub(crate) struct Held<G> {
    guard: G,
    #[cfg(debug_assertions)]
    level: Level,
}

impl<G> Held<G> {
    pub(crate) fn new(level: Level, lock: impl FnOnce() -> G) -> Self {
        enter(level);
        Held {
            guard: lock(),
            #[cfg(debug_assertions)]
            level,
        }
    }
}

impl<G> Drop for Held<G> {
    fn drop(&mut self) {
        #[cfg(debug_assertions)]
        leave(self.level);
    }
}

impl<G: Deref> Deref for Held<G> {
    type Target = G::Target;
    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl<G: DerefMut> DerefMut for Held<G> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.guard
    }
}

#[cfg(debug_assertions)]
thread_local! {
    static HELD: std::cell::RefCell<Vec<Level>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(debug_assertions)]
fn enter(level: Level) {
    HELD.with(|h| {
        let mut h = h.borrow_mut();
        if let Some(top) = h.iter().max().copied() {
            assert!(top < level, "riff-spotify lock order violation: taking {level:?} while holding {top:?} (see locks.rs)");
        }
        h.push(level);
    });
}

#[cfg(debug_assertions)]
fn leave(level: Level) {
    HELD.with(|h| {
        let mut h = h.borrow_mut();
        if let Some(i) = h.iter().rposition(|l| *l == level) {
            h.remove(i);
        }
    });
}

#[cfg(not(debug_assertions))]
#[inline(always)]
fn enter(_level: Level) {}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    #[test]
    fn documented_order_is_accepted() {
        let (a, b, c, d) = (Mutex::new(1), Mutex::new(2), Mutex::new(3), Mutex::new(4));
        let ga = Held::new(Level::Ids, || a.lock());
        let gb = Held::new(Level::Tracks, || b.lock());
        let gc = Held::new(Level::Norms, || c.lock());
        let gd = Held::new(Level::Leaf, || d.lock());
        assert_eq!(*ga + *gb + *gc + *gd, 10);
        drop((gd, gc, gb, ga));
        // Skipping levels is fine, and released levels can be taken again.
        let gb = Held::new(Level::Tracks, || b.lock());
        let gd = Held::new(Level::Leaf, || d.lock());
        drop(gd);
        let gd = Held::new(Level::Leaf, || d.lock());
        drop((gd, gb));
        let _ga = Held::new(Level::Ids, || a.lock());
    }

    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "lock order violation")]
    fn tracks_then_ids_is_rejected() {
        let (ids, tracks) = (Mutex::new(()), Mutex::new(()));
        let _t = Held::new(Level::Tracks, || tracks.lock());
        let _i = Held::new(Level::Ids, || ids.lock()); // the old `search()` order
    }

    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "lock order violation")]
    fn two_leaf_locks_are_rejected() {
        let (a, b) = (Mutex::new(()), Mutex::new(()));
        let _a = Held::new(Level::Leaf, || a.lock());
        let _b = Held::new(Level::Leaf, || b.lock());
    }
}
