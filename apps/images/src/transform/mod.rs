//! Image work: bytes in, bytes out. Blocking and CPU-bound, so callers run it off the runtime.

mod color;
mod encode;
mod gif;
mod placeholder;
mod still;
#[cfg(test)]
mod testing;
mod webp;

use crate::types::{Format, Modifiers};

/// Largest still source and largest output. A 48 MP phone photo fits.
const MAX_STILL_PIXELS: u64 = 64_000_000;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct TransformError(pub String);

fn error(e: impl std::fmt::Display) -> TransformError {
    TransformError(e.to_string())
}

/// `format` is the resolved output format. `gif_source` says the source path ends in `.gif`:
/// only then can the output be animated.
pub fn apply(
    source: &[u8],
    modifiers: &Modifiers,
    format: Format,
    gif_source: bool,
) -> Result<Vec<u8>, TransformError> {
    match format {
        Format::Gif => gif::to_gif(source, modifiers),
        Format::Webp if gif_source && gif::is_animated(source) => gif::to_webp(source, modifiers),
        _ => encode::still(&still::transform(source, modifiers)?, modifiers, format),
    }
}

/// A PNG of the source's ThumbHash.
pub fn placeholder(source: &[u8]) -> Result<Vec<u8>, TransformError> {
    placeholder::render(source)
}
