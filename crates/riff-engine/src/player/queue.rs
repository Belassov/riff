//! Edits execute on the same controller thread that consumes queue entries.
use super::{Ctl, Origin, QueueEdit, QueueEditResult, QueueGap, QueueKey, TrackId};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Copy)]
pub(super) struct QueueEntry {
    pub track: TrackId,
    pub key: QueueKey,
}

pub(super) fn new_queue_entries(ids: Vec<TrackId>) -> impl Iterator<Item = QueueEntry> {
    // A restarted engine in the same window must also reject the old window's row handles.
    static NEXT_KEY: AtomicU64 = AtomicU64::new(1);
    let first = NEXT_KEY.fetch_add(ids.len() as u64, Ordering::Relaxed);
    ids.into_iter().enumerate().map(move |(i, track)| QueueEntry { track, key: first + i as u64 })
}

pub(super) fn random(state: &mut u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state
}

impl Ctl {
    /// Already-buffered audio may still play after a reorder, removal or clear. Only its
    /// original occurrence is reserved, wherever that occurrence now sits in the queue.
    pub(super) fn unspliced_queue(&self) -> impl Iterator<Item = &QueueEntry> {
        self.queue.iter().filter(|e| !self.spliced.iter().any(|s| s.origin == Origin::Queue(e.key)))
    }

    fn queue_index(&self, key: QueueKey) -> Option<usize> {
        self.queue.iter().position(|e| e.key == key)
    }

    fn gap_index(&self, at: QueueGap) -> Option<usize> {
        match at {
            QueueGap::Front => Some(0),
            QueueGap::End => Some(self.queue.len()),
            QueueGap::Before(key) => self.queue_index(key),
            QueueGap::After(key) => self.queue_index(key).map(|i| i + 1),
        }
    }

    pub(super) fn remove_queue_key(&mut self, key: QueueKey) -> Option<QueueEntry> {
        let i = self.queue_index(key)?;
        self.queue_dirty = true;
        Some(self.queue.remove(i))
    }

    pub(super) fn edit_queue(&mut self, edit: QueueEdit) -> QueueEditResult {
        use QueueEditResult::{Applied, Cleared, Shuffled, Unchanged};
        let result = match edit {
            QueueEdit::Insert { at, ids } => {
                let i = self.gap_index(at).unwrap_or(self.queue.len());
                if ids.is_empty() { return Unchanged; }
                self.queue.splice(i..i, new_queue_entries(ids));
                Applied
            }
            QueueEdit::Remove { key } => {
                if self.remove_queue_key(key).is_none() { return Unchanged; }
                Applied
            }
            QueueEdit::Move { key, at } => {
                let (Some(from), Some(gap)) = (self.queue_index(key), self.gap_index(at)) else { return Unchanged };
                let to = if from < gap { gap - 1 } else { gap };
                if to == from { return Unchanged; }
                if from < to {
                    self.queue[from..=to].rotate_left(1);
                } else {
                    self.queue[to..=from].rotate_right(1);
                }
                Applied
            }
            QueueEdit::Play { key } => {
                let Some(i) = self.queue_index(key) else { return Unchanged };
                self.clear_error();
                self.timeout_streak = 0;
                self.resume_at = None;
                self.fault_at = None;
                self.resume_on_extend = None;
                self.start(self.queue[i].track, Origin::Queue(key), 0.0, true, true, 0);
                return Applied; // start publishes the new transport and queue together
            }
            QueueEdit::SetQueued { track, seen } => {
                if let Some(newest) = seen {
                    let n = self.queue.len();
                    self.queue.retain(|e| e.track != track || e.key > newest);
                    if self.queue.len() == n { return Unchanged; }
                } else {
                    if self.queue.iter().any(|e| e.track == track) { return Unchanged; }
                    self.queue.extend(new_queue_entries(vec![track]));
                }
                Applied
            }
            QueueEdit::Clear => Cleared { ids: self.queue.drain(..).map(|e| e.track).collect() },
            QueueEdit::Shuffle => {
                let Some(distinct) = self.queue.iter().position(|e| e.track != self.queue[0].track) else { return Unchanged };
                let before = self.queue.clone();
                for i in (1..self.queue.len()).rev() {
                    let j = (random(&mut self.rng) % (i as u64 + 1)) as usize;
                    self.queue.swap(i, j);
                }
                if self.queue.iter().zip(&before).all(|(a, b)| a.track == b.track) {
                    self.queue.swap(0, distinct);
                }
                Shuffled { before: before.iter().map(|e| e.key).collect(), after: self.queue.iter().map(|e| e.key).collect() }
            }
            QueueEdit::UndoShuffle { before, after } => {
                let Some(prefix) = self.queue.get_mut(..after.len()) else { return Unchanged };
                if before.len() != after.len() || !prefix.iter().map(|e| e.key).eq(after) { return Unchanged; }
                let mut entries: HashMap<_, _> = prefix.iter().map(|e| (e.key, *e)).collect();
                let Some(restored) = before.iter().map(|key| entries.remove(key)).collect::<Option<Vec<_>>>() else { return Unchanged };
                prefix.copy_from_slice(&restored);
                Applied
            }
        };
        self.queue_dirty = true;
        self.announce_next();
        self.emit_state();
        result
    }
}
