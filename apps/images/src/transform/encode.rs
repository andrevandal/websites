//! Still-image encoders.

use image::RgbaImage;
use ravif::{BitDepth, Img, RGBA8};

use super::{TransformError, error, webp};
use crate::types::{Format, Modifiers};

/// rav1e speed, 1 (slowest) to 10.
const AVIF_SPEED: u8 = 8;
/// Threads per encode, so several jobs do not oversubscribe the machine.
const AVIF_THREADS: usize = 4;
/// Above this, AVIF encoder memory grows several times over for no visible gain.
const AVIF_MAX_QUALITY: u8 = 90;

fn quality(q: Option<u8>, fallback: u8) -> u8 {
    q.unwrap_or(fallback).clamp(1, 100)
}

fn avif_quality(q: Option<u8>) -> u8 {
    quality(q, 50).min(AVIF_MAX_QUALITY)
}

/// What the output image and its encoder hold per pixel. WebP and AVIF are measured on noise,
/// their worst case, since a header does not tell noise from a photo.
pub(super) fn bytes_per_pixel(format: Format, q: Option<u8>, alpha: bool) -> u64 {
    match format {
        Format::Webp if alpha => 48,
        Format::Webp if quality(q, 80) <= 80 => 24,
        Format::Webp => 34,
        Format::Avif => {
            // Measured at 4 to 16 MP: 87 to 92 up to quality 80, 138 above, and 7 to 13 more
            // with alpha.
            let opaque = if avif_quality(q) <= 80 { 94 } else { 144 };
            if alpha { opaque + 16 } else { opaque }
        }
        Format::Jpeg | Format::Png | Format::Gif => 10,
    }
}

pub(super) fn still(
    img: &RgbaImage,
    m: &Modifiers,
    format: Format,
) -> Result<Vec<u8>, TransformError> {
    match format {
        Format::Png => png(img, m.compression),
        Format::Webp => webp::encode(img, quality(m.quality, 80)),
        Format::Avif => avif(img, avif_quality(m.quality)),
        // `apply` sends GIF to the animation path.
        Format::Jpeg | Format::Gif => jpeg(img, quality(m.quality, 80)),
    }
}

/// 4:2:0. Alpha is dropped, as libjpeg does in v1.
fn jpeg(img: &RgbaImage, q: u8) -> Result<Vec<u8>, TransformError> {
    let (Ok(w), Ok(h)) = (u16::try_from(img.width()), u16::try_from(img.height())) else {
        return Err(error("too large for JPEG"));
    };
    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, q);
    encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_2_2);
    encoder.set_optimized_huffman_tables(true);
    // The default takes the chroma of one pixel in four; libjpeg, as in v1, averages them.
    encoder.set_chroma_subsampling_method(jpeg_encoder::ChromaSubsamplingMethod::Average);
    encoder
        .encode(img.as_raw(), w, h, jpeg_encoder::ColorType::Rgba)
        .map_err(error)?;
    Ok(out)
}

/// RGB when opaque, else RGBA; `level` is zlib 0-9, 6 by default.
pub(super) fn png(img: &RgbaImage, level: Option<u8>) -> Result<Vec<u8>, TransformError> {
    let pixels = img.as_chunks::<4>().0;
    let rgb: Vec<u8>;
    let (color, data) = if pixels.iter().all(|p| p[3] == 255) {
        rgb = pixels.iter().flat_map(|p| [p[0], p[1], p[2]]).collect();
        (png::ColorType::Rgb, rgb.as_slice())
    } else {
        (png::ColorType::Rgba, img.as_raw().as_slice())
    };
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, img.width(), img.height());
    encoder.set_color(color);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_deflate_compression(match level.unwrap_or(6).min(9) {
        0 => png::DeflateCompression::NoCompression,
        n => png::DeflateCompression::Level(n),
    });
    let mut writer = encoder.write_header().map_err(error)?;
    writer.write_image_data(data).map_err(error)?;
    writer.finish().map_err(error)?;
    Ok(out)
}

// Quality passes through unmapped: at speed 8 and 8-bit, ravif's q50 is within 16% of libavif's q50 in bytes.
fn avif(img: &RgbaImage, q: u8) -> Result<Vec<u8>, TransformError> {
    let pixels: Vec<RGBA8> = img
        .as_chunks::<4>()
        .0
        .iter()
        .map(|&[r, g, b, a]| RGBA8::new(r, g, b, a))
        .collect();
    // ravif gives colour and alpha a pool of this size each, so they split the budget.
    let opaque = pixels.iter().all(|p| p.a == 255);
    let threads = if opaque {
        AVIF_THREADS
    } else {
        AVIF_THREADS / 2
    };
    let encoded = ravif::Encoder::new()
        .with_quality(f32::from(q))
        .with_alpha_quality(f32::from(q))
        .with_speed(AVIF_SPEED)
        .with_bit_depth(BitDepth::Eight)
        .with_num_threads(Some(threads))
        .encode_rgba(Img::new(
            pixels.as_slice(),
            img.width() as usize,
            img.height() as usize,
        ))
        .map_err(error)?;
    Ok(encoded.avif_file)
}

#[cfg(test)]
mod tests {
    use super::super::testing::*;
    use super::super::{apply, placeholder};
    use super::*;

    fn modifiers(width: Option<u32>) -> Modifiers {
        Modifiers {
            width,
            ..Modifiers::default()
        }
    }

    fn find(bytes: &[u8], needle: &[u8]) -> Option<usize> {
        bytes.windows(needle.len()).position(|w| w == needle)
    }

    #[test]
    fn each_format_decodes_at_the_requested_size_and_keeps_alpha() {
        let src = png_of(&quadrants(64, 48, CLEAR));
        for format in [Format::Jpeg, Format::Png, Format::Webp, Format::Gif] {
            let out = apply(&src, &modifiers(Some(32)), format, false).expect("encodes");
            let img = decoded(&out);
            assert_eq!(img.dimensions(), (32, 24), "{format:?}");
            assert!(near(img.get_pixel(4, 4).0, RED, 12), "{format:?}");
            if format != Format::Jpeg {
                assert_eq!(img.get_pixel(28, 20).0[3], 0, "{format:?}");
            }
        }
        // `image` has no AVIF decoder here: check the brand, the stored size and the alpha item.
        let avif = apply(&src, &modifiers(Some(32)), Format::Avif, false).expect("encodes");
        assert_eq!(&avif[4..12], b"ftypavif");
        let ispe = find(&avif, b"ispe").expect("has a size");
        assert_eq!(&avif[ispe + 8..ispe + 16], [0, 0, 0, 32, 0, 0, 0, 24]);
        assert!(find(&avif, b"auxiliary:alpha").is_some());
    }

    #[test]
    fn jpeg_chroma_is_the_average_of_its_pixels() {
        let stripes = RgbaImage::from_fn(32, 32, |x, _| {
            image::Rgba(if x % 2 == 0 { RED } else { BLUE })
        });
        let out = decoded(&jpeg(&stripes, 95).expect("encodes"));
        let mean =
            |channel: usize| out.pixels().map(|p| u32::from(p[channel])).sum::<u32>() / (32 * 32);
        // Red and blue are there in equal parts; the chroma of one of them would tint all.
        let (red, blue) = (mean(0), mean(2));
        assert!(red.abs_diff(blue) < 40, "red {red}, blue {blue}");
    }

    #[test]
    fn compression_sets_the_png_level_without_changing_the_pixels() {
        for fourth in [WHITE, CLEAR] {
            let src = png_of(&quadrants(64, 48, fourth));
            let level = |compression| {
                let m = Modifiers {
                    compression,
                    ..Modifiers::default()
                };
                apply(&src, &m, Format::Png, false).expect("encodes")
            };
            let (stored, packed) = (level(Some(0)), level(Some(9)));
            assert!(stored.len() > packed.len() * 4);
            // Byte 25 is the IHDR colour type: RGB when opaque, else RGBA.
            assert_eq!(stored[25], if fourth[3] == 255 { 2 } else { 6 });
            assert_eq!(decoded(&stored), decoded(&packed));
        }
    }

    #[test]
    fn bad_input_and_impossible_output_are_errors() {
        let good = png_of(&quadrants(64, 48, WHITE));
        let jpeg = tagged_jpeg(1);
        let gif = animation(&[WHITE, BLUE], &[7, 7], ::gif::Repeat::Infinite);
        let inputs: [&[u8]; 8] = [
            &good[..40],
            b"not an image",
            b"",
            b"\xff\xd8\xff\xe1\x00",
            b"GIF89a\x01\x00",
            &jpeg[..30],
            &gif[..20],
            &gif[..gif.len() / 4],
        ];
        for input in inputs {
            for format in [Format::Jpeg, Format::Gif, Format::Webp] {
                assert!(apply(input, &modifiers(None), format, true).is_err());
            }
            assert!(placeholder(input).is_err());
        }
        // Truncations anywhere must come back, whatever they return.
        for whole in [&good, &jpeg, &gif] {
            for n in 0..whole.len() {
                for format in [Format::Gif, Format::Webp] {
                    let _ = apply(&whole[..n], &modifiers(Some(8)), format, true);
                }
            }
        }
        let huge = Modifiers {
            scale: crate::types::Scale::Both,
            ..modifiers(Some(u32::MAX))
        };
        assert!(apply(&good, &huge, Format::Png, false).is_err());
        assert!(apply(&good, &huge, Format::Gif, false).is_err());
        let wide = Modifiers {
            height: Some(1),
            mode: crate::types::Mode::Stretch,
            scale: crate::types::Scale::Both,
            ..modifiers(Some(20_000))
        };
        assert!(apply(&good, &wide, Format::Webp, false).is_err());
    }
}
