//! Image work: bytes in, bytes out. Blocking and CPU-bound, so callers run it off the runtime.

mod color;
mod encode;
mod gif;
mod jpeg;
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

/// How one transform runs, and what it may hold, both judged from the header.
pub struct Plan {
    /// What `execute` will hold at its peak beyond the source bytes. 0 for a source that fails
    /// before it allocates.
    pub weight: u64,
    format: Format,
    /// Takes the animated path.
    animated: bool,
    /// The most pixels of an output or animation canvas that were weighed. `execute` refuses
    /// more, so a size the weight did not foresee is an error and not memory.
    pixels: u64,
}

/// `format` is the resolved output format. `gif_source` says the source path ends in `.gif`:
/// only then can a WebP output be animated.
pub fn plan(source: &[u8], modifiers: &Modifiers, format: Format, gif_source: bool) -> Plan {
    let animated = match format {
        Format::Gif => true,
        Format::Webp => gif_source && gif::is_animated(source),
        Format::Jpeg | Format::Png | Format::Avif => false,
    };
    let mut plan = Plan {
        weight: 0,
        format,
        animated,
        pixels: 0,
    };
    // A GIF on the animated path is read by the GIF decoder alone and resized as `sharp` would.
    if animated && let Some(canvas) = gif::canvas(source) {
        plan.pixels = gif::held(canvas, still::sharp_size(canvas, modifiers));
        plan.weight = gif::weight(plan.pixels);
        return plan;
    }
    let Some(header) = still::probe(source, modifiers) else {
        return plan;
    };
    // Twice the decoded size covers the decoder's working memory (PNG rows, the copy that drops
    // 16 bits), as measured. A JPEG of several scans also holds its coefficients, on top of a
    // quarter more.
    let decode = (header.decoded.saturating_mul(2))
        .max(header.decoded.saturating_mul(5) / 4 + header.buffered);
    if animated {
        // Any other source for a GIF: one still frame, resized as `sharp` would.
        plan.pixels = gif::held(header.size, still::sharp_size(header.size, modifiers));
        plan.weight = decode.saturating_add(gif::weight(plan.pixels));
        return plan;
    }
    // Per output pixel: the image and the encoder.
    let per_pixel = match format {
        Format::Avif => 20,
        Format::Jpeg | Format::Png | Format::Webp | Format::Gif => 10,
    };
    plan.pixels = header.output;
    plan.weight = decode.saturating_add(header.output.saturating_mul(per_pixel));
    // A GIF holds its canvas several times over here too.
    if header.format == Some(ImageFormat::Gif) {
        let output = (header.output, 1);
        plan.weight = plan.weight.max(gif::weight(gif::held(header.size, output)));
    }
    plan
}

pub fn execute(
    source: &[u8],
    modifiers: &Modifiers,
    plan: &Plan,
) -> Result<Vec<u8>, TransformError> {
    match plan.format {
        Format::Gif => gif::to_gif(source, modifiers, plan.pixels),
        Format::Webp if plan.animated => gif::to_webp(source, modifiers, plan.pixels),
        format => encode::still(
            &still::transform(source, modifiers, plan.pixels)?,
            modifiers,
            format,
        ),
    }
}

#[cfg(test)]
fn apply(
    source: &[u8],
    modifiers: &Modifiers,
    format: Format,
    gif_source: bool,
) -> Result<Vec<u8>, TransformError> {
    execute(
        source,
        modifiers,
        &plan(source, modifiers, format, gif_source),
    )
}

/// The weight of `placeholder`, whose output is tiny.
pub fn placeholder_weight(source: &[u8]) -> u64 {
    let small = Modifiers {
        width: Some(100),
        ..Modifiers::default()
    };
    plan(source, &small, Format::Png, false).weight
}

/// A PNG of the source's ThumbHash.
pub fn placeholder(source: &[u8]) -> Result<Vec<u8>, TransformError> {
    placeholder::render(source)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Scale;

    const MIB: u64 = 1 << 20;

    fn weight(source: &[u8], modifiers: &Modifiers, format: Format) -> u64 {
        plan(source, modifiers, format, false).weight
    }

    #[test]
    fn a_small_gif_enlarged_weighs_its_output() {
        let gif = testing::animation(
            &[testing::RED, testing::BLUE],
            &[5, 5],
            ::gif::Repeat::Infinite,
        );
        let large = Modifiers {
            width: Some(4000),
            height: Some(4000),
            scale: Scale::Both,
            ..Modifiers::default()
        };
        // Named `.gif` or not, whatever the output.
        for format in [Format::Gif, Format::Webp, Format::Avif] {
            assert!(weight(&gif, &large, format) >= 320 * MIB, "{format:?}");
        }
        assert!(weight(&gif, &Modifiers::default(), Format::Gif) < MIB);
    }

    #[test]
    fn a_progressive_jpeg_weighs_more_than_a_baseline_one() {
        let jpeg = |progressive: bool| {
            let mut out = Vec::new();
            let mut encoder = jpeg_encoder::Encoder::new(&mut out, 80);
            encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_1_1);
            encoder.set_progressive(progressive);
            encoder
                .encode(
                    &vec![128; 512 * 512 * 3],
                    512,
                    512,
                    jpeg_encoder::ColorType::Rgb,
                )
                .expect("encodes");
            out
        };
        let small = Modifiers {
            width: Some(8),
            ..Modifiers::default()
        };
        let pixels = 512 * 512;
        let baseline = weight(&jpeg(false), &small, Format::Webp);
        assert!(baseline < 7 * pixels, "{baseline}");
        // Decoded pixels, and two bytes for each of the three samples of each.
        let progressive = weight(&jpeg(true), &small, Format::Webp);
        assert!(progressive >= 9 * pixels, "{progressive}");
    }

    /// Every modifier that moves the output size, on sources that are not square.
    #[test]
    fn no_output_is_larger_than_what_was_weighed() {
        use crate::types::{Flip, Mode};

        let picture = testing::quadrants(6, 40, testing::WHITE);
        let still_gif = testing::animation(&[testing::WHITE], &[5], ::gif::Repeat::Infinite);
        let mut wide_gif = Vec::new();
        let mut encoder = ::gif::Encoder::new(&mut wide_gif, 40, 6, &[]).expect("header");
        for shade in [0, 255] {
            let mut pixels = vec![shade; 40 * 6 * 4];
            let frame = ::gif::Frame::from_rgba_speed(40, 6, &mut pixels, 10);
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        let sources = [
            wide_gif,
            still_gif,
            testing::png_of(&picture),
            // 32x16 stored, shown upright.
            testing::tagged_jpeg(6),
        ];
        let sides = [None, Some(3), Some(90)];
        let formats = [
            Format::Jpeg,
            Format::Png,
            Format::Webp,
            Format::Gif,
            Format::Avif,
        ];
        let shapes = sides
            .iter()
            .flat_map(|&width| sides.iter().map(move |&height| (width, height)));
        for (width, height) in shapes {
            for (mode, scale) in [Mode::Max, Mode::Stretch]
                .into_iter()
                .flat_map(|mode| [(mode, Scale::Down), (mode, Scale::Both)])
            {
                for (rotate, flip) in [0, 90, 180, 270]
                    .into_iter()
                    .flat_map(|rotate| [(rotate, Flip::None), (rotate, Flip::Xy)])
                {
                    let m = Modifiers {
                        width,
                        height,
                        mode,
                        scale,
                        rotate: Some(rotate),
                        flip,
                        ..Modifiers::default()
                    };
                    for (source, format) in sources
                        .iter()
                        .flat_map(|source| formats.map(|format| (source, format)))
                    {
                        for gif_source in [false, true] {
                            // `execute` refuses whatever is over the weighed size.
                            let out = apply(source, &m, format, gif_source);
                            assert!(out.is_ok(), "{format:?} {m:?}: {:?}", out.err());
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_turned_animation_weighs_what_it_renders() {
        let mut gif = Vec::new();
        let mut encoder = ::gif::Encoder::new(&mut gif, 10, 160, &[]).expect("header");
        for shade in [0, 255] {
            let mut pixels = vec![shade; 10 * 160 * 4];
            let frame = ::gif::Frame::from_rgba_speed(10, 160, &mut pixels, 10);
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        // `sharp` sizes before it turns: 1000x16000, where the still path would give 1000x62.
        let m = Modifiers {
            width: Some(1000),
            scale: Scale::Both,
            rotate: Some(90),
            ..Modifiers::default()
        };
        for format in [Format::Gif, Format::Webp] {
            let got = plan(&gif, &m, format, true).weight;
            assert!(got >= 360 * MIB, "{format:?} {got}");
        }
    }

    #[test]
    fn a_gif_frame_far_beyond_its_canvas_is_refused() {
        let mut gif = Vec::new();
        let mut encoder =
            ::gif::Encoder::new(&mut gif, 10, 10, &[0, 0, 0, 255, 0, 0]).expect("header");
        for _ in 0..2 {
            let frame = testing::indexed_frame(
                (0, 0, 2000, 2000),
                &vec![1; 2000 * 2000],
                ::gif::DisposalMethod::Keep,
            );
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        for (format, gif_source) in [
            (Format::Gif, true),
            (Format::Webp, true),
            (Format::Png, false),
        ] {
            let out = apply(&gif, &Modifiers::default(), format, gif_source);
            assert!(out.is_err(), "{format:?}");
        }
    }
}
