//! Image work: bytes in, bytes out. Blocking and CPU-bound, so callers run it off the runtime.

mod color;
mod encode;
mod gif;
mod jpeg;
mod lzw;
mod placeholder;
mod still;
#[cfg(test)]
mod testing;
mod webp;
mod webp_source;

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

/// Whether the source holds two frames or more, whatever its name says.
pub fn is_animated(source: &[u8]) -> bool {
    gif::is_animated(source) || webp_source::is_animated(source)
}

/// `format` is the resolved output format.
pub fn plan(source: &[u8], modifiers: &Modifiers, format: Format) -> Plan {
    let animated = match format {
        Format::Gif => true,
        Format::Webp => is_animated(source),
        Format::Jpeg | Format::Png | Format::Avif => false,
    };
    let mut plan = Plan {
        weight: 0,
        format,
        animated,
        pixels: 0,
    };
    // A GIF or an animated WebP on the animated path is read frame by frame and resized as
    // `sharp` would.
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
    // quarter more. An animated WebP is composed on a canvas besides.
    let decode = (header.decoded.saturating_mul(2))
        .max(header.decoded.saturating_mul(5) / 4 + header.buffered)
        .saturating_add(header.canvas);
    if animated {
        // Any other source for a GIF: one still frame, resized as `sharp` would.
        plan.pixels = gif::held(header.size, still::sharp_size(header.size, modifiers));
        plan.weight = decode.saturating_add(gif::weight(plan.pixels));
        return plan;
    }
    let per_pixel = encode::bytes_per_pixel(format, modifiers.quality, header.alpha);
    plan.pixels = header.output;
    // The decoded source is freed before the output is encoded, so the two peaks do not add up.
    // Until then the output takes at most 10 bytes a pixel: resized, as RGBA, turned.
    let decoding = decode.saturating_add(header.output.saturating_mul(10));
    plan.weight = decoding.max(header.output.saturating_mul(per_pixel));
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
fn apply(source: &[u8], modifiers: &Modifiers, format: Format) -> Result<Vec<u8>, TransformError> {
    execute(source, modifiers, &plan(source, modifiers, format))
}

/// The weight of `placeholder`, whose output is tiny.
pub fn placeholder_weight(source: &[u8]) -> u64 {
    let small = Modifiers {
        width: Some(100),
        ..Modifiers::default()
    };
    plan(source, &small, Format::Png).weight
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
        plan(source, modifiers, format).weight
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

    /// Floors are the peaks measured on noise.
    #[test]
    fn avif_and_webp_weigh_their_worst_case() {
        let large = |quality| Modifiers {
            width: Some(1000),
            height: Some(1000),
            mode: crate::types::Mode::Stretch,
            scale: Scale::Both,
            quality,
            ..Modifiers::default()
        };
        let opaque = testing::png_of(&testing::quadrants(8, 8, testing::WHITE));
        let alpha = testing::png_of(&testing::quadrants(8, 8, testing::CLEAR));
        let per_pixel = |source, q, format| weight(source, &large(q), format) / 1_000_000;
        assert!(per_pixel(&opaque, None, Format::Avif) >= 92);
        assert!(per_pixel(&opaque, Some(80), Format::Avif) >= 88);
        assert!(per_pixel(&opaque, Some(90), Format::Avif) >= 138);
        assert!(per_pixel(&alpha, None, Format::Avif) >= 99);
        assert!(per_pixel(&alpha, Some(90), Format::Avif) >= 151);
        assert!(per_pixel(&opaque, None, Format::Webp) >= 22);
        assert!(per_pixel(&opaque, Some(100), Format::Webp) >= 32);
        assert!(per_pixel(&alpha, None, Format::Webp) >= 46);
    }

    /// q100 took several times the memory of q90, which the weight did not see.
    #[test]
    fn avif_quality_is_capped() {
        let source = testing::png_of(&testing::quadrants(64, 48, testing::WHITE));
        let out = |q| {
            let m = Modifiers {
                quality: Some(q),
                ..Modifiers::default()
            };
            apply(&source, &m, Format::Avif).expect("encodes")
        };
        assert_eq!(out(100), out(90));
        assert_ne!(out(90), out(50));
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
        let frame = testing::vp8l(&testing::quadrants(40, 6, testing::WHITE));
        let frame = testing::anmf((0, 0, 40, 6), 10, false, false, &frame);
        let wide_webp = testing::animated_webp((40, 6), 0, &[frame.clone(), frame]);
        let sources = [
            wide_gif,
            wide_webp,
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
                        // `execute` refuses whatever is over the weighed size.
                        let out = apply(source, &m, format);
                        assert!(out.is_ok(), "{format:?} {m:?}: {:?}", out.err());
                    }
                }
            }
        }
    }

    /// zune-jpeg takes the height from a DNL marker when the frame header says 0.
    #[test]
    fn a_jpeg_that_hides_its_height_weighs_its_coefficients() {
        let mut jpeg = Vec::new();
        let mut encoder = jpeg_encoder::Encoder::new(&mut jpeg, 80);
        encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_1_1);
        encoder.set_progressive(true);
        encoder
            .encode(
                &vec![128; 512 * 512 * 3],
                512,
                512,
                jpeg_encoder::ColorType::Rgb,
            )
            .expect("encodes");
        let find = |bytes: &[u8], marker: u8| {
            let mut pairs = bytes.windows(2);
            pairs.position(|w| w == [0xff, marker]).expect("marker")
        };
        let height = find(&jpeg, 0xc2) + 5;
        jpeg[height..height + 2].fill(0);
        let scan = find(&jpeg, 0xda);
        jpeg.splice(scan..scan, [0xff, 0xdc, 0, 4, 2, 0]);
        let small = Modifiers {
            width: Some(8),
            ..Modifiers::default()
        };
        let got = weight(&jpeg, &small, Format::Webp);
        assert!(got >= 9 * 512 * 512, "{got}");
    }

    /// The decoder holds its output, the frame and an RGBA canvas at once.
    #[test]
    fn an_animated_webp_source_weighs_its_canvas() {
        let picture = testing::quadrants(512, 512, testing::CLEAR);
        let still = webp::encode(&picture, 80).expect("encodes");
        let mut animation = webp::Animation::new((512, 512), 0).expect("new");
        animation.add(&picture, 0, 80).expect("frame");
        let other = testing::quadrants(512, 512, testing::RED);
        animation.add(&other, 100, 80).expect("frame");
        let animated = animation.finish(200).expect("assembles");
        let png = |source: &[u8]| weight(source, &Modifiers::default(), Format::Png);
        assert!(png(&animated) >= png(&still) + 4 * 512 * 512);
    }

    /// A container of 1 GB: the source is freed before the output is encoded.
    #[test]
    fn large_photos_fit_a_one_gigabyte_container() {
        let cpu = crate::jobs::Cpu::new(1, 512 * MIB);
        let fits = |w, h, quality, format| {
            let m = Modifiers {
                quality,
                ..Modifiers::default()
            };
            let bytes = weight(&testing::png_header(w, h), &m, format);
            cpu.try_reserve(bytes).is_some()
        };
        assert!(fits(3840, 2160, None, Format::Avif));
        // Noise of this size peaks past 1 GiB: a phone photo gets no AVIF.
        assert!(!fits(4032, 3024, None, Format::Avif));
        assert!(fits(2880, 1800, Some(90), Format::Avif));
        assert!(!fits(3000, 2000, Some(90), Format::Avif));
        assert!(fits(6000, 5000, Some(80), Format::Webp));
        assert!(fits(6000, 4000, Some(80), Format::Webp));
        assert!(!fits(6000, 4000, Some(81), Format::Webp));
        // The decoded source and its resized copy are still counted.
        assert!(!fits(8000, 8000, None, Format::Png));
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
            let got = plan(&gif, &m, format).weight;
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
        for format in [Format::Gif, Format::Webp, Format::Png] {
            let out = apply(&gif, &Modifiers::default(), format);
            assert!(out.is_err(), "{format:?}");
        }
    }
}
