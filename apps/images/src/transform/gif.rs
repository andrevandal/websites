//! Animated output (GIF or WebP), matching v1's `sharp` path, which sizes, orders and modulates
//! differently from the still path: resize, flip, rotate, then modulate in LCh.

use std::collections::{HashMap, HashSet};
use std::num::NonZeroU64;

use ::gif::{ColorOutput, DecodeOptions, Decoder, DisposalMethod, Frame, MemoryLimit, Repeat};
use image::RgbaImage;

use super::{TransformError, color, error, still, webp};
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
/// WebP viewers treat delays this short (centiseconds) as unset, so sharp writes `SLOW_DELAY`.
const TOO_SHORT_DELAY: u16 = 1;
const SLOW_DELAY: u16 = 10;
/// How far a colour channel may be from the wanted value before the pixel is sent again.
const GIF_TOLERANCE: u8 = 3;
/// The same for a colour and the one that replaces it from the shared table.
const PALETTE_TOLERANCE: u8 = 12;
/// A colour a frame draws on at least one in this many pixels of the canvas is kept nearly exact.
const FLAT_SHARE: u64 = 400;
/// Colours that differ by fewer steps than this, of 32 per channel, may share a palette entry.
const MIN_SPREAD: u32 = 2;

type Pixel = [u8; 4];
const CLEAR: Pixel = [0; 4];

/// A frame this large costs little, whatever the canvas.
const SMALL_FRAME_PIXELS: u64 = 1 << 20;

/// The canvas of a GIF; None for anything else.
pub(super) fn canvas(source: &[u8]) -> Option<(u32, u32)> {
    let gif = source.starts_with(b"GIF8").then(|| open(source).ok())??;
    Some((gif.width().into(), gif.height().into()))
}

/// The pixels an animation is weighed by and held to: the larger of canvas and output. More than
/// the canvas limit is refused, so it is never held.
pub(super) fn held((w, h): (u32, u32), (ow, oh): (u64, u64)) -> u64 {
    let canvas = u64::from(w) * u64::from(h);
    canvas.max(ow.saturating_mul(oh)).min(MAX_CANVAS_PIXELS)
}

/// Canvas, output and encoder state together, as measured.
pub(super) fn weight(pixels: u64) -> u64 {
    pixels * 24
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

/// A source seen as timed frames: a GIF's composed canvases, or one still image.
struct Clip<'a> {
    gif: Option<Decoder<&'a [u8]>>,
    canvas: RgbaImage,
    /// Centiseconds.
    delay: u16,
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
        let (gif, canvas) = if source.starts_with(b"GIF8") {
            let gif = open(source)?;
            let (w, h) = (u32::from(gif.width()), u32::from(gif.height()));
            check_canvas(w.into(), h.into())?;
            (Some(gif), RgbaImage::new(w, h))
        } else {
            let img = still::decode_oriented(source)?;
            check_canvas(img.width().into(), img.height().into())?;
            (None, img)
        };
        if u64::from(canvas.width()) * u64::from(canvas.height()) > weighed {
            return Err(error("animation canvas is larger than what was weighed"));
        }
        let mut clip = Self {
            weighed,
            gif,
            canvas,
            delay: 0,
            repeat: Repeat::Finite(0),
            disposal: Disposal {
                method: DisposalMethod::Keep,
                area: [0; 4],
            },
            saved: Vec::new(),
            frame: Vec::new(),
            budget: MAX_ANIMATION_PIXELS,
            frames: 0,
        };
        if clip.gif.is_none() {
            clip.spend(clip.canvas.dimensions())?;
        } else if !clip.advance()? {
            return Err(error("GIF has no image"));
        }
        if let Some(gif) = &clip.gif {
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
        let Some(gif) = &mut self.gif else {
            return Ok(false);
        };
        let (width, height) = (self.canvas.width() as usize, self.canvas.height() as usize);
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
        if self.frames == MAX_ANIMATION_FRAMES {
            return Err(error("animation has too many frames"));
        }
        self.frames += 1;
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
        self.delay = delay;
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
        let img = still::resize(&self.canvas, size, m.filter.as_deref())?
            .unwrap_or_else(|| self.canvas.clone());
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

pub(super) fn to_webp(
    source: &[u8],
    m: &Modifiers,
    weighed: u64,
) -> Result<Vec<u8>, TransformError> {
    let mut clip = Clip::open(source, weighed)?;
    let quality = m.quality.unwrap_or(80).clamp(1, 100);
    let mut img = clip.transformed(m)?;
    // GIF repeats `n` more times after the first play; WebP counts plays. 0 is forever in both.
    let plays = match clip.repeat {
        Repeat::Infinite => 0,
        Repeat::Finite(n) => n.min(65_534) + 1,
    };
    let mut animation = webp::Animation::new(img.dimensions(), plays)?;
    let mut timestamp = 0i32;
    loop {
        animation.add(&img, timestamp, quality)?;
        let delay = if clip.delay <= TOO_SHORT_DELAY {
            SLOW_DELAY
        } else {
            clip.delay
        };
        timestamp = timestamp.saturating_add(i32::from(delay) * 10);
        if !clip.advance()? {
            break;
        }
        img = clip.transformed(m)?;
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

/// A frame held back until the next one tells how long it stays and whether it must be cleared.
struct Pending {
    /// The whole canvas, transparent where nothing changes.
    pixels: Vec<u8>,
    area: Area,
    /// Centiseconds.
    delay: u16,
    /// Its colours, when they are not in the shared table.
    own: Option<Vec<Pixel>>,
}

impl Pending {
    /// Compresses the frame. `clear` empties the canvas before the next one.
    fn encode(self, (width, height): (u16, u16), shared: &[Pixel], clear: bool) -> Frame<'static> {
        // Clearing has to reach the whole canvas, and an empty image is not valid.
        let area = if clear {
            Area {
                left: 0,
                top: 0,
                width: width.into(),
                height: height.into(),
            }
        } else if self.area.width == 0 {
            Area {
                width: 1,
                height: 1,
                ..Area::default()
            }
        } else {
            self.area
        };
        let table = self.own.as_deref().unwrap_or(shared);
        let index: HashMap<Pixel, u8> = table.iter().copied().zip(0..=255).collect();
        let pixels = self.pixels.as_chunks::<4>().0;
        let mut indices = Vec::with_capacity(area.width * area.height);
        let (mut last, mut last_index) = (CLEAR, 0);
        for row in area.top..area.top + area.height {
            let start = row * usize::from(width) + area.left;
            for &px in &pixels[start..start + area.width] {
                if px != last {
                    last = px;
                    last_index = index.get(&px).copied().unwrap_or(0);
                }
                indices.push(last_index);
            }
        }
        let mut frame = Frame {
            delay: self.delay,
            dispose: if clear {
                DisposalMethod::Background
            } else {
                DisposalMethod::Keep
            },
            transparent: Some(0),
            left: area.left as u16,
            top: area.top as u16,
            width: area.width as u16,
            height: area.height as u16,
            palette: self.own.as_deref().map(rgb_table),
            buffer: indices.into(),
            ..Frame::default()
        };
        frame.make_lzw_pre_encoded();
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
/// viewer sees, so the tolerance cannot add up over frames.
fn drop_unchanged(px: &mut [Pixel], previous: &[Pixel], shown: &[Pixel], width: usize) -> Area {
    let (mut left, mut right, mut top, mut bottom) = (width, 0, usize::MAX, 0);
    for (y, row) in px.chunks_exact_mut(width).enumerate() {
        for (x, p) in row.iter_mut().enumerate() {
            let at = y * width + x;
            if *p == previous[at] || distance(*p, shown[at]) <= GIF_TOLERANCE {
                *p = CLEAR;
                continue;
            }
            left = left.min(x);
            right = right.max(x + 1);
            top = top.min(y);
            bottom = y + 1;
        }
    }
    if right == 0 {
        return Area::default();
    }
    Area {
        left,
        top,
        width: right - left,
        height: bottom - top,
    }
}

/// Draws the opaque pixels of `px` on `shown`.
fn draw_over(px: &[Pixel], shown: &mut [Pixel]) {
    for (s, &p) in shown.iter_mut().zip(px) {
        if p[3] != 0 {
            *s = p;
        }
    }
}

/// A colour's cell in the 32x32x32 cube.
fn bin_of(p: Pixel) -> u16 {
    (u16::from(p[0] >> 3) << 10) | (u16::from(p[1] >> 3) << 5) | u16::from(p[2] >> 3)
}

fn level(bin: u16, channel: u32) -> u16 {
    (bin >> (10 - 5 * channel)) & 31
}

/// Splits the box with the widest weighted channel at its median; false when every box is
/// narrow enough for one colour.
fn split_widest(boxes: &mut Vec<Vec<u16>>, count: &[u64]) -> bool {
    let (mut best, mut pick, mut axis) = (0, 0, 0);
    for (i, colors) in boxes.iter().enumerate() {
        if colors.len() < 2 {
            continue;
        }
        let weight: u64 = colors.iter().map(|&bin| count[usize::from(bin)]).sum();
        for c in 0..3 {
            let (lo, hi) = colors.iter().fold((31, 0), |(lo, hi), &bin| {
                let v = level(bin, c);
                (v.min(lo), v.max(hi))
            });
            let spread = u32::from(hi.saturating_sub(lo));
            if spread >= MIN_SPREAD && u64::from(spread) * weight > best {
                (best, pick, axis) = (u64::from(spread) * weight, i, c);
            }
        }
    }
    if best == 0 {
        return false;
    }
    let mut levels = [0u64; 32];
    let (mut total, mut top) = (0, 0);
    for &bin in &boxes[pick] {
        let v = level(bin, axis);
        levels[usize::from(v)] += count[usize::from(bin)];
        total += count[usize::from(bin)];
        top = top.max(v);
    }
    let (mut cut, mut seen) = (0, 0);
    while cut + 1 < top {
        seen += levels[usize::from(cut)];
        if seen * 2 >= total {
            break;
        }
        cut += 1;
    }
    // The cut can fall below every entry; move it up to the lowest level present.
    let lowest = boxes[pick]
        .iter()
        .map(|&bin| level(bin, axis))
        .min()
        .unwrap_or(0);
    let cut = cut.max(lowest);
    let (low, high) = std::mem::take(&mut boxes[pick])
        .into_iter()
        .partition(|&bin| level(bin, axis) <= cut);
    boxes[pick] = low;
    boxes.push(high);
    true
}

/// Median cut to at most 255 opaque colours; transparent pixels stay transparent.
fn median_cut(px: &mut [Pixel]) {
    let mut count = vec![0u64; 32_768];
    let mut sums = vec![[0u64; 3]; 32_768];
    for &p in px.iter().filter(|p| p[3] != 0) {
        let bin = usize::from(bin_of(p));
        count[bin] += 1;
        for c in 0..3 {
            sums[bin][c] += u64::from(p[c]);
        }
    }
    let all = (0..32_768u16)
        .filter(|&bin| count[usize::from(bin)] > 0)
        .collect();
    let mut boxes = vec![all];
    while boxes.len() < 255 && split_widest(&mut boxes, &count) {}
    let mut palette = vec![CLEAR; 32_768];
    for colors in &boxes {
        let (mut n, mut total) = (0, [0u64; 3]);
        let mut main = colors.first().map_or(0, |&bin| usize::from(bin));
        for &bin in colors {
            let bin = usize::from(bin);
            n += count[bin];
            for c in 0..3 {
                total[c] += sums[bin][c];
            }
            if count[bin] > count[main] {
                main = bin;
            }
        }
        if n == 0 {
            continue;
        }
        // A flat area keeps its colour instead of being tinted by the shades of its edges.
        if count[main] * 2 > n {
            (n, total) = (count[main], sums[main]);
        }
        let [r, g, b] = total.map(|t| (t / n) as u8);
        for &bin in colors {
            palette[usize::from(bin)] = [r, g, b, 255];
        }
    }
    for p in px.iter_mut().filter(|p| p[3] != 0) {
        *p = palette[usize::from(bin_of(*p))];
    }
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

/// Replaces the colours of a reduced frame with close ones from `table`, adding those it lacks.
/// Returns the frame's own table when they do not fit. Entry 0 is the transparent one.
fn share_colors(px: &mut [Pixel], table: &mut Vec<Pixel>) -> Option<Vec<Pixel>> {
    // Pixels per colour, and the colours in order of appearance.
    let mut known: HashMap<Pixel, u64> = HashMap::new();
    let mut own = vec![CLEAR];
    for &p in px.iter().filter(|p| p[3] != 0) {
        let n = known.entry(p).or_insert_with(|| {
            own.push(p);
            0
        });
        *n += 1;
    }
    let had = table.len();
    let mut replace: HashMap<Pixel, Pixel> = HashMap::with_capacity(known.len());
    for &v in &own[1..] {
        // A shift shows on a flat area, not on the few pixels of an edge.
        let flat = known[&v] * FLAT_SHARE >= px.len() as u64;
        let mut error = if flat { 2 } else { PALETTE_TOLERANCE + 1 };
        let mut best = None;
        for &entry in &table[1..] {
            let e = distance(v, entry);
            if e < error {
                (error, best) = (e, Some(entry));
            }
        }
        let best = match best {
            Some(entry) => entry,
            None if table.len() == 256 => {
                table.truncate(had);
                return Some(own);
            }
            None => {
                table.push(v);
                v
            }
        };
        replace.insert(v, best);
    }
    for p in px.iter_mut().filter(|p| p[3] != 0) {
        if let Some(&to) = replace.get(p) {
            *p = to;
        }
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
        let area = drop_unchanged(px, &previous, &shown, width.into());
        std::mem::swap(&mut previous, &mut current);
        let delay = clip.delay;
        match pending.take() {
            Some(mut last) if !clear && area.width == 0 && joinable(last.delay, delay) => {
                last.delay += delay;
                pending = Some(last);
            }
            last => {
                if let Some(last) = last {
                    keep(last.encode(size, &table, clear))?;
                }
                reduce_colors(px);
                let own = share_colors(px, &mut table);
                draw_over(px, &mut shown);
                pending = Some(Pending {
                    pixels: raw,
                    area,
                    delay,
                    own,
                });
            }
        }
        if !clip.advance()? {
            break;
        }
        img = clip.transformed(m)?;
    }
    if let Some(last) = pending {
        keep(last.encode(size, &table, false))?;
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
        self, BLACK, BLUE, CLEAR, GREEN, RED, WHITE, animation, decoded, indexed_frame, near,
        quadrants,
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
        super::super::apply(source, &m, Format::Gif, true).expect("encodes")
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
                super::super::apply(source, &Modifiers::default(), format, true).expect("encodes");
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
        let out =
            super::super::apply(&src, &Modifiers::default(), Format::Webp, true).expect("encodes");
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
            super::super::apply(source, m, format, true)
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
            let out = super::super::apply(&src, &width(8), Format::Webp, true).expect("encodes");
            let (durations, seen_plays) = webp_chunks(&out);
            assert_eq!(durations, [70, 70, 70]);
            assert_eq!(seen_plays, Some(plays));
        }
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
}
