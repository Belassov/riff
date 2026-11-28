//! `player:state` on the wire without the context's id list when the UI already has it.
//!
//! `PlayerState.context.trackIds` is nearly the whole event (20.8 of 21.2 KB with a 4.3 k-track «all»; ≈ 100 KB at
//! 20 k), and every event is evaluated as script in the WebView — a volume wheel burst sent ≈ 125 KB, one track
//! change 42 KB (docs/audit/round6-perf.md #6). The list changes rarely (a new context, auto-continue, a library
//! clean-up), so each list gets a revision: an event whose list equals the last one sent carries only
//! `contextRev` + `contextSame: true` and an empty `trackIds`; `src/api/tauri.ts` keeps the list per revision and
//! puts it back, so every UI listener still sees a whole `PlayerState` (the contract in types.ts is unchanged).
//! `get_player_state` always answers with the whole list (+ its `contextRev`): the UI seeds / repairs its copy there.

use parking_lot::Mutex;
use riff_core::{PlayerState, TrackId};
use serde::Serialize;

/// Revision and contents of the last list stamped (sent in full or confirmed as unchanged).
static LAST: Mutex<(u64, Vec<TrackId>)> = Mutex::new((0, Vec::new()));

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WireState {
    #[serde(flatten)]
    pub state: PlayerState,
    /// Revision of `context.trackIds` (absent without a context).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_rev: Option<u64>,
    /// `context.trackIds` was left out: it is the list of revision `context_rev`, sent before.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub context_same: bool,
}

/// Revision of `ids`: the last stamped list again → its revision and `true`; otherwise a new revision.
fn stamp(last: &mut (u64, Vec<TrackId>), ids: &[TrackId]) -> (u64, bool) {
    if last.0 > 0 && last.1 == ids {
        return (last.0, true);
    }
    last.0 += 1;
    last.1.clear();
    last.1.extend_from_slice(ids);
    (last.0, false)
}

fn event_with(last: &mut (u64, Vec<TrackId>), s: &PlayerState) -> WireState {
    let mut state = s.clone();
    let (rev, same) = match state.context.as_mut() {
        Some(c) => {
            let (rev, same) = stamp(last, &c.track_ids);
            if same {
                c.track_ids = Vec::new();
            }
            (Some(rev), same)
        }
        None => (None, false),
    };
    WireState { state, context_rev: rev, context_same: same }
}

/// A `player:state` event: the id list left out when it was sent before.
pub fn event(s: &PlayerState) -> WireState {
    event_with(&mut LAST.lock(), s)
}

/// `get_player_state`: always the whole list, with its revision.
pub fn full(s: PlayerState) -> WireState {
    let rev = s.context.as_ref().map(|c| stamp(&mut LAST.lock(), &c.track_ids).0);
    WireState { state: s, context_rev: rev, context_same: false }
}

#[cfg(test)]
mod tests {
    use super::*;
    use riff_core::PlayContext;

    fn st(ids: &[TrackId], index: usize) -> PlayerState {
        PlayerState { context: Some(PlayContext { source_id: "all".into(), source_name: "All".into(), track_ids: ids.to_vec(), index }), ..Default::default() }
    }

    #[test]
    fn the_list_goes_once_per_revision() {
        let mut last = (0, Vec::new());
        let a = event_with(&mut last, &st(&[1, 2, 3], 0));
        assert_eq!((a.context_rev, a.context_same, a.state.context.as_ref().unwrap().track_ids.len()), (Some(1), false, 3));
        // same list, another index / volume → no ids, same revision
        let b = event_with(&mut last, &PlayerState { volume: 0.3, ..st(&[1, 2, 3], 2) });
        assert_eq!((b.context_rev, b.context_same), (Some(1), true));
        assert!(b.state.context.as_ref().unwrap().track_ids.is_empty());
        assert_eq!(b.state.context.as_ref().unwrap().index, 2, "the rest of the context is still there");
        // a changed list → in full, new revision
        let c = event_with(&mut last, &st(&[1, 2, 3, 4], 2));
        assert_eq!((c.context_rev, c.context_same, c.state.context.as_ref().unwrap().track_ids.len()), (Some(2), false, 4));
        // no context
        let d = event_with(&mut last, &PlayerState::default());
        assert_eq!((d.context_rev, d.context_same), (None, false));
    }

    #[test]
    fn wire_json() {
        let mut last = (0, Vec::new());
        let _ = event_with(&mut last, &st(&[7, 8], 0));
        let j = serde_json::to_value(event_with(&mut last, &st(&[7, 8], 1))).unwrap();
        assert_eq!(j["contextRev"], 1);
        assert_eq!(j["contextSame"], true);
        assert_eq!(j["context"]["trackIds"], serde_json::json!([]));
        assert_eq!(j["context"]["index"], 1);
        assert!(j.get("status").is_some() && j.get("upNext").is_some(), "the state's own fields, flattened");
        let j = serde_json::to_value(event_with(&mut last, &PlayerState::default())).unwrap();
        assert!(j.get("contextRev").is_none() && j.get("contextSame").is_none());
    }
}
