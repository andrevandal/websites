//! Animated output (GIF or WebP), matching v1's `sharp` path, which sizes, orders and modulates
//! differently from the still path: resize, flip, rotate, then modulate in LCh.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::num::NonZeroU64;

use ::gif::{ColorOutput, DecodeOptions, Decoder, DisposalMethod, Frame, MemoryLimit, Repeat};
use image::{RgbaImage, imageops};

use super::{TransformError, color, error, lzw, still, webp, webp_source};
use crate::types::Modifiers;

/// Ceiling on source plus output pixels over all frames. Frames stream, so this bounds time;
/// memory is bounded by the canvas and output limits below.
const MAX_ANIMATION_PIXELS: u64 = 640_000_000;
/// A canvas, source or output, is held several times over (up to 4 bytes per pixel each).
pub(super) const MAX_CANVAS_PIXELS: u64 = 16_000_000;
/// libwebp's muxer is quadratic in the number of frames.
const MAX_ANIMATION_FRAMES: u32 = 5000;
/// Compressed GIF frames wait in memory for the shared colour table, so their total is capped.
const MAX_GIF_BYTES: usize = 64 << 20;
/// libwebp keeps every compressed frame until the file is assembled, so their total is capped.
const MAX_WEBP_BYTES: usize = 64 << 20;
/// More than a lossy WebP pixel takes, noise with alpha at quality 100 included.
const WEBP_WORST_BYTES_PER_PIXEL: usize = 4;
/// WebP viewers treat GIF delays this short (milliseconds) as unset, so sharp writes `SLOW_DELAY`.
const TOO_SHORT_DELAY: u32 = 10;
const SLOW_DELAY: u32 = 100;
/// How far a colour channel may be from the wanted value before the pixel is sent again.
const GIF_TOLERANCE: u8 = 3;
/// The same for a colour of a frame with too many for a palette and the entry of the shared table
/// that stands for it.
const PALETTE_TOLERANCE: u8 = 12;
/// A colour a frame draws on at least one in this many pixels of the canvas is kept nearly exact.
const FLAT_SHARE: u64 = 400;
/// In an animation, a colour that is not flat gives way to a palette entry this close, and so does
/// a flat one 1 away.
const THIN: u8 = 4;
/// And LZW may write a palette entry this far from the wanted one, unless that one is flat.
const LZW_TOLERANCE: u8 = 4;
/// The shared table stands for a frame only if it is this close on average, so that a smooth
/// frame is not banded by the sparse colours of another picture.
const PALETTE_MEAN_ERROR: u64 = 4;
/// A frame with more colours than this is dithered or resampled: its palette stops splitting
/// boxes this narrow, whose colours differ by noise that only makes the file larger.
const NOISY_COLORS: usize = 512;
const NOISE_SPREAD: u8 = 5;
/// Colours counted apart while a palette is built; a frame with more loses low bits until it
/// fits, which bounds the memory of the count.
const MAX_HISTOGRAM: usize = 1 << 16;

type Pixel = [u8; 4];
const CLEAR: Pixel = [0; 4];

/// A frame this large costs little, whatever the canvas.
const SMALL_FRAME_PIXELS: u64 = 1 << 20;

/// The canvas of a GIF or an animated WebP; None for anything else.
pub(super) fn canvas(source: &[u8]) -> Option<(u32, u32)> {
    if let Some(webp) = webp_source::open(source) {
        return Some(webp.canvas);
    }
    let gif = source.starts_with(b"GIF8").then(|| open(source).ok())??;
    // Without a width or a height there is nothing to fit a size to.
    let (w, h) = (gif.width(), gif.height());
    (w > 0 && h > 0).then(|| (w.into(), h.into()))
}

/// The pixels an animation is weighed by and held to: the larger of canvas and output. More than
/// the canvas limit is refused, so it is never held.
pub(super) fn held((w, h): (u32, u32), (ow, oh): (u64, u64)) -> u64 {
    let canvas = u64::from(w) * u64::from(h);
    canvas.max(ow.saturating_mul(oh)).min(MAX_CANVAS_PIXELS)
}

/// Canvases, frames and encoder state per pixel, plus the compressed output, which is held
/// twice while an animated WebP is assembled.
pub(super) fn weight(pixels: u64) -> u64 {
    pixels * 60 + (pixels * 64).min(2 * MAX_WEBP_BYTES as u64)
}

/// Decoders buffer a whole frame, which may be far larger than the canvas it is clipped to.
fn check_frame((w, h): (u16, u16), weighed: u64) -> Result<(), TransformError> {
    if u64::from(w) * u64::from(h) > weighed.max(SMALL_FRAME_PIXELS) {
        return Err(error("GIF frame exceeds the pixel limit"));
    }
    Ok(())
}

/// `check_frame` for the still path, which decodes the first frame alone.
pub(super) fn check_first_frame(source: &[u8], (w, h): (u32, u32)) -> Result<(), TransformError> {
    let mut gif = open(source)?;
    match gif.next_frame_info() {
        Ok(Some(frame)) => check_frame((frame.width, frame.height), u64::from(w) * u64::from(h)),
        _ => Ok(()),
    }
}

fn check_canvas(w: u64, h: u64) -> Result<(), TransformError> {
    if w == 0 || h == 0 || w.saturating_mul(h) > MAX_CANVAS_PIXELS {
        return Err(error(format_args!("{w}x{h} animation canvas is too large")));
    }
    Ok(())
}

fn open(source: &[u8]) -> Result<Decoder<&[u8]>, TransformError> {
    let mut options = DecodeOptions::new();
    options.set_color_output(ColorOutput::RGBA);
    if let Some(bytes) = NonZeroU64::new(MAX_CANVAS_PIXELS * 4) {
        options.set_memory_limit(MemoryLimit::Bytes(bytes));
    }
    options.read_info(source).map_err(error)
}

/// Anything that is not a readable GIF takes the still path, which reports what is wrong with it.
pub(super) fn is_animated(source: &[u8]) -> bool {
    open(source).is_ok_and(|mut gif| (0..2).all(|_| matches!(gif.next_frame_info(), Ok(Some(_)))))
}

/// What the current GIF frame asks to happen before the next one is drawn.
struct Disposal {
    method: DisposalMethod,
    /// Left, top, right, bottom, clipped to the canvas.
    area: [usize; 4],
}

/// Where the frames of a `Clip` come from.
enum Source<'a> {
    Still,
    Gif(Box<Decoder<&'a [u8]>>),
    Webp(webp_source::Reader<'a>),
}

/// A source seen as timed frames: the composed canvases of a GIF or an animated WebP, or one
/// still image.
struct Clip<'a> {
    source: Source<'a>,
    /// Brings the frames of an animated WebP from its colour profile to sRGB.
    to_srgb: Option<color::Conversion>,
    canvas: RgbaImage,
    /// Milliseconds.
    delay: u32,
    repeat: Repeat,
    disposal: Disposal,
    /// The canvas to go back to after a frame disposed of as "previous".
    saved: Vec<u8>,
    frame: Vec<u8>,
    budget: u64,
    /// How many frames are on the canvas so far.
    frames: u32,
    /// The pixels that were budgeted, for the canvas, a frame or the output.
    weighed: u64,
}

impl<'a> Clip<'a> {
    fn open(source: &'a [u8], weighed: u64) -> Result<Self, TransformError> {
        let (mut to_srgb, mut plays) = (None, None);
        let (source, canvas) = if source.starts_with(b"GIF8") {
            let gif = open(source)?;
            let (w, h) = (u32::from(gif.width()), u32::from(gif.height()));
            check_canvas(w.into(), h.into())?;
            (Source::Gif(Box::new(gif)), RgbaImage::new(w, h))
        } else if let Some(webp) = webp_source::open(source) {
            let (w, h) = webp.canvas;
            check_canvas(w.into(), h.into())?;
            to_srgb = webp.icc.and_then(still::conversion);
            plays = Some(webp.plays);
            (Source::Webp(webp), RgbaImage::new(w, h))
        } else {
            let img = still::decode_oriented(source)?;
            check_canvas(img.width().into(), img.height().into())?;
            (Source::Still, img)
        };
        if u64::from(canvas.width()) * u64::from(canvas.height()) > weighed {
            return Err(error("animation canvas is larger than what was weighed"));
        }
        let mut clip = Self {
            weighed,
            source,
            to_srgb,
            canvas,
            delay: 0,
            // WebP counts plays, GIF the repeats after the first one. 0 is forever in WebP.
            repeat: match plays {
                Some(0) => Repeat::Infinite,
                Some(n) => Repeat::Finite(n - 1),
                None => Repeat::Finite(0),
            },
            disposal: Disposal {
                method: DisposalMethod::Keep,
                area: [0; 4],
            },
            saved: Vec::new(),
            frame: Vec::new(),
            budget: MAX_ANIMATION_PIXELS,
            frames: 0,
        };
        if matches!(clip.source, Source::Still) {
            clip.spend(clip.canvas.dimensions())?;
        } else if !clip.advance()? {
            return Err(error("animation has no image"));
        }
        if let Source::Gif(gif) = &clip.source {
            clip.repeat = gif.repeat();
        }
        Ok(clip)
    }

    fn spend(&mut self, (w, h): (u32, u32)) -> Result<(), TransformError> {
        self.budget = self
            .budget
            .checked_sub(u64::from(w) * u64::from(h))
            .ok_or_else(|| error("animation is too large"))?;
        Ok(())
    }

    /// Draws the next frame on the canvas; false after the last one. Once a frame is on the
    /// canvas, a stream that stops decoding ends there, as in sharp.
    fn advance(&mut self) -> Result<bool, TransformError> {
        let width = self.canvas.width() as usize;
        let [left, top, right, bottom] = self.disposal.area;
        for y in top..bottom {
            let row = (y * width + left) * 4..(y * width + right) * 4;
            match self.disposal.method {
                DisposalMethod::Background => (*self.canvas)[row].fill(0),
                DisposalMethod::Previous => {
                    (*self.canvas)[row.clone()].copy_from_slice(&self.saved[row]);
                }
                _ => break,
            }
        }
        match self.source {
            Source::Still => Ok(false),
            Source::Gif(_) => self.advance_gif(),
            Source::Webp(_) => self.advance_webp(),
        }
    }

    fn advance_webp(&mut self) -> Result<bool, TransformError> {
        let Source::Webp(webp) = &mut self.source else {
            return Ok(false);
        };
        let next = webp.next_frame().and_then(|frame| {
            let decoded = frame.map(|frame| frame.decode().map(|img| (frame, img)));
            decoded.transpose()
        });
        let (frame, img) = match next {
            Ok(Some(next)) => next,
            Ok(None) => return Ok(false),
            Err(_) if self.frames > 0 => return Ok(false),
            Err(e) => return Err(e),
        };
        self.count_frame()?;
        let (x, y) = (i64::from(frame.left), i64::from(frame.top));
        if frame.blend {
            imageops::overlay(&mut self.canvas, &img, x, y);
        } else {
            imageops::replace(&mut self.canvas, &img, x, y);
        }
        self.delay = frame.duration;
        let method = if frame.dispose {
            DisposalMethod::Background
        } else {
            DisposalMethod::Keep
        };
        let (left, top) = (frame.left as usize, frame.top as usize);
        let area = [
            left,
            top,
            left + frame.width as usize,
            top + frame.height as usize,
        ];
        self.disposal = Disposal { method, area };
        self.spend(self.canvas.dimensions())?;
        Ok(true)
    }

    fn count_frame(&mut self) -> Result<(), TransformError> {
        if self.frames == MAX_ANIMATION_FRAMES {
            return Err(error("animation has too many frames"));
        }
        self.frames += 1;
        Ok(())
    }

    fn advance_gif(&mut self) -> Result<bool, TransformError> {
        let Source::Gif(gif) = &mut self.source else {
            return Ok(false);
        };
        let (width, height) = (self.canvas.width() as usize, self.canvas.height() as usize);
        let info = match gif.next_frame_info() {
            Ok(Some(info)) => info,
            Ok(None) => return Ok(false),
            Err(_) if self.frames > 0 => return Ok(false),
            Err(e) => return Err(error(e)),
        };
        let (w, h) = (usize::from(info.width), usize::from(info.height));
        let (x, y) = (usize::from(info.left), usize::from(info.top));
        let (delay, method, interlaced) = (info.delay, info.dispose, info.interlaced);
        // A frame may be far larger than the canvas it is clipped to, and costs as much to read.
        let declared = (u32::from(info.width), u32::from(info.height));
        let canvas = self.canvas.dimensions();
        let cost = if w * h > width * height {
            declared
        } else {
            canvas
        };
        check_frame((info.width, info.height), self.weighed)?;
        // Some encoders end a frame's data early; what is missing stays transparent, as in sharp.
        self.frame.clear();
        self.frame.resize(gif.buffer_size(), 0);
        // An empty frame changes nothing but takes its time; the decoder rejects reading it.
        if !self.frame.is_empty() {
            match gif.fill_buffer(&mut self.frame) {
                Ok(_) => {}
                Err(_) if self.frames > 0 => return Ok(false),
                Err(e) => return Err(error(e)),
            }
        }
        self.count_frame()?;
        if method == DisposalMethod::Previous {
            self.saved.clone_from(self.canvas.as_raw());
        }
        let area = [
            x.min(width),
            y.min(height),
            (x + w).min(width),
            (y + h).min(height),
        ];
        let src = self.frame.as_chunks::<4>().0;
        let dst = self.canvas.as_chunks_mut::<4>().0;
        // Rows arrive in stored order, which interlacing shuffles into four passes.
        let passes: &[(usize, usize)] = if interlaced {
            &[(0, 8), (4, 8), (2, 4), (1, 2)]
        } else {
            &[(0, 1)]
        };
        let rows = passes
            .iter()
            .flat_map(|&(first, step)| (first..h).step_by(step));
        for (line, row) in rows.enumerate() {
            let row = y + row;
            if row >= height {
                continue;
            }
            let from = line * w;
            let line = &src[from..from + area[2] - area[0]];
            for (to, &px) in dst[row * width + area[0]..].iter_mut().zip(line) {
                if px[3] != 0 {
                    *to = px;
                }
            }
        }
        self.delay = u32::from(delay) * 10;
        self.disposal = Disposal { method, area };
        self.spend(cost)?;
        Ok(true)
    }

    fn transformed(&mut self, m: &Modifiers) -> Result<RgbaImage, TransformError> {
        let size = still::sharp_size(self.canvas.dimensions(), m);
        check_canvas(size.0, size.1)?;
        if size.0 * size.1 > self.weighed {
            return Err(error("animation output is larger than what was weighed"));
        }
        let mut img = still::resize(&self.canvas, size, m.filter.as_deref())?
            .unwrap_or_else(|| self.canvas.clone());
        if let Some(convert) = &self.to_srgb {
            convert(&mut img);
        }
        let mut img = still::rotate(still::flip(img, m.flip), m.rotate.unwrap_or(0));
        if m.brightness.is_some() || m.saturation.is_some() {
            color::modulate_lch(
                &mut img,
                m.brightness.unwrap_or(1.0),
                m.saturation.unwrap_or(1.0),
            );
        }
        self.spend(img.dimensions())?;
        Ok(img)
    }
}

/// Takes over the pixels of `new` that libwebp would tell apart from `held`, colour differences
/// weighed by alpha up to `limit`, and returns the area that holds them. libwebp compares each
/// frame with the one before, so a change too small for it at every step would be lost for good.
///
/// libwebp draws a lossy frame over the one before unless a pixel of the area that is not opaque
/// differs, and so draws an unchanged shadow over itself again. One unchanged translucent pixel
/// then gets its alpha moved by 1. The next call puts it back, so nothing adds up.
fn hold(held: &mut RgbaImage, new: &RgbaImage, limit: u8) -> Area {
    let width = held.width() as usize;
    let most = u32::from(limit) * 255;
    let mut bounds = Bounds::new(width);
    // Whether a pixel that is not opaque changes, which already rules out drawing over.
    let mut replaced = false;
    let rows = held
        .chunks_exact_mut(width * 4)
        .zip(new.chunks_exact(width * 4));
    for (y, (a, b)) in rows.enumerate() {
        let pixels = a
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(b.as_chunks::<4>().0);
        for (x, (old, now)) in pixels.enumerate() {
            let alpha = u32::from(now[3]);
            let kept = old[3] == now[3]
                && (0..3).all(|c| u32::from(old[c].abs_diff(now[c])) * alpha <= most);
            if !kept {
                *old = *now;
                bounds.add(x, y);
                replaced |= now[3] != 255;
            }
        }
    }
    let area = bounds.area();
    if !replaced && area.width > 0 {
        // From even offsets, as libwebp widens the area.
        let shadow = (area.top & !1..area.top + area.height)
            .flat_map(|y| (area.left & !1..area.left + area.width).map(move |x| (x, y)))
            .find(|&(x, y)| (1..255).contains(&held.get_pixel(x as u32, y as u32).0[3]));
        if let Some((x, y)) = shadow {
            let alpha = &mut held.get_pixel_mut(x as u32, y as u32).0[3];
            *alpha = if *alpha < 254 { *alpha + 1 } else { *alpha - 1 };
            bounds.add(x, y);
        }
    }
    bounds.area()
}

pub(super) fn to_webp(
    source: &[u8],
    m: &Modifiers,
    weighed: u64,
) -> Result<Vec<u8>, TransformError> {
    to_webp_within(source, m, weighed, MAX_WEBP_BYTES)
}

/// `to_webp` with the compressed frames held to `limit` bytes.
fn to_webp_within(
    source: &[u8],
    m: &Modifiers,
    weighed: u64,
    limit: usize,
) -> Result<Vec<u8>, TransformError> {
    let mut clip = Clip::open(source, weighed)?;
    let quality = m.quality.unwrap_or(80).clamp(1, 100);
    // The picture libwebp was last given, and the part of it that is new.
    let mut held = clip.transformed(m)?;
    let mut area = Area {
        left: 0,
        top: 0,
        width: held.width() as usize,
        height: held.height() as usize,
    };
    // GIF repeats `n` more times after the first play; WebP counts plays. 0 is forever in both.
    let plays = match clip.repeat {
        Repeat::Infinite => 0,
        Repeat::Finite(n) => n.min(65_534) + 1,
    };
    let mut animation = webp::Animation::new(held.dimensions(), plays)?;
    let mut timestamp = 0i32;
    // libwebp does not tell what it holds. Each changed part counts at its worst case up to an
    // eighth of the limit; past that it is compressed once more, alone, to know its size.
    let mut bytes = 0;
    loop {
        let worst = area.width * area.height * WEBP_WORST_BYTES_PER_PIXEL;
        bytes += if worst == 0 || bytes + worst <= limit / 8 {
            worst
        } else {
            let (x, y) = (area.left as u32, area.top as u32);
            let (w, h) = (area.width as u32, area.height as u32);
            let part = image::imageops::crop_imm(&held, x, y, w, h).to_image();
            webp::frame_size(&part, quality)?
        };
        if bytes > limit {
            return Err(error("animated WebP output is too large"));
        }
        animation.add(&held, timestamp, quality)?;
        // A WebP source says what its viewers see; a GIF delay may stand for a slower one.
        let slow = !matches!(clip.source, Source::Webp(_)) && clip.delay <= TOO_SHORT_DELAY;
        let delay = if slow { SLOW_DELAY } else { clip.delay };
        timestamp = timestamp.saturating_add(i32::try_from(delay).unwrap_or(i32::MAX));
        if !clip.advance()? {
            break;
        }
        area = hold(
            &mut held,
            &clip.transformed(m)?,
            webp::unchanged_limit(quality),
        );
    }
    animation.finish(timestamp)
}

/// Part of the canvas; `width` is 0 when it is empty.
#[derive(Clone, Copy, Default)]
struct Area {
    left: usize,
    top: usize,
    width: usize,
    height: usize,
}

/// Grows an `Area` around the pixels added to it.
struct Bounds {
    left: usize,
    right: usize,
    top: usize,
    bottom: usize,
}

impl Bounds {
    fn new(width: usize) -> Self {
        Self {
            left: width,
            right: 0,
            top: usize::MAX,
            bottom: 0,
        }
    }

    /// Rows must come top to bottom.
    fn add(&mut self, x: usize, y: usize) {
        self.left = self.left.min(x);
        self.right = self.right.max(x + 1);
        self.top = self.top.min(y);
        self.bottom = y + 1;
    }

    fn area(&self) -> Area {
        if self.right == 0 {
            return Area::default();
        }
        Area {
            left: self.left,
            top: self.top,
            width: self.right - self.left,
            height: self.bottom - self.top,
        }
    }
}

/// A compressed frame, held back until the next one tells how long it stays and whether it must
/// be cleared.
struct Pending {
    /// The index written at each pixel of `area`.
    indices: Vec<u8>,
    data: Vec<u8>,
    area: Area,
    /// Centiseconds.
    delay: u16,
    /// Its colours, when they are not in the shared table.
    own: Option<Vec<Pixel>>,
}

impl Pending {
    /// `clear` empties the canvas before the next frame.
    fn into_frame(self, (width, height): (u16, u16), clear: bool) -> Frame<'static> {
        let mut frame = Frame {
            delay: self.delay,
            transparent: Some(0),
            palette: self.own.as_deref().map(rgb_table),
            ..Frame::default()
        };
        let area = self.area;
        if clear {
            // Clearing has to reach the whole canvas, transparent around what the frame draws.
            let width = usize::from(width);
            let mut all = vec![0; width * usize::from(height)];
            for (y, row) in self.indices.chunks_exact(area.width).enumerate() {
                let at = (area.top + y) * width + area.left;
                all[at..at + area.width].copy_from_slice(row);
            }
            frame.dispose = DisposalMethod::Background;
            (frame.width, frame.height) = (width as u16, height);
            frame.buffer = all.into();
            frame.make_lzw_pre_encoded();
        } else {
            frame.dispose = DisposalMethod::Keep;
            (frame.left, frame.top) = (area.left as u16, area.top as u16);
            (frame.width, frame.height) = (area.width as u16, area.height as u16);
            frame.buffer = self.data.into();
        }
        frame
    }
}

fn rgb_table(table: &[Pixel]) -> Vec<u8> {
    table.iter().flat_map(|p| [p[0], p[1], p[2]]).collect()
}

/// GIF alpha is on or off.
fn snap_alpha(px: &mut [Pixel]) {
    for p in px {
        if p[3] < 128 {
            *p = CLEAR;
        } else {
            p[3] = 255;
        }
    }
}

/// Whether a pixel on show has to become transparent again, which drawing over it cannot do.
fn needs_clear(px: &[Pixel], shown: &[Pixel]) -> bool {
    px.iter().zip(shown).any(|(p, s)| p[3] == 0 && s[3] != 0)
}

/// The largest difference in one channel, alpha included.
fn distance(a: Pixel, b: Pixel) -> u8 {
    (0..4).fold(0, |most, c| most.max(a[c].abs_diff(b[c])))
}

/// Makes transparent every pixel the canvas already shows, which LZW packs to almost nothing, and
/// returns the area that still changes. `previous` is the last frame before colour reduction, so
/// a still pixel is not sent again only because its reduced colour is off; `shown` is what a
/// viewer sees, so the tolerance cannot add up over frames. A colour that is not `flat` may have
/// been written `THIN` away, and is given that much more: else a slow change sends it every frame.
/// A `flat` one gets neither allowance, as its error shows.
fn drop_unchanged(
    px: &mut [Pixel],
    previous: &[Pixel],
    shown: &[Pixel],
    width: usize,
    flat: &HashSet<Pixel>,
) -> Area {
    let mut bounds = Bounds::new(width);
    for (y, row) in px.chunks_exact_mut(width).enumerate() {
        for (x, p) in row.iter_mut().enumerate() {
            let at = y * width + x;
            let off = distance(*p, shown[at]);
            if off <= GIF_TOLERANCE
                || (!flat.contains(p) && (*p == previous[at] || off <= GIF_TOLERANCE + THIN))
            {
                *p = CLEAR;
                continue;
            }
            bounds.add(x, y);
        }
    }
    bounds.area()
}

/// Opaque pixels per colour, of `MAX_HISTOGRAM` colours at most, which only a noisy frame has more
/// than; the ones met first are counted.
fn counted(px: &[Pixel]) -> HashMap<Pixel, u64> {
    let mut count: HashMap<Pixel, u64> = HashMap::new();
    for run in px.chunk_by(|a, b| a == b) {
        if run[0][3] == 0 {
            continue;
        }
        let n = run.len() as u64;
        if let Some(seen) = count.get_mut(&run[0]) {
            *seen += n;
        } else if count.len() < MAX_HISTOGRAM {
            count.insert(run[0], n);
        }
    }
    count
}

/// Whether `n` pixels of a frame of `pixels` are enough for an error in their colour to show.
fn is_flat(n: u64, pixels: usize) -> bool {
    n * FLAT_SHARE >= pixels as u64
}

/// The colours of the whole frame that cover enough of it for an error to show.
fn flat_colors(px: &[Pixel]) -> HashSet<Pixel> {
    let count = counted(px).into_iter();
    let flat = count.filter(|&(_, n)| is_flat(n, px.len()));
    flat.map(|(color, _)| color).collect()
}

/// Colours by the cube of side `THIN + 1` they are in, so that a close one is found nearby.
#[derive(Default)]
struct Cubes(HashMap<[u8; 3], Vec<Pixel>>);

impl Cubes {
    fn cube(p: Pixel) -> [u8; 3] {
        [p[0], p[1], p[2]].map(|v| v / (THIN + 1))
    }

    fn add(&mut self, p: Pixel) {
        self.0.entry(Self::cube(p)).or_default().push(p);
    }

    /// The closest colour no further than `within`, at most `THIN`.
    fn closest(&self, p: Pixel, within: u8) -> Option<Pixel> {
        let [r, g, b] = Self::cube(p);
        let around = |v: u8| v.saturating_sub(1)..=v + 1;
        around(r)
            .flat_map(|r| around(g).flat_map(move |g| around(b).map(move |b| [r, g, b])))
            .filter_map(|cube| self.0.get(&cube))
            .flatten()
            .map(|&color| (distance(color, p), color))
            .filter(|&(off, _)| off <= within)
            .min_by_key(|&(off, _)| off)
            .map(|(_, color)| color)
    }
}

/// Gives every colour of `px` an entry of `table`, or a more frequent colour of the frame, that is
/// close: `THIN` away at most, 1 for a `flat` one. A frame of more colours than are counted is
/// noise, which this would not bring to a palette.
fn thin(px: &mut [Pixel], table: &[Pixel], flat: &HashSet<Pixel>) {
    let count = counted(px);
    if count.len() == MAX_HISTOGRAM {
        return;
    }
    let mut colors: Vec<_> = count.into_iter().collect();
    // Flat colours first, so that they become entries and the shades of their edges join them.
    colors.sort_unstable_by_key(|&(p, n)| (!flat.contains(&p), Reverse(n), p));
    let mut kept = Cubes::default();
    for &entry in &table[1..] {
        kept.add(entry);
    }
    let mut to = HashMap::new();
    for (p, _) in colors {
        match kept.closest(p, if flat.contains(&p) { 1 } else { THIN }) {
            Some(color) => {
                to.insert(p, color);
            }
            None => kept.add(p),
        }
    }
    for run in px.chunk_by_mut(|a, b| a == b) {
        if let Some(&color) = to.get(&run[0]) {
            run.fill(color);
        }
    }
}

/// A histogram entry: its pixels and the sum of each of their channels.
#[derive(Clone, Copy, Default)]
struct Tally {
    n: u64,
    sum: [u64; 3],
}

impl Tally {
    fn merge(&mut self, other: Tally) {
        self.n += other.n;
        for c in 0..3 {
            self.sum[c] += other.sum[c];
        }
    }

    fn mean(&self) -> Pixel {
        let [r, g, b] = self.sum.map(|t| (t / self.n) as u8);
        [r, g, b, 255]
    }
}

/// A colour without its `shift` low bits.
fn bin_of(p: Pixel, shift: u32) -> Pixel {
    [p[0] >> shift, p[1] >> shift, p[2] >> shift, 0]
}

/// Opaque pixels per colour, and how many low bits the colours lost to stay countable.
fn histogram(px: &[Pixel]) -> (HashMap<Pixel, Tally>, u32) {
    let mut bins: HashMap<Pixel, Tally> = HashMap::new();
    let mut shift = 0;
    for run in px.chunk_by(|a, b| a == b) {
        let p = run[0];
        if p[3] == 0 {
            continue;
        }
        let n = run.len() as u64;
        let sum = [0, 1, 2].map(|c| u64::from(p[c]) * n);
        bins.entry(bin_of(p, shift))
            .or_default()
            .merge(Tally { n, sum });
        while bins.len() > MAX_HISTOGRAM {
            shift += 1;
            let mut coarser: HashMap<Pixel, Tally> = HashMap::new();
            for (bin, tally) in bins {
                coarser.entry(bin_of(bin, 1)).or_default().merge(tally);
            }
            bins = coarser;
        }
    }
    (bins, shift)
}

/// Some of the colours of a palette in the making.
struct ColorBox {
    from: usize,
    to: usize,
    /// Its widest channel, and that spread times its pixels; 0 for a single colour.
    axis: usize,
    score: u64,
}

impl ColorBox {
    fn new(colors: &[(Pixel, Tally)], from: usize, to: usize) -> Self {
        let (mut lo, mut hi, mut n) = ([255; 3], [0; 3], 0);
        for (_, tally) in &colors[from..to] {
            let mean = tally.mean();
            for c in 0..3 {
                lo[c] = mean[c].min(lo[c]);
                hi[c] = mean[c].max(hi[c]);
            }
            n += tally.n;
        }
        let spread = |c: usize| hi[c].saturating_sub(lo[c]);
        let axis = (1..3).fold(0, |a, c| if spread(c) > spread(a) { c } else { a });
        let noise = colors.len() > NOISY_COLORS && spread(axis) <= NOISE_SPREAD;
        Self {
            from,
            to,
            axis,
            score: if noise {
                0
            } else {
                u64::from(spread(axis)) * n
            },
        }
    }

    /// Cuts the box at the median of its widest channel; neither part is empty.
    fn split(&self, colors: &mut [(Pixel, Tally)]) -> [Self; 2] {
        let axis = self.axis;
        let part = &mut colors[self.from..self.to];
        part.sort_unstable_by_key(|(bin, tally)| (tally.mean()[axis], *bin));
        let total: u64 = part.iter().map(|(_, tally)| tally.n).sum();
        let mut seen = 0;
        let median = part
            .iter()
            .find(|(_, tally)| {
                seen += tally.n;
                seen * 2 >= total
            })
            .map_or(0, |(_, tally)| tally.mean()[axis]);
        let mut at = part.partition_point(|(_, tally)| tally.mean()[axis] <= median);
        if at == part.len() {
            at = part.partition_point(|(_, tally)| tally.mean()[axis] < median);
        }
        let mid = self.from + at;
        [
            Self::new(colors, self.from, mid),
            Self::new(colors, mid, self.to),
        ]
    }
}

/// Gives each pixel of a frame with over 255 colours the closest entry of the shared table; false,
/// changing nothing, when the frame fits a palette of its own or the table is not close to it.
fn map_to_table(px: &mut [Pixel], table: &[Pixel]) -> bool {
    let (bins, shift) = histogram(px);
    if bins.len() <= 255 {
        return false;
    }
    let total: u64 = bins.values().map(|tally| tally.n).sum();
    let mut off = 0;
    let mut palette = HashMap::with_capacity(bins.len());
    for (bin, tally) in bins {
        let v = tally.mean();
        let flat = is_flat(tally.n, px.len());
        let most = if flat { 1 } else { PALETTE_TOLERANCE };
        let Some(entry) = table[1..].iter().copied().min_by_key(|&e| distance(v, e)) else {
            return false;
        };
        let error = distance(v, entry);
        if error > most {
            return false;
        }
        off += u64::from(error) * tally.n;
        palette.insert(bin, entry);
    }
    if off > total * PALETTE_MEAN_ERROR {
        return false;
    }
    recolor(px, &palette, shift);
    true
}

/// Replaces each opaque colour with what `palette` has for its bin.
fn recolor(px: &mut [Pixel], palette: &HashMap<Pixel, Pixel>, shift: u32) {
    for run in px.chunk_by_mut(|a, b| a == b) {
        if run[0][3] != 0
            && let Some(&color) = palette.get(&bin_of(run[0], shift))
        {
            run.fill(color);
        }
    }
}

/// Median cut to at most 255 opaque colours; transparent pixels stay transparent.
fn median_cut(px: &mut [Pixel]) {
    let (bins, shift) = histogram(px);
    let mut colors: Vec<_> = bins.into_iter().collect();
    // The map's order changes from run to run, and the output must not.
    colors.sort_unstable_by_key(|&(bin, _)| bin);
    let mut boxes = vec![ColorBox::new(&colors, 0, colors.len())];
    while boxes.len() < 255 {
        let widest = (0..boxes.len()).max_by_key(|&i| boxes[i].score);
        let Some(i) = widest.filter(|&i| boxes[i].score > 0) else {
            break;
        };
        let [low, high] = boxes[i].split(&mut colors);
        boxes[i] = low;
        boxes.push(high);
    }
    let mut palette: HashMap<Pixel, Pixel> = HashMap::with_capacity(colors.len());
    for b in &boxes {
        let part = &colors[b.from..b.to];
        let mut all = Tally::default();
        let mut main = Tally::default();
        for &(_, tally) in part {
            all.merge(tally);
            if tally.n > main.n {
                main = tally;
            }
        }
        if all.n == 0 {
            continue;
        }
        // A flat area keeps its colour instead of being tinted by the shades of its edges.
        let color = if main.n * 2 > all.n { main } else { all }.mean();
        palette.extend(part.iter().map(|&(bin, _)| (bin, color)));
    }
    recolor(px, &palette, shift);
}

/// Reduces the frame to 255 colours and transparency, unless it already fits.
fn reduce_colors(px: &mut [Pixel]) {
    let mut seen = HashSet::new();
    let mut last = CLEAR;
    for &p in px.iter() {
        if p != last {
            last = p;
            if p[3] != 0 {
                seen.insert(p);
            }
            if seen.len() > 255 {
                return median_cut(px);
            }
        }
    }
}

/// Adds the frame's colours, at most 255, to `table`, and returns the frame's own table when
/// they do not fit. Entry 0 is the transparent one.
fn share_colors(px: &[Pixel], table: &mut Vec<Pixel>) -> Option<Vec<Pixel>> {
    let mut seen: HashSet<Pixel> = table.iter().copied().collect();
    let had = table.len();
    let mut own = vec![CLEAR];
    let mut known = HashSet::new();
    let mut full = false;
    for &p in px.iter().filter(|p| p[3] != 0) {
        if !known.insert(p) {
            continue;
        }
        own.push(p);
        if seen.insert(p) {
            full |= table.len() == 256;
            if !full {
                table.push(p);
            }
        }
    }
    if full {
        table.truncate(had);
        return Some(own);
    }
    None
}

/// Browsers stretch delays under 20 ms, so joining those would change the speed.
fn joinable(a: u16, b: u16) -> bool {
    a >= 2 && b >= 2 && a.checked_add(b).is_some()
}

pub(super) fn to_gif(
    source: &[u8],
    m: &Modifiers,
    weighed: u64,
) -> Result<Vec<u8>, TransformError> {
    let mut clip = Clip::open(source, weighed)?;
    let mut img = clip.transformed(m)?;
    let (Ok(width), Ok(height)) = (u16::try_from(img.width()), u16::try_from(img.height())) else {
        return Err(error("GIF output is too large"));
    };
    let size = (width, height);
    // A GIF counts in hundredths: what rounding leaves is carried over, so the total stays right.
    // shortcut: a GIF frame holds 655.35 s at most. The rest passes to the frames after it, and
    // what the last ones cannot take is lost; repeat frames if such delays turn up.
    let (mut milliseconds, mut written) = (0, 0);
    let mut hundredths = |delay: u32| {
        milliseconds += u64::from(delay);
        let due: u64 = (milliseconds + 5) / 10;
        let next = u16::try_from(due - written).unwrap_or(u16::MAX);
        written += u64::from(next);
        next
    };
    let mut delay = hundredths(clip.delay);
    let mut more = clip.advance()?;
    // Colours give way to close ones in an animation only: a still picture keeps its own.
    let animated = more;
    let pixels = usize::from(width) * usize::from(height);
    let mut table = vec![CLEAR];
    let mut frames = Vec::new();
    let mut previous = vec![CLEAR; pixels];
    let mut current = vec![CLEAR; pixels];
    let mut shown = vec![CLEAR; pixels];
    let mut pending: Option<Pending> = None;
    let mut bytes = 0;
    let mut keep = |frame: Frame<'static>| {
        bytes += frame.buffer.len() + frame.palette.as_ref().map_or(0, Vec::len);
        if bytes > MAX_GIF_BYTES {
            return Err(error("GIF output is too large"));
        }
        frames.push(frame);
        Ok(())
    };
    loop {
        let mut raw = img.into_raw();
        let px = raw.as_chunks_mut::<4>().0;
        snap_alpha(px);
        current.copy_from_slice(px);
        let clear = needs_clear(px, &shown);
        if clear {
            previous.fill(CLEAR);
            shown.fill(CLEAR);
        }
        let mut flat = if animated {
            flat_colors(px)
        } else {
            HashSet::new()
        };
        let area = drop_unchanged(px, &previous, &shown, width.into(), &flat);
        std::mem::swap(&mut previous, &mut current);
        match pending.take() {
            Some(mut last) if !clear && area.width == 0 && joinable(last.delay, delay) => {
                last.delay += delay;
                pending = Some(last);
            }
            last => {
                if let Some(last) = last {
                    keep(last.into_frame(size, clear))?;
                }
                if animated {
                    thin(px, &table, &flat);
                }
                let own = if map_to_table(px, &table) {
                    None
                } else {
                    reduce_colors(px);
                    share_colors(px, &mut table)
                };
                // A colour that stands for a flat one is flat too. `previous` holds this frame
                // as it was before.
                let mut pair = (CLEAR, CLEAR);
                for (&was, &is) in previous.iter().zip(px.iter()) {
                    if (was, is) != pair {
                        pair = (was, is);
                        if is[3] != 0 && was != is && flat.contains(&was) {
                            flat.insert(is);
                        }
                    }
                }
                // An empty image is not valid.
                let area = if area.width == 0 {
                    Area {
                        width: 1,
                        height: 1,
                        ..Area::default()
                    }
                } else {
                    area
                };
                let colors = own.as_deref().unwrap_or(&table);
                // Transparent, still pictures and flat colours are written exactly.
                let exact: Vec<bool> = colors
                    .iter()
                    .map(|c| !animated || c[3] == 0 || flat.contains(c))
                    .collect();
                let near = lzw::Near::new(colors.len(), |wanted, other| {
                    if exact[usize::from(wanted)] || other == 0 {
                        return None;
                    }
                    let (a, b) = (colors[usize::from(wanted)], colors[usize::from(other)]);
                    let off = distance(a, b);
                    (off <= LZW_TOLERANCE).then_some(off)
                });
                let index: HashMap<Pixel, u8> = colors.iter().copied().zip(0..=255).collect();
                let mut wanted = Vec::with_capacity(area.width * area.height);
                let (mut seen, mut seen_index) = (CLEAR, 0);
                for row in px
                    .chunks_exact(width.into())
                    .skip(area.top)
                    .take(area.height)
                {
                    for &p in &row[area.left..area.left + area.width] {
                        if p != seen {
                            seen = p;
                            seen_index = index.get(&p).copied().unwrap_or(0);
                        }
                        wanted.push(seen_index);
                    }
                }
                let mut indices = Vec::new();
                let data = lzw::compress(&wanted, &near, &mut indices);
                let rows = shown
                    .chunks_exact_mut(width.into())
                    .skip(area.top)
                    .zip(indices.chunks_exact(area.width));
                for (row, written) in rows {
                    for (s, &i) in row[area.left..].iter_mut().zip(written) {
                        if i != 0 {
                            *s = colors[usize::from(i)];
                        }
                    }
                }
                pending = Some(Pending {
                    indices,
                    data,
                    area,
                    delay,
                    own,
                });
            }
        }
        if !more {
            break;
        }
        img = clip.transformed(m)?;
        delay = hundredths(clip.delay);
        more = clip.advance()?;
    }
    if let Some(last) = pending {
        keep(last.into_frame(size, false))?;
    }

    // The shared table is complete only now, and it goes in the header.
    let mut out = Vec::new();
    let mut encoder =
        ::gif::Encoder::new(&mut out, width, height, &rgb_table(&table)).map_err(error)?;
    // v1 keeps the source's loop extension, or its absence: `Finite(0)` writes none.
    encoder.set_repeat(clip.repeat).map_err(error)?;
    for frame in &frames {
        encoder.write_lzw_pre_encoded_frame(frame).map_err(error)?;
    }
    encoder.into_inner().map_err(error)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::testing::{
        self, BLACK, BLUE, CLEAR, GREEN, RED, WHITE, animated_webp, animation, anmf, decoded,
        indexed_frame, near, quadrants, vp8l,
    };
    use super::*;
    use crate::types::Format;

    struct Seen {
        delays: Vec<u16>,
        canvases: Vec<RgbaImage>,
        repeat: Repeat,
    }

    impl Seen {
        /// The bottom right pixel of every frame.
        fn corners(&self) -> Vec<[u8; 4]> {
            let last = |c: &RgbaImage| c.get_pixel(c.width() - 1, c.height() - 1).0;
            self.canvases.iter().map(last).collect()
        }
    }

    fn play(gif: &[u8]) -> Seen {
        let mut clip = Clip::open(gif, MAX_CANVAS_PIXELS).expect("opens");
        let (mut delays, mut canvases) = (Vec::new(), Vec::new());
        loop {
            delays.push(clip.delay);
            canvases.push(clip.canvas.clone());
            if !clip.advance().expect("advances") {
                break;
            }
        }
        let delays = delays.into_iter().map(|ms| (ms / 10) as u16).collect();
        Seen {
            delays,
            canvases,
            repeat: clip.repeat,
        }
    }

    /// Frame durations in ms and the number of plays of an animated WebP.
    fn webp_chunks(out: &[u8]) -> (Vec<u32>, Option<u16>) {
        let (mut durations, mut plays) = (Vec::new(), None);
        let mut at = 12;
        while at + 8 <= out.len() {
            let len = u32::from_le_bytes([out[at + 4], out[at + 5], out[at + 6], out[at + 7]]);
            match &out[at..at + 4] {
                b"ANIM" => plays = Some(u16::from_le_bytes([out[at + 12], out[at + 13]])),
                b"ANMF" => durations.push(u32::from_le_bytes([
                    out[at + 20],
                    out[at + 21],
                    out[at + 22],
                    0,
                ])),
                _ => {}
            }
            at += 8 + len as usize + (len as usize & 1);
        }
        (durations, plays)
    }

    fn gif(source: &[u8], m: Modifiers) -> Vec<u8> {
        super::super::apply(source, &m, Format::Gif).expect("encodes")
    }

    fn width(width: u32) -> Modifiers {
        Modifiers {
            width: Some(width),
            ..Modifiers::default()
        }
    }

    #[test]
    fn every_disposal_method_and_partial_frames_compose() {
        let mut source = Vec::new();
        let palette = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];
        let mut encoder = ::gif::Encoder::new(&mut source, 4, 1, &palette).expect("header");
        use DisposalMethod::{Background, Keep, Previous};
        for frame in [
            indexed_frame((0, 0, 4, 1), &[1, 1, 1, 1], Keep),
            indexed_frame((1, 0, 2, 1), &[2, 0], Previous),
            indexed_frame((2, 0, 1, 1), &[3], Background),
            // Reaches past the canvas, and is clipped.
            indexed_frame((3, 0, 3, 1), &[2, 2, 2], Keep),
        ] {
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        let row = |c: &RgbaImage| c.pixels().map(|p| p.0).collect::<Vec<_>>();
        let seen: Vec<_> = play(&source).canvases.iter().map(row).collect();
        assert_eq!(
            seen,
            [
                [RED, RED, RED, RED],
                [RED, GREEN, RED, RED],
                [RED, RED, BLUE, RED],
                [RED, RED, CLEAR, GREEN],
            ]
        );
    }

    #[test]
    fn interlaced_and_short_frames_are_read() {
        let mut source = Vec::new();
        let palette = [0, 0, 0, 255, 0, 0, 0, 255, 0];
        let mut encoder = ::gif::Encoder::new(&mut source, 1, 8, &palette).expect("header");
        // Stored rows 0, 4, 2, 6, 1, 3, 5, 7; the data ends after four of them.
        let mut frame = indexed_frame((0, 0, 1, 8), &[1, 2, 1, 2], DisposalMethod::Keep);
        frame.interlaced = true;
        frame.make_lzw_pre_encoded();
        encoder.write_lzw_pre_encoded_frame(&frame).expect("frame");
        drop(encoder);
        let rows: Vec<_> = play(&source).canvases[0].pixels().map(|p| p.0).collect();
        assert_eq!(rows, [RED, CLEAR, RED, CLEAR, GREEN, CLEAR, GREEN, CLEAR]);
    }

    #[test]
    fn a_stream_that_stops_after_a_frame_ends_the_clip() {
        let src = animation(&[WHITE, BLACK, BLUE], &[5, 7, 9], Repeat::Infinite);
        for (cut, delays) in [(1, &[5, 7, 9][..]), (12, &[5, 7])] {
            let source = &src[..src.len() - cut];
            assert_eq!(play(source).delays, delays);
            for format in [Format::Gif, Format::Webp] {
                super::super::apply(source, &Modifiers::default(), format).expect("encodes");
            }
        }
    }

    #[test]
    fn an_empty_frame_only_adds_its_delay() {
        let mut source = Vec::new();
        let palette = [0, 0, 0, 255, 0, 0, 0, 255, 0];
        let mut encoder = ::gif::Encoder::new(&mut source, 2, 1, &palette).expect("header");
        for (width, height, colour, delay) in [(2, 1, 1, 5), (0, 0, 1, 7), (2, 1, 2, 9)] {
            let pixels = vec![colour; usize::from(width * height)];
            let mut frame = indexed_frame((0, 0, width, height), &pixels, DisposalMethod::Keep);
            frame.delay = delay;
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        assert_eq!(play(&gif(&source, Modifiers::default())).delays, [12, 9]);
    }

    #[test]
    fn webp_slows_delays_too_short_to_show_and_gif_keeps_them() {
        let src = animation(&[WHITE, BLACK, BLUE], &[0, 1, 2], Repeat::Infinite);
        assert_eq!(play(&gif(&src, Modifiers::default())).delays, [0, 1, 2]);
        let out = super::super::apply(&src, &Modifiers::default(), Format::Webp).expect("encodes");
        assert_eq!(webp_chunks(&out).0, [100, 100, 20]);
    }

    #[test]
    fn frame_count_and_canvas_are_limited() {
        let mut source = Vec::new();
        let mut encoder =
            ::gif::Encoder::new(&mut source, 1, 1, &[0, 0, 0, 255, 0, 0]).expect("header");
        for _ in 0..=MAX_ANIMATION_FRAMES {
            let frame = indexed_frame((0, 0, 1, 1), &[1], DisposalMethod::Keep);
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        let fails = |source: &[u8], m: &Modifiers, format| {
            super::super::apply(source, m, format)
                .expect_err("over a limit")
                .0
        };
        for format in [Format::Gif, Format::Webp] {
            assert!(fails(&source, &Modifiers::default(), format).contains("too many frames"));
            let mut huge = Vec::new();
            let mut encoder =
                ::gif::Encoder::new(&mut huge, 4001, 4000, &[0, 0, 0, 255, 0, 0]).expect("header");
            let frame = indexed_frame((0, 0, 1, 1), &[1], DisposalMethod::Keep);
            encoder.write_frame(&frame).expect("frame");
            encoder.write_frame(&frame).expect("frame");
            drop(encoder);
            assert!(fails(&huge, &Modifiers::default(), format).contains("canvas"));
            let small = animation(&[WHITE, BLACK], &[5, 5], Repeat::Infinite);
            let enlarged = Modifiers {
                scale: crate::types::Scale::Both,
                ..width(5000)
            };
            assert!(fails(&small, &enlarged, format).contains("canvas"));
        }
    }

    #[test]
    fn output_keeps_frames_delays_loop_count_and_transparency() {
        for repeat in [Repeat::Infinite, Repeat::Finite(3), Repeat::Finite(0)] {
            let src = animation(&[CLEAR, WHITE, BLACK], &[7, 7, 7], repeat);
            let seen = play(&gif(&src, width(8)));
            assert_eq!(seen.canvases[0].dimensions(), (8, 8));
            assert_eq!(seen.delays, [7, 7, 7]);
            assert_eq!(seen.repeat, repeat);
            let corners = seen.corners();
            assert_eq!(corners[0][3], 0);
            assert!(near(corners[1], WHITE, 2), "{corners:?}");
            assert!(near(corners[2], BLACK, 2), "{corners:?}");
        }
    }

    #[test]
    fn frames_that_change_nothing_extend_the_one_before() {
        let almost = [254, 254, 254, 255];
        let src = animation(
            &[WHITE, WHITE, almost, BLACK, BLACK, WHITE],
            &[5, 6, 7, 8, 9, 10],
            Repeat::Infinite,
        );
        let seen = play(&gif(&src, Modifiers::default()));
        assert_eq!(seen.delays, [18, 17, 10]);
        assert_eq!(seen.corners(), [WHITE, BLACK, WHITE]);

        // Browsers play delays under 20 ms slower, so those frames stay apart.
        let fast = animation(&[WHITE, WHITE, BLACK], &[1, 1, 1], Repeat::Infinite);
        let kept = play(&gif(&fast, Modifiers::default()));
        assert_eq!(kept.delays, [1, 1, 1]);
        assert_eq!(kept.corners(), [WHITE, WHITE, BLACK]);
    }

    #[test]
    fn small_steps_do_not_add_up_to_a_wrong_colour() {
        let fourths: Vec<_> = (0..40).map(|i| [i * 3, 0, 0, 255]).collect();
        let src = animation(&fourths, &[5; 40], Repeat::Infinite);
        let seen = play(&gif(&src, Modifiers::default()));
        let last = seen.corners().pop().expect("has frames");
        assert!(near(last, [117, 0, 0, 255], GIF_TOLERANCE), "{last:?}");
        assert_eq!(seen.delays.iter().sum::<u16>(), 200);
    }

    #[test]
    fn a_pixel_that_becomes_transparent_is_cleared_whatever_was_drawn_since() {
        let src = animation(
            &[WHITE, BLACK, CLEAR, CLEAR, WHITE],
            &[5; 5],
            Repeat::Infinite,
        );
        let seen = play(&gif(&src, Modifiers::default()));
        assert_eq!(seen.delays, [5, 5, 10, 5]);
        let corners = seen.corners();
        assert_eq!((corners[1], corners[3]), (BLACK, WHITE));
        assert_eq!(corners[2][3], 0);
    }

    #[test]
    fn rotate_flip_and_modulate_apply_to_every_frame() {
        let src = animation(&[WHITE, BLACK], &[7, 7], Repeat::Infinite);
        let m = Modifiers {
            rotate: Some(180),
            saturation: Some(0.0),
            ..Modifiers::default()
        };
        for canvas in play(&gif(&src, m)).canvases {
            // The red quadrant is now bottom right, as grey.
            let [r, g, b, _] = canvas.get_pixel(15, 15).0;
            assert!(r == g && g == b && r > 40, "{r} {g} {b}");
        }
    }

    #[test]
    fn a_frame_with_more_than_256_colours_is_quantised_close_to_the_source() {
        let src = RgbaImage::from_fn(64, 64, |x, y| {
            image::Rgba([x as u8 * 4, y as u8 * 4, 128, 255])
        });
        let out = decoded(&gif(&testing::png_of(&src), Modifiers::default()));
        let total: u64 = out
            .iter()
            .zip(src.iter())
            .map(|(a, b)| u64::from(a.abs_diff(*b)))
            .sum();
        assert!(total / (4096 * 4) < 6);
    }

    fn colors(img: &RgbaImage) -> usize {
        img.pixels().map(|p| p.0).collect::<HashSet<_>>().len()
    }

    #[test]
    fn a_grey_ramp_uses_the_whole_palette() {
        let src = RgbaImage::from_fn(256, 64, |x, _| {
            image::Rgba([x as u8, x as u8, x as u8, 255])
        });
        let out = decoded(&gif(&testing::png_of(&src), Modifiers::default()));
        assert!(colors(&out) >= 255, "{}", colors(&out));
        for (a, b) in out.pixels().zip(src.pixels()) {
            assert!(near(a.0, b.0, 1), "{a:?} {b:?}");
        }
    }

    /// Black, and 64 close shades on a few pixels each, as at the edges of a picture.
    fn speckled(shift: u8) -> RgbaImage {
        RgbaImage::from_fn(256, 256, |x, y| {
            let v = (x / 4) as u8 * 2 + shift;
            image::Rgba(if y == 0 {
                [100 + v / 2, 100 + v, 200, 255]
            } else {
                BLACK
            })
        })
    }

    #[test]
    fn up_to_255_colours_are_kept_exactly() {
        let src = speckled(0);
        assert_eq!(
            decoded(&gif(&testing::png_of(&src), Modifiers::default())),
            src
        );
    }

    #[test]
    fn a_later_frame_keeps_its_own_colours() {
        let mut source = Vec::new();
        let mut encoder = ::gif::Encoder::new(&mut source, 256, 256, &[]).expect("header");
        for shift in [0, 20] {
            let mut pixels = speckled(shift).into_raw();
            let frame = ::gif::Frame::from_rgba_speed(256, 256, &mut pixels, 1);
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        let seen = play(&gif(&source, Modifiers::default())).canvases;
        for (seen, want) in seen.iter().zip(play(&source).canvases) {
            for (s, w) in seen.pixels().zip(want.pixels()) {
                // The black is flat, and stays.
                let most = if w.0 == BLACK { 0 } else { THIN };
                assert!(near(s.0, w.0, most), "{s:?} {w:?}");
            }
        }
    }

    /// A GIF of two full frames, each with its own palette.
    fn two_frames(side: u32, pixel: impl Fn(u8, u32, u32) -> [u8; 3]) -> Vec<u8> {
        let mut source = Vec::new();
        let size = side as u16;
        let mut encoder = ::gif::Encoder::new(&mut source, size, size, &[]).expect("header");
        for i in 0..2 {
            let img = RgbaImage::from_fn(side, side, |x, y| {
                let [r, g, b] = pixel(i, x, y);
                image::Rgba([r, g, b, 255])
            });
            let mut pixels = img.into_raw();
            let frame = ::gif::Frame::from_rgba_speed(size, size, &mut pixels, 1);
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        source
    }

    #[test]
    fn frames_with_too_many_colours_share_the_table_when_it_is_close() {
        // Enlarged, so that each frame has more colours than a palette holds.
        let source = two_frames(64, |i, x, y| {
            [100 + x as u8 / 2 + i * 4, 100 + y as u8 / 2, 128]
        });
        let m = Modifiers {
            scale: crate::types::Scale::Both,
            ..width(200)
        };
        let out = gif(&source, m);
        let mut decoder = DecodeOptions::new().read_info(&out[..]).expect("reads");
        while let Some(frame) = decoder.read_next_frame().expect("frame") {
            assert!(frame.palette.is_none());
        }
    }

    #[test]
    fn a_later_smooth_frame_is_not_banded_by_a_sparse_table() {
        // 64 colours 16 apart, then a smooth gradient never further than that from them.
        let source = two_frames(64, |i, x, y| {
            let (x, y) = (x as u8, y as u8);
            if i == 0 {
                [x / 8 * 16, y / 8 * 16, 136]
            } else {
                [x * 2, y * 2, 128]
            }
        });
        let seen = play(&gif(&source, Modifiers::default()));
        let kept = colors(&seen.canvases[1]);
        // Far more than the 64 of the table.
        assert!(kept >= 160, "{kept}");
    }

    #[test]
    fn animated_webp_output_is_capped() {
        // Noise, so that every frame costs about its size.
        let mut seed = 1u32;
        let mut source = Vec::new();
        let mut encoder = ::gif::Encoder::new(&mut source, 64, 64, &[]).expect("header");
        for _ in 0..8 {
            let mut pixels: Vec<u8> = (0..64 * 64 * 4)
                .map(|i| {
                    seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                    if i % 4 == 3 { 255 } else { (seed >> 16) as u8 }
                })
                .collect();
            let frame = ::gif::Frame::from_rgba_speed(64, 64, &mut pixels, 30);
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        let m = Modifiers {
            quality: Some(100),
            ..Modifiers::default()
        };
        let out = to_webp_within(&source, &m, 4096, MAX_WEBP_BYTES).expect("under the cap");
        let err = to_webp_within(&source, &m, 4096, out.len() / 2).expect_err("over the cap");
        assert!(err.0.contains("too large"), "{}", err.0);
        // The exact size counts, not the worst case.
        to_webp_within(&source, &m, 4096, out.len() * 2).expect("fits");
    }

    /// Frames charged at their worst case are never corrected, so only a few may be.
    #[test]
    fn animated_webp_output_near_the_cap_is_not_refused() {
        let mut seed = 1u32;
        let mut source = Vec::new();
        let mut encoder = ::gif::Encoder::new(&mut source, 64, 64, &[]).expect("header");
        for _ in 0..100 {
            let mut pixels: Vec<u8> = (0..64 * 64 * 4)
                .map(|i| {
                    seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                    if i % 4 == 3 { 255 } else { (seed >> 16) as u8 }
                })
                .collect();
            let frame = ::gif::Frame::from_rgba_speed(64, 64, &mut pixels, 30);
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        let m = Modifiers::default();
        let out = to_webp_within(&source, &m, 4096, MAX_WEBP_BYTES).expect("under the cap");
        to_webp_within(&source, &m, 4096, out.len() * 13 / 10).expect("fits");
    }

    #[test]
    fn the_weight_covers_what_is_held() {
        // Animated WebP of noise measured 51 bytes per pixel, and "previous" disposal adds 4.
        assert!(weight(MAX_CANVAS_PIXELS) >= 55 * MAX_CANVAS_PIXELS + 2 * MAX_WEBP_BYTES as u64);
    }

    #[test]
    fn flat_areas_keep_their_colour_next_to_many_shades_and_a_lot_of_black() {
        let cream = [200, 220, 238, 255];
        // Black everywhere but a flat patch and a gradient of more than 256 colours.
        let src = RgbaImage::from_fn(64, 64, |x, y| {
            let i = y * 64 + x;
            image::Rgba(match i {
                0..512 => cream,
                512..1024 => [((i - 512) % 200) as u8, ((i - 512) / 2) as u8, 0, 255],
                _ => BLACK,
            })
        });
        let out = decoded(&gif(&testing::png_of(&src), Modifiers::default()));
        assert_eq!(out.get_pixel(5, 5).0, cream);
        assert_eq!(out.get_pixel(5, 60).0, BLACK);
    }

    #[test]
    fn animated_webp_keeps_frames_delays_and_plays() {
        for (repeat, plays) in [
            (Repeat::Infinite, 0),
            (Repeat::Finite(3), 4),
            (Repeat::Finite(0), 1),
        ] {
            let src = animation(&[CLEAR, WHITE, BLACK], &[7, 7, 7], repeat);
            let out = super::super::apply(&src, &width(8), Format::Webp).expect("encodes");
            let (durations, seen_plays) = webp_chunks(&out);
            assert_eq!(durations, [70, 70, 70]);
            assert_eq!(seen_plays, Some(plays));
        }
    }

    /// Each frame of an animation, whatever its format, and how long it shows.
    fn frames(source: &[u8]) -> Vec<(u32, RgbaImage)> {
        let mut clip = Clip::open(source, MAX_CANVAS_PIXELS).expect("opens");
        let mut all = Vec::new();
        loop {
            all.push((clip.delay, clip.canvas.clone()));
            if !clip.advance().expect("advances") {
                return all;
            }
        }
    }

    /// Three lossless frames of 16x16: quadrants with a white, black and blue corner.
    fn webp_clip(plays: u16, durations: [u32; 3]) -> Vec<u8> {
        let frames: Vec<_> = [WHITE, BLACK, BLUE]
            .into_iter()
            .zip(durations)
            .map(|(fourth, duration)| {
                let img = vp8l(&quadrants(16, 16, fourth));
                anmf((0, 0, 16, 16), duration, false, false, &img)
            })
            .collect();
        animated_webp((16, 16), plays, &frames)
    }

    #[test]
    fn an_animated_webp_keeps_frames_durations_and_plays() {
        for plays in [0, 1, 3] {
            let source = webp_clip(plays, [70, 35, 1001]);
            let out = super::super::apply(&source, &width(8), Format::Webp).expect("encodes");
            assert_eq!(webp_chunks(&out), (vec![70, 35, 1001], Some(plays)));
            let corner = |(_, img): (u32, RgbaImage)| img.get_pixel(6, 6).0;
            let corners: Vec<_> = frames(&out).into_iter().map(corner).collect();
            for (got, want) in corners.into_iter().zip([WHITE, BLACK, BLUE]) {
                assert!(near(got, want, 12), "{got:?} {want:?}");
            }
        }
    }

    /// GIF counts in hundredths: what rounding leaves over is carried to the next frame.
    #[test]
    fn a_gif_of_an_animated_webp_keeps_the_total_duration() {
        let source = webp_clip(3, [15, 15, 15]);
        let seen = play(&gif(&source, Modifiers::default()));
        assert_eq!(seen.delays, [2, 1, 2]);
        assert_eq!(seen.repeat, Repeat::Finite(2));
    }

    #[test]
    fn webp_frames_compose_at_their_offsets_with_each_flag() {
        let solid = |w, h, color| RgbaImage::from_pixel(w, h, image::Rgba(color));
        let mut dot = solid(6, 4, CLEAR);
        dot.put_pixel(5, 3, image::Rgba(BLUE));
        let mut corner = solid(2, 2, BLUE);
        corner.put_pixel(0, 0, image::Rgba(CLEAR));
        let mut hole = solid(2, 2, WHITE);
        hole.put_pixel(1, 1, image::Rgba(CLEAR));
        let source = animated_webp(
            (6, 4),
            0,
            &[
                anmf((0, 0, 6, 4), 10, false, false, &vp8l(&solid(6, 4, RED))),
                // Disposed of: its square is cleared before the next frame.
                anmf((2, 0, 2, 2), 10, true, true, &vp8l(&solid(2, 2, GREEN))),
                // Blended: what is transparent shows the canvas. Disposed of too.
                anmf((0, 2, 2, 2), 10, true, true, &vp8l(&corner)),
                // As large as the canvas, after a smaller disposed frame: only that one's square
                // is cleared, and the rest shows through.
                anmf((0, 0, 6, 4), 10, true, false, &vp8l(&dot)),
                // Not blended: transparency replaces the canvas.
                anmf((4, 0, 2, 2), 10, false, false, &vp8l(&hole)),
            ],
        );
        // One letter a pixel.
        let rows = |img: &RgbaImage| -> Vec<String> {
            img.rows()
                .map(|row| {
                    row.map(|p| match p.0 {
                        RED => 'r',
                        GREEN => 'g',
                        BLUE => 'b',
                        WHITE => 'w',
                        CLEAR => '.',
                        _ => '?',
                    })
                    .collect()
                })
                .collect()
        };
        let seen: Vec<_> = frames(&source).iter().map(|(_, img)| rows(img)).collect();
        assert_eq!(
            seen,
            [
                ["rrrrrr", "rrrrrr", "rrrrrr", "rrrrrr"],
                ["rrggrr", "rrggrr", "rrrrrr", "rrrrrr"],
                ["rr..rr", "rr..rr", "rbrrrr", "bbrrrr"],
                ["rr..rr", "rr..rr", "..rrrr", "..rrrb"],
                ["rr..ww", "rr..w.", "..rrrr", "..rrrb"],
            ]
        );
    }

    #[test]
    fn an_animated_webp_in_display_p3_is_converted_like_a_still() {
        let profile = moxcms::ColorProfile::new_display_p3()
            .encode()
            .expect("encodes");
        // The stored P3 values of the sRGB colour (200, 100, 50).
        let stored = RgbaImage::from_pixel(4, 4, image::Rgba([187, 106, 63, 255]));
        let frame = anmf((0, 0, 4, 4), 100, false, false, &vp8l(&stored));
        let chunks = [testing::riff(b"ICCP", &profile), frame.clone(), frame];
        let source = animated_webp((4, 4), 0, &chunks);
        let got = play(&gif(&source, Modifiers::default())).corners()[0];
        assert!(near(got, [200, 100, 50, 255], 3), "{got:?}");
    }

    /// The formats that cannot move get the first frame.
    #[test]
    fn an_animated_webp_gives_a_still_picture_where_it_must() {
        let source = webp_clip(0, [10, 20, 30]);
        for format in [Format::Jpeg, Format::Png] {
            let out = super::super::apply(&source, &Modifiers::default(), format).expect("encodes");
            assert!(
                near(decoded(&out).get_pixel(13, 13).0, WHITE, 8),
                "{format:?}"
            );
        }
    }

    /// Lossy frames with transparency come in two chunks.
    #[test]
    fn a_lossy_webp_frame_with_alpha_is_read() {
        let mut random = noise();
        let img = RgbaImage::from_fn(32, 32, |x, _| {
            let mut shade = || 100 + random(100);
            image::Rgba(if x < 16 {
                [shade(), shade(), shade(), 255]
            } else {
                CLEAR
            })
        });
        let still = webp::encode(&img, 90).expect("encodes");
        assert_eq!(&still[12..16], b"VP8X");
        // Past the RIFF header and the extended one: ALPH and VP8.
        let frame = anmf((0, 0, 32, 32), 10, false, false, &still[30..]);
        let source = animated_webp((32, 32), 0, &[frame]);
        let got = &frames(&source)[0].1;
        assert!(got.get_pixel(4, 4).0[3] == 255 && got.get_pixel(28, 4).0[3] == 0);
    }

    #[test]
    fn a_damaged_webp_frame_ends_the_clip() {
        let whole = webp_clip(0, [10, 20, 30]);
        let mut garbled = whole.clone();
        // The signature of the third frame's bitstream.
        let at = garbled
            .windows(4)
            .rposition(|w| w == b"VP8L")
            .expect("has frames");
        garbled[at + 8] = 0;
        for source in [&whole[..whole.len() - 5], &garbled] {
            let durations: Vec<_> = frames(source).iter().map(|&(d, _)| d).collect();
            assert_eq!(durations, [10, 20]);
            for format in [Format::Gif, Format::Webp] {
                super::super::apply(source, &Modifiers::default(), format).expect("encodes");
            }
        }
    }

    #[test]
    fn an_animated_webp_of_one_frame_gives_a_still() {
        let img = vp8l(&quadrants(8, 8, WHITE));
        let source = animated_webp((8, 8), 0, &[anmf((0, 0, 8, 8), 10, false, false, &img)]);
        let out =
            super::super::apply(&source, &Modifiers::default(), Format::Webp).expect("encodes");
        assert_eq!(webp_chunks(&out).0, [0u32; 0]);
        assert_eq!(decoded(&out).dimensions(), (8, 8));
    }

    #[test]
    fn an_animated_webp_is_limited_in_canvas_and_frames() {
        let img = vp8l(&quadrants(1, 1, WHITE));
        let one = anmf((0, 0, 1, 1), 10, false, false, &img);
        let many = vec![one.clone(); MAX_ANIMATION_FRAMES as usize + 1];
        let cases = [
            (animated_webp((1, 1), 0, &many), "too many frames"),
            (
                animated_webp((4001, 4000), 0, &[one.clone(), one.clone()]),
                "canvas",
            ),
        ];
        let fails = |source: &[u8], format| {
            super::super::apply(source, &Modifiers::default(), format)
                .expect_err("refused")
                .0
        };
        for (source, message) in cases {
            for format in [Format::Gif, Format::Webp] {
                let error = fails(&source, format);
                assert!(error.contains(message), "{message}: {error}");
            }
        }
        // A frame that reaches past the canvas is not one. For WebP output the file then does
        // not count as animated, and the still decoder refuses it.
        let outside = anmf((2, 0, 1, 1), 10, false, false, &img);
        let source = animated_webp((1, 1), 0, &[outside, one]);
        assert!(fails(&source, Format::Gif).contains("canvas"));
        fails(&source, Format::Webp);
    }

    #[test]
    fn one_frame_is_not_animated() {
        let still = gif(
            &testing::png_of(&quadrants(8, 8, WHITE)),
            Modifiers::default(),
        );
        assert!(!is_animated(&still));
        assert!(is_animated(&animation(
            &[WHITE, BLACK],
            &[7, 7],
            Repeat::Finite(0)
        )));
    }

    #[test]
    fn too_many_animation_pixels_are_rejected() {
        let mut clip = Clip::open(
            &animation(&[WHITE, BLACK], &[7, 7], Repeat::Infinite),
            MAX_CANVAS_PIXELS,
        )
        .map(|mut clip| {
            clip.budget = 100;
            clip.transformed(&Modifiers::default()).map(|_| ())
        })
        .expect("opens");
        assert!(clip.as_mut().is_err());
    }

    /// Every source frame, resized, beside what the GIF shows when that frame starts.
    fn against_source(source: &[u8], out: &[u8]) -> Vec<(RgbaImage, RgbaImage)> {
        let mut clip = Clip::open(source, MAX_CANVAS_PIXELS).expect("opens");
        let seen = play(out);
        let (mut at, mut pairs) = (0, Vec::new());
        let (mut shown, mut until) = (0, u32::from(seen.delays[0]));
        loop {
            let mut want = clip.transformed(&Modifiers::default()).expect("frame");
            snap_alpha(want.as_chunks_mut::<4>().0);
            while at >= until && shown + 1 < seen.canvases.len() {
                shown += 1;
                until += u32::from(seen.delays[shown]);
            }
            pairs.push((want, seen.canvases[shown].clone()));
            at += clip.delay / 10;
            if !clip.advance().expect("advances") {
                return pairs;
            }
        }
    }

    /// An opaque-or-clear GIF of full frames, 50 ms each, each with its own palette.
    fn clip_of(frames: &[RgbaImage]) -> Vec<u8> {
        let (w, h) = (frames[0].width() as u16, frames[0].height() as u16);
        let mut out = Vec::new();
        let mut encoder = ::gif::Encoder::new(&mut out, w, h, &[]).expect("header");
        for img in frames {
            let mut pixels = img.clone().into_raw();
            let mut frame = ::gif::Frame::from_rgba_speed(w, h, &mut pixels, 1);
            frame.delay = 5;
            frame.dispose = DisposalMethod::Background;
            encoder.write_frame(&frame).expect("frame");
        }
        drop(encoder);
        out
    }

    /// The same values on every run.
    fn noise() -> impl FnMut(u32) -> u8 {
        let mut seed = 1u32;
        move |below| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            ((seed >> 16) % below) as u8
        }
    }

    fn assert_close(source: &[u8], flat: &[Pixel]) {
        let out = gif(source, Modifiers::default());
        for (i, (want, seen)) in against_source(source, &out).iter().enumerate() {
            for (w, s) in want.pixels().zip(seen.pixels()) {
                assert_eq!(w[3], s[3], "frame {i}: {w:?} {s:?}");
                let most = if flat.contains(&w.0) { 1 } else { 8 };
                assert!(w[3] == 0 || near(w.0, s.0, most), "frame {i}: {w:?} {s:?}");
            }
        }
    }

    #[test]
    fn every_pixel_stays_close_to_its_frame() {
        let gradient: Vec<_> = (0..6)
            .map(|i| {
                RgbaImage::from_fn(256, 256, |x, y| {
                    image::Rgba([100 + x as u8 / 4 + i * 2, 60 + y as u8 / 4, 128, 255])
                })
            })
            .collect();
        assert_close(&clip_of(&gradient), &[]);

        let mut random = noise();
        let noisy: Vec<_> = (0..5)
            .map(|_| {
                RgbaImage::from_fn(128, 128, |_, _| {
                    image::Rgba([120 + random(13), 120 + random(13), 120 + random(13), 255])
                })
            })
            .collect();
        assert_close(&clip_of(&noisy), &[]);

        // Flat areas next to shades one to three levels away, and holes that move.
        let flat = [[200, 200, 200, 255], [90, 40, 20, 255]];
        let holes: Vec<_> = (0..6u32)
            .map(|i| {
                RgbaImage::from_fn(64, 64, |x, y| {
                    let shade = ((x + y) % 3) as u8 + 1;
                    image::Rgba(match (x, y) {
                        _ if x / 16 == i % 4 && y < 16 => CLEAR,
                        (_, 16..40) => flat[0],
                        (_, 40..56) => flat[1],
                        (0..8, _) => [200 + shade, 200, 200 - shade, 255],
                        _ => [i as u8 * 20, 100, 100, 255],
                    })
                })
            })
            .collect();
        assert_close(&clip_of(&holes), &flat);
    }

    /// Steps of three levels, which the tolerance alone would swallow one by one.
    #[test]
    fn a_fade_from_nothing_ends_visible() {
        let logo = [30, 60, 90, 255];
        let frames: Vec<_> = (0..64u32)
            .map(|i| {
                let mix = |to: u8| (255 - (255 - u32::from(to)) * i / 63) as u8;
                RgbaImage::from_fn(64, 64, |x, y| {
                    image::Rgba(if (16..48).contains(&x) && (16..48).contains(&y) {
                        [mix(logo[0]), mix(logo[1]), mix(logo[2]), 255]
                    } else {
                        WHITE
                    })
                })
            })
            .collect();
        let source = clip_of(&frames);
        assert_close(&source, &[]);
        let last = play(&gif(&source, Modifiers::default()))
            .canvases
            .pop()
            .expect("frames");
        assert!(
            near(last.get_pixel(32, 32).0, logo, 4),
            "{:?}",
            last.get_pixel(32, 32)
        );
        assert!(near(last.get_pixel(2, 2).0, WHITE, 1));
    }

    /// libwebp takes a step this small for no change, and compares with the frame before. A
    /// corner of noise keeps it from skipping whole frames, which would let the steps add up, and
    /// has too many colours for a frame without loss.
    #[test]
    fn a_slow_fade_ends_visible_in_webp() {
        use image::AnimationDecoder;

        let logo = [30, 60, 90, 255];
        let mut random = noise();
        let frames: Vec<_> = (0..64u32)
            .map(|i| {
                let mix = |to: u8| (255 - (255 - u32::from(to)) * i / 63) as u8;
                RgbaImage::from_fn(64, 64, |x, y| {
                    image::Rgba(if (16..48).contains(&x) && (16..48).contains(&y) {
                        [mix(logo[0]), mix(logo[1]), mix(logo[2]), 255]
                    } else if x < 16 && y < 16 {
                        let mut shade = || random(256);
                        [shade(), shade(), shade(), 255]
                    } else {
                        WHITE
                    })
                })
            })
            .collect();
        let source = clip_of(&frames);
        let out =
            super::super::apply(&source, &Modifiers::default(), Format::Webp).expect("encodes");
        assert_eq!(webp_chunks(&out).0.iter().sum::<u32>(), 64 * 50);
        let decoder =
            image::codecs::webp::WebPDecoder::new(std::io::Cursor::new(out)).expect("reads");
        let last = decoder
            .into_frames()
            .last()
            .expect("frames")
            .expect("decodes");
        let got = last.buffer().get_pixel(32, 32).0;
        // libwebp's limit at quality 80, and what lossy WebP costs on an edge.
        assert!(near(got, logo, 12), "{got:?}");
    }

    /// libwebp draws a lossy frame over the one before unless that would spoil a pixel, and then
    /// draws an unchanged shadow over itself.
    #[test]
    fn a_still_shadow_keeps_its_alpha_in_webp() {
        let mut random = noise();
        let frames: Vec<_> = (0..12)
            .map(|_| {
                let img = RgbaImage::from_fn(96, 32, |x, _| {
                    let mut shade = || 100 + random(100);
                    image::Rgba(if (32..64).contains(&x) {
                        [0, 0, 0, 90]
                    } else {
                        [shade(), shade(), shade(), 255]
                    })
                });
                anmf((0, 0, 96, 32), 100, false, false, &vp8l(&img))
            })
            .collect();
        let source = animated_webp((96, 32), 0, &frames);
        let out =
            super::super::apply(&source, &Modifiers::default(), Format::Webp).expect("encodes");
        let seen = self::frames(&out);
        assert_eq!(seen.len(), 12);
        for (i, (_, img)) in seen.iter().enumerate() {
            let shadow = (32..64).flat_map(|x| (0..32).map(move |y| img.get_pixel(x, y).0[3]));
            let (low, high) = shadow.fold((255, 0), |(low, high), a| (a.min(low), a.max(high)));
            assert!(low >= 89 && high <= 91, "frame {i}: {low}..{high}");
        }
    }

    /// Flat graphics are smaller and sharper without loss.
    #[test]
    fn animated_webp_compresses_flat_frames_without_loss() {
        let source = animation(&[WHITE, BLACK], &[7, 7], Repeat::Infinite);
        let out =
            super::super::apply(&source, &Modifiers::default(), Format::Webp).expect("encodes");
        assert!(out.windows(4).any(|w| w == b"VP8L"));
        assert!(!out.windows(4).any(|w| w == b"VP8 "));
    }

    #[test]
    fn short_webp_delays_pass_unchanged_to_webp() {
        let source = webp_clip(0, [10, 5, 1]);
        let out =
            super::super::apply(&source, &Modifiers::default(), Format::Webp).expect("encodes");
        assert_eq!(webp_chunks(&out).0, [10, 5, 1]);
    }

    /// A GIF frame holds 655.35 s at most: the next one takes the rest.
    #[test]
    fn a_delay_too_long_for_a_gif_frame_passes_to_the_next() {
        let source = webp_clip(0, [700_000, 10, 10]);
        let seen = play(&gif(&source, Modifiers::default()));
        assert_eq!(seen.delays, [u16::MAX, 4466, 1]);
    }

    #[test]
    fn webp_frames_count_against_the_pixel_budget() {
        let source = webp_clip(0, [10, 20, 30]);
        let mut clip = Clip::open(&source, MAX_CANVAS_PIXELS).expect("opens");
        clip.budget = 16 * 16 - 1;
        let error = clip.advance().expect_err("over the budget").0;
        assert!(error.contains("too large"), "{error}");
    }

    /// A colour first thinned on a few pixels is sent again once it covers a flat area.
    #[test]
    fn a_colour_that_grows_flat_is_sent_exactly() {
        let frame = |side: u32| {
            RgbaImage::from_fn(256, 256, |x, y| {
                let v = if x < side && y < side { 204 } else { 200 };
                image::Rgba([v, v, v, 255])
            })
        };
        let seen = play(&gif(&clip_of(&[frame(6), frame(64)]), Modifiers::default()));
        let got = seen.canvases[1].get_pixel(3, 3).0;
        assert!(near(got, [204, 204, 204, 255], 1), "{got:?}");
    }

    #[test]
    fn a_gif_without_width_or_height_is_refused() {
        for (w, h) in [(0, 16), (16, 0)] {
            let mut source = Vec::new();
            let palette = [0, 0, 0, 255, 255, 255];
            let mut encoder = ::gif::Encoder::new(&mut source, w, h, &palette).expect("header");
            for color in [0, 1] {
                let frame = indexed_frame((0, 0, 1, 1), &[color], DisposalMethod::Keep);
                encoder.write_frame(&frame).expect("frame");
            }
            drop(encoder);
            // Enlarging from one side divides by the other.
            let wider = Modifiers {
                scale: crate::types::Scale::Both,
                ..width(10)
            };
            let taller = Modifiers {
                width: None,
                height: Some(10),
                ..wider.clone()
            };
            for m in [Modifiers::default(), wider, taller] {
                for format in [Format::Gif, Format::Webp, Format::Png] {
                    assert!(super::super::apply(&source, &m, format).is_err());
                }
            }
        }
    }

    /// Specks too rare to be flat, each within four levels of the colour around them.
    #[test]
    fn nearly_the_same_colors_pack_as_one() {
        let mut random = noise();
        let frames: Vec<_> = (0..2)
            .map(|_| {
                RgbaImage::from_fn(256, 256, |_, _| {
                    let speck = random(8) == 0;
                    let mut shade = || if speck { 120 + random(5) } else { 122 };
                    image::Rgba([shade(), shade(), shade(), 255])
                })
            })
            .collect();
        let out = gif(&clip_of(&frames), Modifiers::default());
        assert!(out.len() < 2000, "{}", out.len());
    }

    #[test]
    #[ignore]
    fn sizes() {
        for e in std::fs::read_dir("/gifs").expect("dir") {
            let path = e.expect("e").path();
            let src = std::fs::read(&path).expect("read");
            let (w, _) = canvas(&src).expect("gif");
            for (label, m) in [("same", Modifiers::default()), ("half", width(w / 2))] {
                for f in [Format::Gif, Format::Webp] {
                    let out = super::super::apply(&src, &m, f).expect("encodes");
                    println!("SIZE {} {label} {f:?} {}", path.display(), out.len());
                }
            }
        }
    }
}
