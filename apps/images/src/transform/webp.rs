//! Lossy WebP, still and animated, through libwebp. The only `unsafe` code of the service.
#![allow(unsafe_code)]

use std::collections::HashSet;
use std::ptr;

use image::RgbaImage;
use libwebp_sys as ffi;

use super::{TransformError, error};

fn check_size(w: u32, h: u32) -> Result<(), TransformError> {
    if w == 0 || h == 0 || w > ffi::WEBP_MAX_DIMENSION || h > ffi::WEBP_MAX_DIMENSION {
        return Err(error(format_args!("{w}x{h} is too large for WebP")));
    }
    Ok(())
}

pub(super) fn encode(img: &RgbaImage, quality: u8) -> Result<Vec<u8>, TransformError> {
    let (w, h) = img.dimensions();
    check_size(w, h)?;
    let mut out = ptr::null_mut();
    // SAFETY: `img` holds `w * h * 4` bytes and both sides fit WebP's 16383, so the stride and
    // every row libwebp reads are in bounds; `out` is written by libwebp.
    let len = unsafe {
        ffi::WebPEncodeRGBA(
            img.as_raw().as_ptr(),
            w as i32,
            h as i32,
            w as i32 * 4,
            f32::from(quality),
            &mut out,
        )
    };
    take(out, len)
}

/// An animation compresses a frame of fewer colours than this only without loss.
const MIN_COLORS_LOSSY: usize = 31;

/// The size of one frame alone, compressed as an animation would.
pub(super) fn frame_size(img: &RgbaImage, quality: u8) -> Result<usize, TransformError> {
    let mut colors = HashSet::new();
    let few = img.pixels().all(|p| {
        colors.insert(p.0);
        colors.len() < MIN_COLORS_LOSSY
    });
    if !few {
        return Ok(encode(img, quality)?.len());
    }
    let (w, h) = img.dimensions();
    check_size(w, h)?;
    let mut out = ptr::null_mut();
    // SAFETY: as in `encode`.
    let len = unsafe {
        ffi::WebPEncodeLosslessRGBA(
            img.as_raw().as_ptr(),
            w as i32,
            h as i32,
            w as i32 * 4,
            &mut out,
        )
    };
    Ok(take(out, len)?.len())
}

/// Copies out and frees what a simple libwebp encoder returned.
fn take(out: *mut u8, len: usize) -> Result<Vec<u8>, TransformError> {
    if len == 0 || out.is_null() {
        return Err(error("webp encode failed"));
    }
    // SAFETY: on success `out` points at `len` bytes that stay valid until `WebPFree`.
    let bytes = unsafe { std::slice::from_raw_parts(out, len) }.to_vec();
    // SAFETY: `out` was allocated by libwebp and is not used afterwards.
    unsafe { ffi::WebPFree(out.cast()) };
    Ok(bytes)
}

/// libwebp's `QualityToMaxDiff`: how far a colour channel may be from the frame before and still
/// count as unchanged in a lossy animation.
pub(super) fn unchanged_limit(quality: u8) -> u8 {
    let root = (f64::from(quality) / 100.0).sqrt();
    (31.0 * (1.0 - root) + root).round() as u8
}

/// A `WebPAnimEncoder` that compresses each frame as it is added.
pub(super) struct Animation {
    encoder: ptr::NonNull<ffi::WebPAnimEncoder>,
    size: (u32, u32),
}

impl Animation {
    /// `plays` is how often it runs, 0 for forever.
    pub(super) fn new(size: (u32, u32), plays: u16) -> Result<Self, TransformError> {
        check_size(size.0, size.1)?;
        // SAFETY: a plain C struct, for which all zeroes is a valid value.
        let mut options: ffi::WebPAnimEncoderOptions = unsafe { std::mem::zeroed() };
        // SAFETY: `options` is a live struct of the ABI version passed along.
        let ok = unsafe {
            ffi::WebPAnimEncoderOptionsInitInternal(&mut options, ffi::WEBP_MUX_ABI_VERSION as i32)
        };
        options.anim_params.loop_count = i32::from(plays);
        // Flat graphics are often smaller and sharper without loss; libwebp picks per frame.
        options.allow_mixed = 1;
        // SAFETY: the sides were checked and `options` was initialised above.
        let encoder = unsafe {
            ffi::WebPAnimEncoderNewInternal(
                size.0 as i32,
                size.1 as i32,
                &options,
                ffi::WEBP_MUX_ABI_VERSION as i32,
            )
        };
        match ptr::NonNull::new(encoder) {
            Some(encoder) if ok != 0 => Ok(Self { encoder, size }),
            _ => Err(error("cannot create a webp animation")),
        }
    }

    /// Shows `img` from `timestamp_ms` on.
    pub(super) fn add(
        &mut self,
        img: &RgbaImage,
        timestamp_ms: i32,
        quality: u8,
    ) -> Result<(), TransformError> {
        if img.dimensions() != self.size {
            return Err(error("webp frame size changed"));
        }
        let failed = || error("webp frame encode failed");
        let mut config = ffi::WebPConfig::new().map_err(|()| failed())?;
        config.quality = f32::from(quality);
        let mut picture = ffi::WebPPicture::new().map_err(|()| failed())?;
        picture.use_argb = 1;
        picture.width = self.size.0 as i32;
        picture.height = self.size.1 as i32;
        // SAFETY: `img` has exactly the picture's size, checked above, at 4 bytes per pixel.
        let imported = unsafe {
            ffi::WebPPictureImportRGBA(&mut picture, img.as_raw().as_ptr(), picture.width * 4)
        };
        // SAFETY: the encoder is live and `picture` and `config` are initialised.
        let added = imported != 0
            && unsafe {
                ffi::WebPAnimEncoderAdd(self.encoder.as_ptr(), &mut picture, timestamp_ms, &config)
            } != 0;
        // SAFETY: frees what the import allocated; the encoder keeps its own copy.
        unsafe { ffi::WebPPictureFree(&mut picture) };
        if added { Ok(()) } else { Err(failed()) }
    }

    /// Assembles the file; `end_ms` closes the last frame.
    pub(super) fn finish(self, end_ms: i32) -> Result<Vec<u8>, TransformError> {
        let failed = || error("webp assembly failed");
        // SAFETY: a null frame is how libwebp is told the end timestamp.
        let flushed = unsafe {
            ffi::WebPAnimEncoderAdd(self.encoder.as_ptr(), ptr::null_mut(), end_ms, ptr::null())
        };
        let mut data = ffi::WebPData::default();
        // SAFETY: the encoder is live and `data` is empty.
        if flushed == 0
            || unsafe { ffi::WebPAnimEncoderAssemble(self.encoder.as_ptr(), &mut data) } == 0
            || data.bytes.is_null()
        {
            return Err(failed());
        }
        // The encoder's frames go first, so the output is never held three times.
        drop(self);
        // SAFETY: a successful assembly leaves `size` bytes at `bytes`, owned by us.
        let out = unsafe { std::slice::from_raw_parts(data.bytes, data.size) }.to_vec();
        // SAFETY: releases that buffer once.
        unsafe { ffi::WebPDataClear(&mut data) };
        Ok(out)
    }
}

impl Drop for Animation {
    fn drop(&mut self) {
        // SAFETY: the pointer came from `WebPAnimEncoderNewInternal` and is deleted only here.
        unsafe { ffi::WebPAnimEncoderDelete(self.encoder.as_ptr()) };
    }
}
