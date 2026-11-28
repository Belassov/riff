//! Test-only allocation guard for the real-time path.
//!
//! The render path (`Renderer::render` → `DspChain::process`) must never allocate or free: the
//! heap lock can be held by any other thread for an unbounded time. In the unit-test binary the
//! global allocator is this counting wrapper; `forbid()` marks a scope on the current thread in
//! which every `alloc` / `realloc` / `dealloc` is recorded, and the scope's end panics if there
//! were any. The null output wraps each `render` call in it, so every player test checks the rule
//! for whatever it exercises (headphone EQ, auto-EQ, crossfeed, limiter, gapless markers …).

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

thread_local! {
    static FORBID: Cell<u32> = const { Cell::new(0) };
    static HITS: Cell<u32> = const { Cell::new(0) };
}

pub(crate) struct CountingAlloc;

#[inline]
fn note() {
    // `try_with`: the allocator also runs while a thread's locals are being torn down.
    let _ = FORBID.try_with(|f| {
        if f.get() > 0 {
            let _ = HITS.try_with(|h| h.set(h.get() + 1));
        }
    });
}

// SAFETY: forwards every call unchanged to the system allocator; `note` touches only two
// const-initialised thread-local cells (no allocation, no panic, no unwinding).
unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        note();
        unsafe { System.alloc(l) }
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        note();
        unsafe { System.alloc_zeroed(l) }
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        note();
        unsafe { System.realloc(p, l, n) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        note();
        unsafe { System.dealloc(p, l) }
    }
}

/// Scope in which the current thread must not touch the heap.
pub(crate) struct Forbid {
    before: u32,
}

/// Start a no-allocation scope on this thread; dropping it panics if the heap was used.
pub(crate) fn forbid() -> Forbid {
    FORBID.with(|f| f.set(f.get() + 1));
    Forbid { before: HITS.with(|h| h.get()) }
}

impl Forbid {
    /// Heap operations seen in this scope so far.
    pub(crate) fn hits(&self) -> u32 {
        HITS.with(|h| h.get()) - self.before
    }
}

impl Drop for Forbid {
    fn drop(&mut self) {
        let hits = self.hits();
        FORBID.with(|f| f.set(f.get().saturating_sub(1)));
        if hits > 0 && !std::thread::panicking() {
            panic!("{hits} heap allocation(s) / free(s) on the render path");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_sees_allocations_only_inside_the_scope() {
        let v: Vec<u8> = Vec::with_capacity(64); // outside: fine
        let g = forbid();
        let mut stack = [0u8; 64];
        stack[3] = v.capacity() as u8; // no heap
        assert_eq!(g.hits(), 0);
        let boxed = std::hint::black_box(Box::new(stack[3]));
        assert!(g.hits() >= 1, "an allocation inside the scope must be counted");
        drop(boxed);
        assert!(g.hits() >= 2, "… and so must a free");
        std::mem::forget(g); // (dropping would panic — that is the point)
        FORBID.with(|f| f.set(0));
    }
}
