//! Animated WebP sources, frame by frame. `image-webp` decodes each frame as a still picture, and
//! the caller puts them on the canvas: the crate's own animation reader clears the whole canvas
//! before a full frame that follows a disposed smaller one, which libwebp does not.

use std::io::Cursor;

use image::{DynamicImage, RgbImage, RgbaImage};
use image_webp::WebPDecoder;

use super::{TransformError, error, still};

/// An animated WebP, read up to its next frame.
pub(super) struct Reader<'a> {
    rest: &'a [u8],
    pub canvas: (u32, u32),
    /// How often it plays, 0 for ever.
    pub plays: u16,
    /// The colour profile.
    pub icc: Option<&'a [u8]>,
}

/// A frame that lies on the canvas, not yet decoded.
pub(super) struct Frame<'a> {
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
    /// Milliseconds.
    pub duration: u32,
    /// Drawn over the canvas, not in place of it.
    pub blend: bool,
    /// Cleared before the next one.
    pub dispose: bool,
    chunks: &'a [u8],
}

/// The name and payload of the first RIFF chunk, and what follows it. `None` if it is cut short.
fn chunk(bytes: &[u8]) -> Option<(&[u8; 4], &[u8], &[u8])> {
    let (name, tail) = bytes.split_first_chunk::<4>()?;
    let (len, tail) = tail.split_first_chunk::<4>()?;
    let (payload, rest) = tail.split_at_checked(u32::from_le_bytes(*len) as usize)?;
    // Chunks are padded to an even size.
    let rest = rest.get(payload.len() % 2..).unwrap_or_default();
    Some((name, payload, rest))
}

/// A little-endian number of three bytes.
fn u24(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], 0])
}

/// `None` for anything but an animated WebP.
pub(super) fn open(source: &[u8]) -> Option<Reader<'_>> {
    if !source.starts_with(b"RIFF") || !still::is_animated_webp(source) {
        return None;
    }
    let (_, header, mut rest) = chunk(source.get(12..)?)?;
    let header = header.first_chunk::<10>()?;
    let canvas = (u24(header, 4) + 1, u24(header, 7) + 1);
    let (mut plays, mut icc) = (0, None);
    // What comes before the first frame.
    while let Some((name, payload, next)) = chunk(rest) {
        match name {
            b"ANMF" => break,
            b"ANIM" => {
                if let Some(&[low, high]) = payload.get(4..6) {
                    plays = u16::from_le_bytes([low, high]);
                }
            }
            b"ICCP" => icc = Some(payload),
            _ => {}
        }
        rest = next;
    }
    Some(Reader {
        rest,
        canvas,
        plays,
        icc,
    })
}

/// Anything else takes the still path, which reports what is wrong with it.
pub(super) fn is_animated(source: &[u8]) -> bool {
    open(source).is_some_and(|mut webp| (0..2).all(|_| matches!(webp.next_frame(), Ok(Some(_)))))
}

impl<'a> Reader<'a> {
    pub(super) fn next_frame(&mut self) -> Result<Option<Frame<'a>>, TransformError> {
        while !self.rest.is_empty() {
            let (name, payload, rest) = chunk(self.rest).ok_or_else(|| error("WebP ends early"))?;
            self.rest = rest;
            if name != b"ANMF" {
                continue;
            }
            let (head, chunks) = payload
                .split_first_chunk::<16>()
                .ok_or_else(|| error("damaged WebP frame"))?;
            let frame = Frame {
                left: u24(head, 0) * 2,
                top: u24(head, 3) * 2,
                width: u24(head, 6) + 1,
                height: u24(head, 9) + 1,
                duration: u24(head, 12),
                blend: head[15] & 2 == 0,
                dispose: head[15] & 1 != 0,
                chunks,
            };
            let (width, height) = self.canvas;
            if frame.left + frame.width > width || frame.top + frame.height > height {
                return Err(error("WebP frame exceeds its canvas"));
            }
            return Ok(Some(frame));
        }
        Ok(None)
    }
}

impl Frame<'_> {
    pub(super) fn decode(&self) -> Result<RgbaImage, TransformError> {
        let damaged = || error("damaged WebP frame");
        let size = (self.width, self.height);
        let (mut name, mut data, rest) = chunk(self.chunks).ok_or_else(damaged)?;
        let mut alpha = None;
        if name == b"ALPH" {
            alpha = Some(data);
            (name, data, _) = chunk(rest).ok_or_else(damaged)?;
        }
        // The decoder allocates a lossy frame at the size its own header says.
        if name == b"VP8 " {
            let side = |at| {
                let bytes = data.get(at..)?.first_chunk()?;
                Some(u32::from(u16::from_le_bytes(*bytes) & 0x3fff))
            };
            if (side(6), side(8)) != (Some(size.0), Some(size.1)) {
                return Err(damaged());
            }
        } else if name != b"VP8L" || alpha.is_some() {
            return Err(damaged());
        }
        // A still WebP of this frame alone.
        let mut still = b"RIFF\0\0\0\0WEBP".to_vec();
        let mut push = |name: &[u8; 4], payload: &[u8]| {
            still.extend_from_slice(name);
            still.extend((payload.len() as u32).to_le_bytes());
            still.extend_from_slice(payload);
            still.resize(still.len() + payload.len() % 2, 0);
        };
        if let Some(alpha) = alpha {
            // The extended header, with the flag for alpha.
            let mut header = [0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            header[4..7].copy_from_slice(&(size.0 - 1).to_le_bytes()[..3]);
            header[7..].copy_from_slice(&(size.1 - 1).to_le_bytes()[..3]);
            push(b"VP8X", &header);
            push(b"ALPH", alpha);
        }
        push(name, data);
        let len = (still.len() - 8) as u32;
        still[4..8].copy_from_slice(&len.to_le_bytes());

        let mut decoder = WebPDecoder::new(Cursor::new(still)).map_err(error)?;
        // A lossless frame says its own size too, and would be decoded at that.
        if decoder.dimensions() != size {
            return Err(damaged());
        }
        let mut pixels = vec![0; decoder.output_buffer_size().ok_or_else(damaged)?];
        decoder.read_image(&mut pixels).map_err(error)?;
        let img = if decoder.has_alpha() {
            RgbaImage::from_raw(size.0, size.1, pixels)
        } else {
            RgbImage::from_raw(size.0, size.1, pixels)
                .map(|img| DynamicImage::from(img).into_rgba8())
        };
        img.ok_or_else(damaged)
    }
}

#[cfg(test)]
mod tests {
    use image::RgbaImage;

    use super::super::testing::{animated_webp, anmf, vp8l};
    use super::super::webp;
    use super::open;

    /// The first frame of an animation whose 4x4 frame holds `chunks` is refused unread.
    fn refused(chunks: &[u8]) {
        let source = animated_webp((4, 4), 0, &[anmf((0, 0, 4, 4), 10, false, false, chunks)]);
        let mut reader = open(&source).expect("animated");
        let frame = reader.next_frame().expect("reads").expect("a frame");
        let error = frame.decode().expect_err("refused");
        assert_eq!(error.0, "damaged WebP frame");
    }

    #[test]
    fn a_lossless_frame_larger_than_it_says_is_refused() {
        refused(&vp8l(&RgbaImage::new(8, 8)));
    }

    /// With alpha, the extended header names the size, and only the frame's own tells the truth.
    #[test]
    fn a_lossy_frame_larger_than_it_says_is_refused() {
        let img = RgbaImage::from_fn(8, 8, |x, y| image::Rgba([x as u8, y as u8, 0, 200]));
        let still = webp::encode(&img, 90).expect("encodes");
        assert_eq!(&still[30..34], b"ALPH");
        refused(&still[30..]);
    }
}
