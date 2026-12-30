//! Image work: bytes in, bytes out. Blocking and CPU-bound, so callers run it off the runtime.

mod color;
mod encode;
mod gif;
mod placeholder;
mod still;
#[cfg(test)]
mod testing;
mod webp;

use image::ImageFormat;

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

/// An estimate, from the header, of the memory a transform needs at its peak: what `apply` will
/// hold beyond the source bytes. 0 for a source that fails before it allocates.
pub fn weight(source: &[u8], modifiers: &Modifiers, format: Format) -> u64 {
    let Some(header) = still::probe(source, modifiers) else {
        return 0;
    };
    // Animations are bounded by the canvas limit, and hold it several times over.
    if header.format == Some(ImageFormat::Gif) {
        return header.pixels.min(gif::MAX_CANVAS_PIXELS) * 24;
    }
    // Twice the decoded size covers the decoder's working memory (progressive JPEG, PNG rows,
    // the copy that drops 16 bits), as measured. Per output pixel: the image and the encoder.
    let decode = header.decoded.saturating_mul(2);
    let per_pixel = match format {
        Format::Avif => 20,
        Format::Jpeg | Format::Png | Format::Webp | Format::Gif => 10,
    };
    decode.saturating_add(header.output.saturating_mul(per_pixel))
}

/// The same for `placeholder`, whose output is tiny.
pub fn placeholder_weight(source: &[u8]) -> u64 {
    let small = Modifiers {
        width: Some(100),
        ..Modifiers::default()
    };
    weight(source, &small, Format::Png)
}

/// A PNG of the source's ThumbHash.
pub fn placeholder(source: &[u8]) -> Result<Vec<u8>, TransformError> {
    placeholder::render(source)
}
