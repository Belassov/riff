// RIFF: static build metadata instead of upstream's vergen/git lookup. This vendored copy lives
// inside another git repository, so vergen would report that repository's commit and rebuild the
// crate on every commit. The values mirror what a crates.io build outside a git worktree gets.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rustc-env=VERGEN_BUILD_DATE=2025-11-10");
    println!("cargo:rustc-env=VERGEN_GIT_COMMIT_DATE=VERGEN_IDEMPOTENT_OUTPUT");
    println!("cargo:rustc-env=VERGEN_GIT_SHA=VERGEN_IDEMPOTENT_OUTPUT");
    println!("cargo:rustc-env=LIBRESPOT_BUILD_ID=riffvend");
}
