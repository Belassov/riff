//! Tolerant deserialization for persisted settings: a value that does not fit as a whole is
//! taken field by field, so one bad field (an enum value from a newer build, a hand edit, a
//! number where a string was expected) costs that field only — never the whole file.
//!
//! Works together with the struct-level `#[serde(default)]` on every persisted struct in
//! `model.rs`: missing fields are already fine there; this module handles *wrong* fields.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

/// `v` as a `T`. When the value as a whole is rejected and it is an object, every top-level key
/// is tried on its own on top of `T::default()`; keys that do not fit are left at their default
/// and returned in the second element (for logging). A non-object that does not fit gives the
/// default and reports `"."`.
pub fn from_value<T: DeserializeOwned + Serialize + Default>(v: &Value) -> (T, Vec<String>) {
    if let Ok(t) = T::deserialize(v) {
        return (t, Vec::new());
    }
    let whole = || (T::default(), vec![".".to_string()]);
    let Value::Object(input) = v else { return whole() };
    let Ok(Value::Object(mut acc)) = serde_json::to_value(T::default()) else { return whole() };
    let mut dropped = Vec::new();
    for (k, val) in input {
        let prev = acc.insert(k.clone(), val.clone());
        if T::deserialize(&Value::Object(acc.clone())).is_err() {
            match prev {
                Some(p) => acc.insert(k.clone(), p),
                None => acc.remove(k),
            };
            dropped.push(k.clone());
        }
    }
    match T::deserialize(Value::Object(acc)) {
        Ok(t) => (t, dropped),
        Err(_) => whole(),
    }
}

/// One section of a settings object (`obj[key]`): `None` when it is absent or `null`, otherwise
/// the tolerant value. Dropped fields are appended to `dropped` as `key.field`.
pub fn section<T: DeserializeOwned + Serialize + Default>(obj: &serde_json::Map<String, Value>, key: &str, dropped: &mut Vec<String>) -> Option<T> {
    let v = obj.get(key).filter(|v| !v.is_null())?;
    let (t, bad) = from_value::<T>(v);
    dropped.extend(bad.into_iter().map(|f| if f == "." { key.to_string() } else { format!("{key}.{f}") }));
    Some(t)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::*;
    use serde_json::json;

    #[test]
    fn good_values_pass_through() {
        let (a, bad) = from_value::<AudioSettings>(&json!({ "mode": "exclusive", "crossfadeMs": 250 }));
        assert!(bad.is_empty());
        assert_eq!((a.mode, a.crossfade_ms, a.gapless), (OutputMode::Exclusive, 250, true));
    }

    #[test]
    fn a_bad_field_costs_only_itself() {
        // `replayGain` from a newer build, `gapless` hand-edited to a string
        let v = json!({ "deviceId": "dac", "mode": "exclusive", "replayGain": "smart", "gapless": "yes", "rgPreamp": -3.0, "crossfadeMs": 800 });
        let (a, mut bad) = from_value::<AudioSettings>(&v);
        bad.sort();
        assert_eq!(bad, ["gapless", "replayGain"]);
        assert_eq!(a.device_id.as_deref(), Some("dac"));
        assert_eq!((a.mode, a.rg_preamp, a.crossfade_ms), (OutputMode::Exclusive, -3.0, 800));
        assert_eq!((a.replay_gain, a.gapless), (ReplayGainMode::Album, true), "defaults for the two bad fields");
    }

    #[test]
    fn nested_garbage_drops_that_field() {
        let v = json!({ "status": "paused", "trackId": 7, "position": 12.5, "volume": 0.3, "context": { "trackIds": "oops" }, "queue": [1, 2] });
        let (p, bad) = from_value::<PlayerState>(&v);
        assert_eq!(bad, ["context"]);
        assert_eq!((p.status, p.track_id, p.position, p.volume), (PlaybackStatus::Paused, Some(7), 12.5, 0.3));
        assert_eq!(p.queue, vec![1, 2]);
        assert!(p.context.is_none());
    }

    #[test]
    fn non_objects_give_the_default() {
        let (e, bad) = from_value::<EqState>(&json!([1, 2, 3]));
        assert_eq!(bad, ["."]);
        assert_eq!(e, EqState::default());
    }

    #[test]
    fn sections() {
        let file = json!({ "audio": { "mode": "exclusive", "replayGain": 5 }, "eq": null, "headphones": 3 });
        let obj = file.as_object().unwrap();
        let mut bad = Vec::new();
        let audio: Option<AudioSettings> = section(obj, "audio", &mut bad);
        assert_eq!(audio.unwrap().mode, OutputMode::Exclusive);
        assert!(section::<EqState>(obj, "eq", &mut bad).is_none(), "null = absent");
        assert!(section::<PlayerState>(obj, "player", &mut bad).is_none());
        assert_eq!(section::<HeadphoneSettings>(obj, "headphones", &mut bad), Some(HeadphoneSettings::default()));
        assert_eq!(bad, ["audio.replayGain", "headphones"]);
    }
}
