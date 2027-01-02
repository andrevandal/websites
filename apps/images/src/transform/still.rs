//! The still pipeline, matching v1's `Bun.Image` path: orient, rotate, flip, resize, modulate.
//! Also the size math of both pipelines.

use std::io::Cursor;

use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::metadata::Orientation;
use image::{
    ColorType, DynamicImage, GrayAlphaImage, GrayImage, ImageDecoder, ImageFormat, ImageReader,
    Limits, RgbImage, RgbaImage,
};

use super::{MAX_STILL_PIXELS, TransformError, color, error, gif, jpeg};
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

/// A header that passed the pixel limit, with no pixel decoded yet.
struct Opened<'a> {
    format: Option<ImageFormat>,
    decoder: Box<dyn ImageDecoder + 'a>,
    orientation: Orientation,
}

fn open(source: &[u8]) -> Result<Opened<'_>, TransformError> {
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
    match format {
        Some(ImageFormat::Gif) => gif::check_first_frame(source, (w, h))?,
        Some(ImageFormat::WebP) => check_webp_frames(source, (w, h))?,
        _ => {}
    }
    // Like v1, only JPEG carries an orientation that is applied.
    let orientation = match format {
        Some(ImageFormat::Jpeg) => decoder.orientation().ok(),
        _ => None,
    };
    Ok(Opened {
        format,
        decoder: Box::new(decoder),
        orientation: orientation.unwrap_or(Orientation::NoTransforms),
    })
}

/// The WebP decoder allocates a lossy frame at the size its own header says, and only then
/// compares it with the canvas, which is all that was judged so far.
fn check_webp_frames(source: &[u8], (w, h): (u32, u32)) -> Result<(), TransformError> {
    let check = |frame: &[u8]| {
        let Some(&[w0, w1, h0, h1]) = frame.get(6..10) else {
            return Ok(());
        };
        let side = |low, high| u32::from(u16::from_le_bytes([low, high]) & 0x3fff);
        let (fw, fh) = (side(w0, w1), side(h0, h1));
        if fw > w || fh > h {
            return Err(error(format_args!(
                "{fw}x{fh} WebP frame exceeds its {w}x{h} canvas"
            )));
        }
        Ok(())
    };
    let mut rest = source.get(12..).unwrap_or_default();
    while let Some((name, payload, next)) = riff_chunk(rest) {
        match name {
            b"VP8 " => check(payload)?,
            // The first two chunks of a frame, past its 16 byte header. The decoder reads
            // whatever follows `ALPH` as `VP8 `, whatever its name.
            b"ANMF" => {
                if let Some((first, data, after)) = payload.get(16..).and_then(riff_chunk) {
                    if first == b"VP8 " {
                        check(data)?;
                    }
                    if let Some((second, data, _)) = riff_chunk(after)
                        && (first == b"ALPH" || second == b"VP8 ")
                    {
                        check(data)?;
                    }
                }
            }
            _ => {}
        }
        rest = next;
    }
    Ok(())
}

/// The `VP8X` header with the animation flag.
pub(super) fn is_animated_webp(source: &[u8]) -> bool {
    source.get(12..16) == Some(b"VP8X") && source.get(20).is_some_and(|flags| flags & 2 != 0)
}

/// The name of the first RIFF chunk, everything after its header, and everything after the chunk.
/// The payload is not cut at the declared length, as the decoder may read past it.
fn riff_chunk(bytes: &[u8]) -> Option<(&[u8; 4], &[u8], &[u8])> {
    let (name, tail) = bytes.split_first_chunk::<4>()?;
    let (len, payload) = tail.split_first_chunk::<4>()?;
    let len = u32::from_le_bytes(*len) as usize;
    let next = payload
        .get(len.saturating_add(len & 1)..)
        .unwrap_or_default();
    Some((name, payload, next))
}

fn swaps_sides(o: Orientation) -> bool {
    use Orientation::{Rotate90, Rotate90FlipH, Rotate270, Rotate270FlipH};
    matches!(o, Rotate90 | Rotate270 | Rotate90FlipH | Rotate270FlipH)
}

fn swapped<T>((w, h): (T, T), swap: bool) -> (T, T) {
    if swap { (h, w) } else { (w, h) }
}

/// Decoded pixels in the layout of the file, so that a large source is not held twice.
struct Decoded {
    pixels: DynamicImage,
    icc: Option<Vec<u8>>,
    orientation: Orientation,
}

impl Decoded {
    fn new(source: &[u8]) -> Result<Self, TransformError> {
        let Opened {
            mut decoder,
            orientation,
            ..
        } = open(source)?;
        let icc = decoder.icc_profile().ok().flatten();
        let pixels = DynamicImage::from_decoder(decoder).map_err(error)?;
        // Deeper than 8 bits is reduced first, keeping the channels.
        let pixels = match pixels.color() {
            ColorType::L8 | ColorType::La8 | ColorType::Rgb8 | ColorType::Rgba8 => pixels,
            ColorType::L16 => pixels.into_luma8().into(),
            ColorType::La16 => pixels.into_luma_alpha8().into(),
            ColorType::Rgb16 | ColorType::Rgb32F => pixels.into_rgb8().into(),
            _ => pixels.into_rgba8().into(),
        };
        Ok(Self {
            pixels,
            icc,
            orientation,
        })
    }

    /// The size as displayed.
    fn size(&self) -> (u32, u32) {
        swapped(
            (self.pixels.width(), self.pixels.height()),
            swaps_sides(self.orientation),
        )
    }

    /// The displayed image at `size`, in sRGB. It is resized first, so that only the output is
    /// ever held as RGBA.
    fn render(self, size: (u64, u64), filter: Option<&str>) -> Result<RgbaImage, TransformError> {
        let size = swapped(size, swaps_sides(self.orientation));
        let (w, h) = (self.pixels.width(), self.pixels.height());
        let layout = match self.pixels.color().channel_count() {
            1 => PixelType::U8,
            2 => PixelType::U8x2,
            3 => PixelType::U8x3,
            _ => PixelType::U8x4,
        };
        let pixels = match resize_raw(self.pixels.as_bytes(), (w, h), layout, size, filter)? {
            Some((w, h, data)) => {
                let resized = match layout {
                    PixelType::U8 => GrayImage::from_raw(w, h, data).map(DynamicImage::from),
                    PixelType::U8x2 => GrayAlphaImage::from_raw(w, h, data).map(DynamicImage::from),
                    PixelType::U8x3 => RgbImage::from_raw(w, h, data).map(DynamicImage::from),
                    _ => RgbaImage::from_raw(w, h, data).map(DynamicImage::from),
                };
                // The source is freed here, before the output grows to RGBA.
                drop(self.pixels);
                resized.ok_or_else(|| error("resize failed"))?
            }
            None => self.pixels,
        };
        let mut img = pixels.into_rgba8();
        if let Some(convert) = self.icc.as_deref().and_then(conversion) {
            convert(&mut img);
        }
        Ok(orient(img, self.orientation))
    }
}

/// From an embedded colour profile to sRGB, if the profile can be used.
pub(super) fn conversion(icc: &[u8]) -> Option<color::Conversion> {
    (icc.len() <= MAX_ICC_BYTES)
        .then(|| color::to_srgb_from(icc))
        .flatten()
}

/// Decodes a still image as it should be displayed: in sRGB, EXIF orientation applied.
pub(super) fn decode_oriented(source: &[u8]) -> Result<RgbaImage, TransformError> {
    let decoded = Decoded::new(source)?;
    let (w, h) = decoded.size();
    decoded.render((w.into(), h.into()), None)
}

/// Decodes at most `longest` pixels on the long side, never enlarging.
pub(super) fn decode_thumbnail(source: &[u8], longest: u32) -> Result<RgbaImage, TransformError> {
    let decoded = Decoded::new(source)?;
    let (w, h) = decoded.size();
    let long = w.max(h);
    let side = |v: u32| {
        if long > longest {
            (u64::from(v) * u64::from(longest) / u64::from(long)).max(1)
        } else {
            v.into()
        }
    };
    decoded.render((side(w), side(h)), Some("box"))
}

/// What the header says a transform will hold in memory.
pub(super) struct Header {
    pub format: Option<ImageFormat>,
    /// The size as displayed.
    pub size: (u32, u32),
    /// Bytes of the decoded source, in the layout of the file.
    pub decoded: u64,
    /// Pixels of the still output of `m`.
    pub output: u64,
    pub alpha: bool,
    /// Bytes a JPEG decoder holds besides the pixels.
    pub buffered: u64,
    /// Bytes of the RGBA canvas that an animated WebP is composed on, besides its frame.
    pub canvas: u64,
}

pub(super) fn probe(source: &[u8], m: &Modifiers) -> Option<Header> {
    let Opened {
        format,
        decoder,
        orientation,
    } = open(source).ok()?;
    let (w, h) = decoder.dimensions();
    let displayed = swapped((w, h), swaps_sides(orientation));
    let turned = swapped(displayed, turns_sideways(m));
    let (ow, oh) = target_size(displayed, turned, m);
    Some(Header {
        format,
        size: displayed,
        decoded: decoder.total_bytes(),
        output: ow.saturating_mul(oh),
        alpha: decoder.color_type().has_alpha(),
        buffered: match format {
            Some(ImageFormat::Jpeg) => jpeg::buffered_bytes(source, (w, h)),
            _ => 0,
        },
        canvas: if format == Some(ImageFormat::WebP) && is_animated_webp(source) {
            4 * u64::from(w) * u64::from(h)
        } else {
            0
        },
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

fn turns_sideways(m: &Modifiers) -> bool {
    matches!(m.rotate.unwrap_or(0).rem_euclid(360), 90 | 270)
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
    size: (u64, u64),
    filter: Option<&str>,
) -> Result<Option<RgbaImage>, TransformError> {
    let resized = resize_raw(
        img.as_raw(),
        img.dimensions(),
        PixelType::U8x4,
        size,
        filter,
    )?;
    resized
        .map(|(w, h, data)| RgbaImage::from_raw(w, h, data).ok_or_else(|| error("resize failed")))
        .transpose()
}

fn resize_raw(
    pixels: &[u8],
    (width, height): (u32, u32),
    layout: PixelType,
    (w, h): (u64, u64),
    filter: Option<&str>,
) -> Result<Option<(u32, u32, Vec<u8>)>, TransformError> {
    if (w, h) == (u64::from(width), u64::from(height)) {
        return Ok(None);
    }
    let from = u64::from(width) * u64::from(height);
    if w > 65_535
        || h > 65_535
        || w * h > MAX_STILL_PIXELS
        || (w * h > from && w * h > MAX_ENLARGED_PIXELS)
    {
        return Err(error(format_args!("output {w}x{h} is too large")));
    }
    let (w, h) = (w as u32, h as u32);
    let src = ImageRef::new(width, height, pixels, layout).map_err(error)?;
    let mut dst = Image::new(w, h, layout);
    let options = ResizeOptions::new().resize_alg(algorithm(filter));
    Resizer::new()
        .resize(&src, &mut dst, &options)
        .map_err(error)?;
    Ok(Some((w, h, dst.into_vec())))
}

/// `weighed` is the most output pixels that were budgeted.
pub(super) fn transform(
    source: &[u8],
    m: &Modifiers,
    weighed: u64,
) -> Result<RgbaImage, TransformError> {
    let decoded = Decoded::new(source)?;
    let oriented = decoded.size();
    let size = target_size(oriented, swapped(oriented, turns_sideways(m)), m);
    if size.0.saturating_mul(size.1) > weighed {
        return Err(error("output is larger than what was weighed"));
    }
    // The size is that of the turned image, and it is turned after the resize.
    let size = swapped(size, turns_sideways(m));
    let img = decoded.render(size, m.filter.as_deref())?;
    let mut img = flip(rotate(img, m.rotate.unwrap_or(0)), m.flip);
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
        let first = |m: Modifiers| {
            transform(&src, &m, u64::MAX)
                .expect("transforms")
                .get_pixel(0, 0)
                .0
        };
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
    fn resizing_before_turning_keeps_size_and_corners() {
        // Stored 32x16 with orientation 6, so displayed 16x32, then turned to 32x16.
        let m = Modifiers {
            rotate: Some(90),
            ..modifiers(Some(16), None)
        };
        let img = transform(&tagged_jpeg(6), &m, u64::MAX).expect("transforms");
        assert_eq!(img.dimensions(), (16, 8));
        let full = decode_oriented(&tagged_jpeg(6)).expect("decodes");
        let turned = corners(&rotate(full, 90));
        for (got, want) in corners(&img).into_iter().zip(turned) {
            assert!(near(got, want, 40), "{got:?} {want:?}");
        }
    }

    #[test]
    fn a_probe_weighs_the_header_and_the_output() {
        let header = |m| probe(&png_header(8000, 6000), &m).expect("probes");
        let small = header(modifiers(Some(800), None));
        assert_eq!((small.size, small.output), ((8000, 6000), 800 * 600));
        assert!(small.decoded >= 48_000_000);
        assert_eq!(header(modifiers(None, None)).output, 48_000_000);
        assert!(probe(&png_header(8001, 8000), &modifiers(None, None)).is_none());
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
        let out = transform(&png_of(&src), &m, u64::MAX).expect("transforms");
        assert_eq!(out.get_pixel(0, 0).0[1], 0);
    }

    #[test]
    fn enlargements_have_a_lower_pixel_limit() {
        let img = RgbaImage::new(8, 8);
        assert!(resize(&img, (4001, 4000), None).is_err());
        assert!(resize(&img, (400, 400), None).is_ok());
    }

    #[test]
    fn a_webp_frame_larger_than_its_canvas_is_refused_before_decoding() {
        let refused = |source: Vec<u8>| {
            let message = open(&source).err().map(|e| e.0).unwrap_or_default();
            assert!(message.contains("exceeds its 1x1 canvas"), "{message:?}");
        };
        let frame = vp8_header(16383, 16383);
        let canvas = |flags: u8| riff(b"VP8X", &[flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        let anmf = |chunks: Vec<u8>| riff(b"ANMF", &[vec![0; 16], chunks].concat());
        let animated = |chunks| [canvas(2), riff(b"ANIM", &[0; 6]), anmf(chunks)];
        refused(webp(&[canvas(0), riff(b"VP8 ", &frame)]));
        refused(webp(&animated(riff(b"VP8 ", &frame))));
        let after_alpha = [riff(b"ALPH", &[0, 0]), riff(b"JUNK", &frame)].concat();
        refused(webp(&animated(after_alpha)));
    }

    #[test]
    fn real_webp_files_pass_the_frame_check() {
        for fourth in [WHITE, CLEAR] {
            let picture = quadrants(33, 17, fourth);
            let still = super::super::webp::encode(&picture, 80).expect("encodes");
            assert!(open(&still).is_ok());
            let mut clip = super::super::webp::Animation::new((33, 17), 0).expect("new");
            clip.add(&picture, 0, 80).expect("frame");
            clip.add(&quadrants(33, 17, RED), 100, 80).expect("frame");
            let clip = clip.finish(200).expect("assembles");
            assert!(open(&clip).is_ok());
        }
    }

    #[test]
    fn a_tiff_source_is_not_decoded() {
        // 1x1 RGB, compression 7: the strip is a JPEG, whose size the tags do not bound.
        let mut strip = Vec::new();
        jpeg_encoder::Encoder::new(&mut strip, 80)
            .encode(&[0; 64 * 64 * 3], 64, 64, jpeg_encoder::ColorType::Rgb)
            .expect("encodes");
        let tags: [(u16, u32); 9] = [
            (256, 1),
            (257, 1),
            (258, 8),
            (259, 7),
            (262, 2),
            (273, 122),
            (277, 3),
            (278, 1),
            (279, strip.len() as u32),
        ];
        let mut tiff = b"II*\0\x08\0\0\0\x09\0".to_vec();
        for (tag, value) in tags {
            tiff.extend(tag.to_le_bytes());
            tiff.extend(4u16.to_le_bytes());
            tiff.extend(1u32.to_le_bytes());
            tiff.extend(value.to_le_bytes());
        }
        tiff.extend([0; 4]);
        assert_eq!(tiff.len(), 122);
        tiff.extend(strip);
        assert!(probe(&tiff, &modifiers(None, None)).is_none());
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
