//! Tauri shell: wires riff-engine + riff-library to the UI (commands.rs ↔ src/api/tauri.ts).

pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Riff");
}
