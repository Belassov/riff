//! OS integration (Windows): title-bar colours, media transport controls, taskbar (thumbnail
//! buttons + progress), toast notifications, autostart, registry helper. Safe wrappers only —
//! callers never touch raw handles; failures are returned or logged, nothing panics.
pub mod autostart;
pub mod chrome;
pub mod instance; // the running instance seen from a second process: `--quit` + wait, log rotation
pub mod registry;
pub mod smtc;
pub mod taskbar;
pub mod toast;
pub mod webview;
