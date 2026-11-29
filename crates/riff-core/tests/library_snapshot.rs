use riff_core::LibrarySnapshot;
use serde_json::Value;

#[test]
fn compact_snapshot_matches_the_tauri_adapter_fixture() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../src/api/__fixtures__/librarySnapshot.json"
    ))
    .unwrap();
    let snapshot: LibrarySnapshot = serde_json::from_value(fixture["plain"].clone()).unwrap();
    // Use the same JSON writer as get_library, including its f32 formatting for ReplayGain.
    let plain: Value = serde_json::from_str(&serde_json::to_string(&snapshot).unwrap()).unwrap();
    let wire: Value =
        serde_json::from_str(&serde_json::to_string(&snapshot.compact()).unwrap()).unwrap();
    assert_eq!(plain, fixture["plain"]);
    assert_eq!(wire, fixture["wire"]);
}
