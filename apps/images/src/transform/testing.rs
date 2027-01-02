//! Fixtures shared by the transform tests.

use std::borrow::Cow;

use image::{ImageEncoder, Rgba, RgbaImage};

pub const RED: [u8; 4] = [255, 0, 0, 255];
pub const GREEN: [u8; 4] = [0, 255, 0, 255];
pub const BLUE: [u8; 4] = [0, 0, 255, 255];
pub const WHITE: [u8; 4] = [255, 255, 255, 255];
pub const BLACK: [u8; 4] = [0, 0, 0, 255];
pub const CLEAR: [u8; 4] = [0, 0, 0, 0];

/// Red, green / blue, `fourth`.
pub fn quadrants(w: u32, h: u32, fourth: [u8; 4]) -> RgbaImage {
    RgbaImage::from_fn(w, h, |x, y| {
        Rgba(match (x < w / 2, y < h / 2) {
            (true, true) => RED,
            (false, true) => GREEN,
            (true, false) => BLUE,
            (false, false) => fourth,
        })
    })
}

pub fn corners(img: &RgbaImage) -> [[u8; 4]; 4] {
    let (r, b) = (img.width() - 2, img.height() - 2);
    [(1, 1), (r, 1), (1, b), (r, b)].map(|(x, y)| img.get_pixel(x, y).0)
}

pub fn near(a: [u8; 4], b: [u8; 4], tolerance: u8) -> bool {
    a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= tolerance)
}

pub fn png_of(img: &RgbaImage) -> Vec<u8> {
    super::encode::png(img, None).expect("encodes")
}

pub fn decoded(bytes: &[u8]) -> RgbaImage {
    image::load_from_memory(bytes)
        .expect("decodes")
        .into_rgba8()
}

/// A JPEG of red/green over blue/white quadrants carrying EXIF orientation `o`.
pub fn tagged_jpeg(o: u8) -> Vec<u8> {
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, 100)
        .encode(
            &quadrants(32, 16, WHITE),
            32,
            16,
            jpeg_encoder::ColorType::Rgba,
        )
        .expect("encodes");
    let mut out = jpeg[..2].to_vec();
    out.extend_from_slice(b"\xff\xe1\x00\x22Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0");
    out.push(o);
    out.extend_from_slice(&[0; 7]);
    out.extend_from_slice(&jpeg[2..]);
    out
}

pub fn png_with_icc(img: &RgbaImage, icc: Vec<u8>) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = image::codecs::png::PngEncoder::new(&mut out);
    encoder.set_icc_profile(icc).expect("PNG takes a profile");
    encoder
        .write_image(
            img,
            img.width(),
            img.height(),
            image::ExtendedColorType::Rgba8,
        )
        .expect("encodes");
    out
}

/// A PNG that declares `w` x `h` and carries no pixels.
pub fn png_header(w: u32, h: u32) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = ::png::Encoder::new(&mut out, w, h);
    encoder.set_color(::png::ColorType::Rgb);
    let mut writer = encoder.write_header().expect("header");
    writer
        .write_chunk(::png::chunk::IDAT, &[0x78, 0x9c])
        .expect("chunk");
    drop(writer);
    out
}

/// A RIFF chunk, padded to an even length.
pub fn riff(name: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = name.to_vec();
    out.extend((payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out.resize(out.len() + payload.len() % 2, 0);
    out
}

pub fn webp(chunks: &[Vec<u8>]) -> Vec<u8> {
    riff(b"RIFF", &[b"WEBP".to_vec(), chunks.concat()].concat())
}

/// An animated WebP of `size` that plays `plays` times, 0 for ever, out of `anmf` chunks.
pub fn animated_webp((w, h): (u32, u32), plays: u16, frames: &[Vec<u8>]) -> Vec<u8> {
    // Animated, with alpha.
    let mut vp8x = vec![0x12, 0, 0, 0];
    vp8x.extend(u24(w - 1));
    vp8x.extend(u24(h - 1));
    let [lo, hi] = plays.to_le_bytes();
    let head = [riff(b"VP8X", &vp8x), riff(b"ANIM", &[0, 0, 0, 0, lo, hi])];
    webp(&[head.concat(), frames.concat()])
}

fn u24(v: u32) -> [u8; 3] {
    let [a, b, c, _] = v.to_le_bytes();
    [a, b, c]
}

/// A frame at `x`, `y`, both even, made of the chunks of a still WebP.
pub fn anmf(
    (x, y, w, h): (u32, u32, u32, u32),
    duration: u32,
    blend: bool,
    dispose: bool,
    chunks: &[u8],
) -> Vec<u8> {
    let mut payload = Vec::new();
    for v in [x / 2, y / 2, w - 1, h - 1, duration] {
        payload.extend(u24(v));
    }
    payload.push(u8::from(!blend) << 1 | u8::from(dispose));
    payload.extend_from_slice(chunks);
    riff(b"ANMF", &payload)
}

/// The chunk of a lossless still WebP of `img`.
pub fn vp8l(img: &RgbaImage) -> Vec<u8> {
    let mut out = Vec::new();
    image::codecs::webp::WebPEncoder::new_lossless(&mut out)
        .encode(
            img,
            img.width(),
            img.height(),
            image::ExtendedColorType::Rgba8,
        )
        .expect("encodes");
    out.split_off(12)
}

/// The start of a lossy key frame of `w` x `h`.
pub fn vp8_header(w: u16, h: u16) -> Vec<u8> {
    let [w0, w1] = w.to_le_bytes();
    let [h0, h1] = h.to_le_bytes();
    vec![0, 0, 0, 0x9d, 0x01, 0x2a, w0, w1, h0, h1]
}

/// One 16x16 frame per entry of `fourths` (the colour of the last quadrant) and `delays` in
/// centiseconds, each cleared before the next.
pub fn animation(fourths: &[[u8; 4]], delays: &[u16], repeat: ::gif::Repeat) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = ::gif::Encoder::new(&mut out, 16, 16, &[]).expect("header");
    encoder.set_repeat(repeat).expect("loop");
    for (&fourth, &delay) in fourths.iter().zip(delays) {
        let mut pixels = quadrants(16, 16, fourth).into_raw();
        let mut frame = ::gif::Frame::from_rgba_speed(16, 16, &mut pixels, 1);
        frame.delay = delay;
        frame.dispose = ::gif::DisposalMethod::Background;
        encoder.write_frame(&frame).expect("frame");
    }
    drop(encoder);
    out
}

/// A frame of one colour per pixel index, for building disposal cases by hand.
pub fn indexed_frame(
    (left, top, width, height): (u16, u16, u16, u16),
    pixels: &[u8],
    dispose: ::gif::DisposalMethod,
) -> ::gif::Frame<'static> {
    ::gif::Frame {
        left,
        top,
        width,
        height,
        dispose,
        delay: 5,
        transparent: Some(0),
        buffer: Cow::Owned(pixels.to_vec()),
        ..::gif::Frame::default()
    }
}
