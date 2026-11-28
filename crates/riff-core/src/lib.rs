//! riff-core: shared model types + portable data paths. No heavy deps — every crate depends on this.

pub mod i18n;
pub mod lenient;
pub mod model;
pub mod paths;

pub use model::*;
