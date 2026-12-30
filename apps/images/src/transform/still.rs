//! The still pipeline, matching v1's `Bun.Image` path: orient, rotate, flip, resize, modulate.
//! Also the size math of both pipelines.

use std::io::Cursor;

use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbaImage};

use super::{MAX_STILL_PIXELS, TransformError, color, error};
use crate::types::{Flip, Mode, Modifiers, Scale};

/// Larger profiles are ignored. Real ones, CMYK included, stay under this.
const MAX_ICC_BYTES: usize = 4_194_304;
/// An enlargement is memory the source did not have to pay for, so it gets a lower ceiling.
const MAX_ENLARGED_PIXELS: u64 = 16_000_000;
/// The PNG decoder's budget: its iCCP chunk inflates to whatever the file says, up to this.
/// Rows and scratch space are all it needs beyond that, even at 64 MP.
const MAX_PNG_ALLOC: u64 = 32 << 20;
/// Requested sides are clamped here so the size arithmetic cannot overflow.
const MAX_SIDE_REQUEST: u32 = 1_000_000;

/// Decodes a still image as it should be displayed: in sRGB, EXIF orientation applied.
pub(super) fn decode_oriented(source: &[u8]) -> Result<RgbaImage, TransformError> {
    let mut reader = ImageReader::new(Cursor::new(source))
        .with_guessed_format()
        .map_err(error)?;
    let format = reader.format();
    let mut limits = Limits::default();
    limits.max_alloc = Some(if format == Some(ImageFormat::Png) {
        MAX_PNG_ALLOC
    } else {
        // 64 MP of 16-bit RGBA.
        MAX_STILL_PIXELS * 8
    });
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(error)?;
    // Judged from the header, before any pixel is allocated.
    let (w, h) = decoder.dimensions();
    let pixels = u64::from(w) * u64::from(h);
    if pixels == 0 || pixels > MAX_STILL_PIXELS {
        return Err(error(format_args!("{w}x{h} exceeds the pixel limit")));
    }
    let icc = decoder.icc_profile().ok().flatten();
    // Like v1, only JPEG carries an orientation that is applied.
    let orientation = if format == Some(ImageFormat::Jpeg) {
        decoder.orientation().ok()
    } else {
        None
    };
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(error)?
        .into_rgba8();
    if let Some(icc) = icc.filter(|p| p.len() <= MAX_ICC_BYTES) {
        color::to_srgb(&mut img, &icc);
    }
    Ok(match orientation {
        Some(o) => orient(img, o),
        None => img,
    })
}

fn orient(img: RgbaImage, orientation: Orientation) -> RgbaImage {
    if orientation == Orientation::NoTransforms {
        return img;
    }
    let mut img = DynamicImage::ImageRgba8(img);
    img.apply_orientation(orientation);
    img.into_rgba8()
}

/// Clockwise, in multiples of 90 degrees.
pub(super) fn rotate(img: RgbaImage, degrees: i32) -> RgbaImage {
    match degrees.rem_euclid(360) {
        90 => orient(img, Orientation::Rotate90),
        180 => orient(img, Orientation::Rotate180),
        270 => orient(img, Orientation::Rotate270),
        _ => img,
    }
}

pub(super) fn flip(img: RgbaImage, flip: Flip) -> RgbaImage {
    match flip {
        Flip::None => img,
        Flip::X => orient(img, Orientation::FlipVertical),
        Flip::Y => orient(img, Orientation::FlipHorizontal),
        Flip::Xy => orient(img, Orientation::Rotate180),
    }
}

fn requested(side: Option<u32>) -> Option<u64> {
    side.map(|v| u64::from(v.clamp(1, MAX_SIDE_REQUEST)))
}

/// `a * b / c` rounded half up, at least 1.
fn scaled(a: u64, b: u64, c: u64) -> u64 {
    ((2 * a * b + c) / (2 * c)).max(1)
}

fn fit_box(sw: u64, sh: u64, w: u64, h: u64, stretch: bool, enlarge: bool) -> (u64, u64) {
    if stretch {
        return if !enlarge && (w > sw || h > sh) {
            (sw, sh)
        } else {
            (w, h)
        };
    }
    if !enlarge && w >= sw && h >= sh {
        (sw, sh)
    } else if w * sh <= h * sw {
        (w, scaled(sh, w, sw))
    } else {
        (scaled(sw, h, sh), h)
    }
}

/// Output size as `Bun.Image#resize` computes it in v1. `source` is the oriented source size,
/// `current` the size after rotation, which is what gets resized.
fn target_size(source: (u32, u32), current: (u32, u32), m: &Modifiers) -> (u64, u64) {
    let (sw, sh) = (u64::from(source.0), u64::from(source.1));
    let (cw, ch) = (u64::from(current.0), u64::from(current.1));
    let stretch = m.mode == Mode::Stretch;
    let enlarge = m.scale == Scale::Both;
    match (requested(m.width), requested(m.height)) {
        (Some(w), Some(h)) => fit_box(cw, ch, w, h, stretch, enlarge),
        // Width alone derives a height from the rotated image, rounding down.
        (Some(w), None) => fit_box(cw, ch, w, (ch * w / cw).max(1), stretch, enlarge),
        // v1 derives the width from the unrotated source and then stretches.
        (None, Some(h)) => fit_box(cw, ch, scaled(sw, h, sh), h, true, enlarge),
        (None, None) => (cw, ch),
    }
}

/// Output size as `sharp#resize` computes it, for the animated path.
pub(super) fn sharp_size(source: (u32, u32), m: &Modifiers) -> (u64, u64) {
    let (cw, ch) = (u64::from(source.0), u64::from(source.1));
    let enlarge = m.scale == Scale::Both;
    let (rw, rh) = (requested(m.width), requested(m.height));
    if m.mode == Mode::Stretch {
        let (w, h) = (rw.unwrap_or(cw), rh.unwrap_or(ch));
        return if enlarge {
            (w, h)
        } else {
            (w.min(cw), h.min(ch))
        };
    }
    match (rw, rh) {
        (Some(w), Some(h)) => fit_box(cw, ch, w, h, false, enlarge),
        (Some(w), None) if enlarge || w < cw => (w, scaled(ch, w, cw)),
        (None, Some(h)) if enlarge || h < ch => (scaled(cw, h, ch), h),
        _ => (cw, ch),
    }
}

fn algorithm(name: Option<&str>) -> ResizeAlg {
    ResizeAlg::Convolution(match name.unwrap_or_default() {
        "nearest" => return ResizeAlg::Nearest,
        "box" => FilterType::Box,
        "bilinear" | "linear" => FilterType::Bilinear,
        "hamming" => FilterType::Hamming,
        "cubic" | "bicubic" | "mitchell" => FilterType::CatmullRom,
        // shortcut: mks2013 and mks2021 fall here, add their kernels if a site asks for them.
        _ => FilterType::Lanczos3,
    })
}

/// `None` when the size already matches. Alpha is premultiplied while filtering.
pub(super) fn resize(
    img: &RgbaImage,
    (w, h): (u64, u64),
    filter: Option<&str>,
) -> Result<Option<RgbaImage>, TransformError> {
    if (w, h) == (u64::from(img.width()), u64::from(img.height())) {
        return Ok(None);
    }
    let from = u64::from(img.width()) * u64::from(img.height());
    if w > 65_535
        || h > 65_535
        || w * h > MAX_STILL_PIXELS
        || (w * h > from && w * h > MAX_ENLARGED_PIXELS)
    {
        return Err(error(format_args!("output {w}x{h} is too large")));
    }
    let (w, h) = (w as u32, h as u32);
    let src =
        ImageRef::new(img.width(), img.height(), img.as_raw(), PixelType::U8x4).map_err(error)?;
    let mut dst = Image::new(w, h, PixelType::U8x4);
    let options = ResizeOptions::new().resize_alg(algorithm(filter));
    Resizer::new()
        .resize(&src, &mut dst, &options)
        .map_err(error)?;
    RgbaImage::from_raw(w, h, dst.into_vec())
        .map(Some)
        .ok_or_else(|| error("resize failed"))
}

pub(super) fn transform(source: &[u8], m: &Modifiers) -> Result<RgbaImage, TransformError> {
    let mut img = decode_oriented(source)?;
    let oriented = img.dimensions();
    img = flip(rotate(img, m.rotate.unwrap_or(0)), m.flip);
    let size = target_size(oriented, img.dimensions(), m);
    if let Some(resized) = resize(&img, size, m.filter.as_deref())? {
        img = resized;
    }
    if m.brightness.is_some() || m.saturation.is_some() {
        color::modulate(
            &mut img,
            m.brightness.unwrap_or(1.0),
            m.saturation.unwrap_or(1.0),
        );
    }
    Ok(img)
}

#[cfg(test)]
mod tests {
    use super::super::testing::*;
    use super::*;

    fn modifiers(width: Option<u32>, height: Option<u32>) -> Modifiers {
        Modifiers {
            width,
            height,
            ..Modifiers::default()
        }
    }

    #[test]
    fn still_sizes_match_bun_image() {
        let size = |m: &Modifiers| target_size((400, 300), (400, 300), m);
        let mode = |w, h, mode, scale| Modifiers {
            mode,
            scale,
            ..modifiers(w, h)
        };
        assert_eq!(size(&modifiers(Some(333), None)), (332, 249));
        assert_eq!(size(&modifiers(Some(2), None)), (1, 1));
        assert_eq!(size(&modifiers(Some(101), None)), (100, 75));
        assert_eq!(size(&modifiers(None, Some(101))), (135, 101));
        assert_eq!(size(&modifiers(Some(100), Some(7))), (9, 7));
        assert_eq!(size(&modifiers(Some(1000), Some(1000))), (400, 300));
        let both = mode(Some(1000), Some(1000), Mode::Max, Scale::Both);
        assert_eq!(size(&both), (1000, 750));
        let canvas = mode(Some(1000), Some(1000), Mode::Max, Scale::Canvas);
        assert_eq!(size(&canvas), (400, 300));
        for m in [Mode::Crop, Mode::Pad] {
            assert_eq!(size(&mode(Some(100), Some(100), m, Scale::Down)), (100, 75));
        }
        let stretch = |w, h, scale| mode(w, h, Mode::Stretch, scale);
        assert_eq!(
            size(&stretch(Some(100), Some(100), Scale::Down)),
            (100, 100)
        );
        assert_eq!(
            size(&stretch(Some(500), Some(100), Scale::Down)),
            (400, 300)
        );
        assert_eq!(
            size(&stretch(Some(500), Some(100), Scale::Both)),
            (500, 100)
        );
        assert_eq!(size(&stretch(Some(333), None, Scale::Down)), (333, 249));
        // Rotated by 90: width derives from the rotated image, height-only from the unrotated one.
        let turned = |m| target_size((400, 300), (300, 400), &m);
        assert_eq!(turned(modifiers(Some(200), None)), (200, 266));
        assert_eq!(turned(modifiers(None, Some(101))), (135, 101));
    }

    #[test]
    fn animated_sizes_match_sharp() {
        let size = |m| sharp_size((400, 300), &m);
        assert_eq!(size(modifiers(Some(333), None)), (333, 250));
        assert_eq!(size(modifiers(None, Some(101))), (135, 101));
        let stretch = |w, h| Modifiers {
            mode: Mode::Stretch,
            ..modifiers(w, h)
        };
        assert_eq!(size(stretch(Some(333), None)), (333, 300));
        assert_eq!(size(stretch(Some(500), Some(100))), (400, 100));
    }

    #[test]
    fn all_exif_orientations_are_applied() {
        // Source corners are red green / blue white; these are the displayed corners.
        let [r, g, b, w] = [RED, GREEN, BLUE, WHITE];
        let want = [
            [r, g, b, w],
            [g, r, w, b],
            [w, b, g, r],
            [b, w, r, g],
            [r, b, g, w],
            [b, r, w, g],
            [w, g, b, r],
            [g, w, r, b],
        ];
        for (o, want) in (1u8..).zip(want) {
            let img = decode_oriented(&tagged_jpeg(o)).expect("decodes");
            let (width, height) = if o >= 5 { (16, 32) } else { (32, 16) };
            assert_eq!(img.dimensions(), (width, height), "orientation {o}");
            for (corner, want) in corners(&img).into_iter().zip(want) {
                assert!(
                    near(corner, want, 6),
                    "orientation {o}: {corner:?} {want:?}"
                );
            }
        }
        // A broken EXIF block is ignored.
        let mut bytes = tagged_jpeg(6);
        bytes[16] = 0xff;
        assert_eq!(
            decode_oriented(&bytes).expect("decodes").dimensions(),
            (32, 16)
        );
    }

    #[test]
    fn rotate_turns_clockwise_and_flips_mirror() {
        let src = png_of(&quadrants(8, 4, WHITE));
        let first = |m: Modifiers| transform(&src, &m).expect("transforms").get_pixel(0, 0).0;
        let turned = Modifiers {
            rotate: Some(90),
            ..Modifiers::default()
        };
        assert_eq!(first(turned), BLUE);
        let back = Modifiers {
            rotate: Some(-90),
            ..Modifiers::default()
        };
        assert_eq!(first(back), GREEN);
        for (f, want) in [(Flip::X, BLUE), (Flip::Y, GREEN), (Flip::Xy, WHITE)] {
            let m = Modifiers {
                flip: f,
                ..Modifiers::default()
            };
            assert_eq!(first(m), want);
        }
    }

    #[test]
    fn resizing_does_not_bleed_the_colour_of_transparent_pixels() {
        let src = RgbaImage::from_fn(4, 1, |x, _| {
            image::Rgba(if x < 2 {
                [255, 0, 0, 255]
            } else {
                [0, 255, 0, 0]
            })
        });
        let m = Modifiers {
            mode: Mode::Stretch,
            ..modifiers(Some(2), Some(1))
        };
        let out = transform(&png_of(&src), &m).expect("transforms");
        assert_eq!(out.get_pixel(0, 0).0[1], 0);
    }

    #[test]
    fn enlargements_have_a_lower_pixel_limit() {
        let img = RgbaImage::new(8, 8);
        assert!(resize(&img, (4001, 4000), None).is_err());
        assert!(resize(&img, (400, 400), None).is_ok());
    }

    #[test]
    fn the_pixel_limit_is_judged_from_the_header() {
        for (w, h, too_big) in [(8000u32, 6000u32, false), (8001, 8000, true)] {
            let message = decode_oriented(&png_header(w, h))
                .expect_err("no pixel data")
                .0;
            assert_eq!(message.contains("pixel limit"), too_big, "{message}");
        }
    }
}
