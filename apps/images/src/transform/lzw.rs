//! GIF's LZW, where a pixel may be written as an index near the one wanted: the longest string of
//! the dictionary that is close enough goes out, so what is nearly the same packs as the same.

/// Codes are at most 12 bits.
const CODES: usize = 4096;
const NONE: u16 = u16::MAX;
/// Dictionary strings tried for one code, so that many close colors cannot make the search long.
const MAX_VISITS: usize = 1024;

/// Which index may be written where another is wanted, and how far off that is.
pub(super) struct Near {
    /// `[wanted * 256 + other]`: 0 when `other` must not stand for `wanted`, else 1 + error.
    cost: Vec<u16>,
    /// The indices that may stand for each one, itself last.
    stand_ins: Vec<Vec<u8>>,
}

impl Near {
    /// Over the indices below `len`. `error` is `None` when `other` must not stand for `wanted`;
    /// an index always stands for itself.
    pub(super) fn new(len: usize, error: impl Fn(u8, u8) -> Option<u8>) -> Self {
        let mut cost = vec![0; 256 * 256];
        let stand_ins = (0..=255u8)
            .take(len)
            .map(|wanted| {
                let mut all = Vec::new();
                for other in (0..=255u8).take(len).filter(|&o| o != wanted) {
                    if let Some(e) = error(wanted, other) {
                        cost[usize::from(wanted) * 256 + usize::from(other)] = 1 + u16::from(e);
                        all.push(other);
                    }
                }
                cost[usize::from(wanted) * 257] = 1;
                all.push(wanted);
                all
            })
            .collect();
        Self { cost, stand_ins }
    }

    fn error(&self, wanted: u8, other: u8) -> Option<u32> {
        let cost = self.cost[usize::from(wanted) * 256 + usize::from(other)];
        cost.checked_sub(1).map(u32::from)
    }
}

/// The codes, least significant bit first.
struct Bits {
    out: Vec<u8>,
    held: u32,
    n: u32,
}

impl Bits {
    fn put(&mut self, code: u16, width: u32) {
        self.held |= u32::from(code) << self.n;
        self.n += width;
        while self.n >= 8 {
            self.out.push(self.held as u8);
            self.held >>= 8;
            self.n -= 8;
        }
    }
}

/// The dictionary as a trie: a node is a code, its string the path to it.
struct Dictionary {
    child: [u16; CODES],
    sibling: [u16; CODES],
    /// The last index of each string.
    index: [u8; CODES],
    /// Where each string stands in what was written.
    start: [u32; CODES],
    next: usize,
    clear: usize,
}

impl Dictionary {
    fn new(clear: usize) -> Box<Self> {
        let mut dictionary = Box::new(Self {
            child: [NONE; CODES],
            sibling: [NONE; CODES],
            index: [0; CODES],
            start: [0; CODES],
            next: clear + 2,
            clear,
        });
        for (code, index) in dictionary.index.iter_mut().take(clear).enumerate() {
            *index = code as u8;
        }
        dictionary
    }

    fn reset(&mut self) {
        self.child.fill(NONE);
        self.next = self.clear + 2;
    }

    /// The string of `parent` followed by `index`, which was written at `start`.
    fn add(&mut self, parent: u16, index: u8, start: usize) {
        let code = self.next;
        self.next += 1;
        self.index[code] = index;
        self.start[code] = start as u32;
        self.child[code] = NONE;
        self.sibling[code] = self.child[usize::from(parent)];
        self.child[usize::from(parent)] = code as u16;
    }
}

/// Compresses a frame of indices that `near` covers; `written` gets the index each pixel is really
/// given. The result is what `Encoder::write_lzw_pre_encoded_frame` takes: the minimum code size,
/// then the codes.
pub(super) fn compress(wanted: &[u8], near: &Near, written: &mut Vec<u8>) -> Vec<u8> {
    let mut used = [false; 256];
    for &w in wanted {
        used[usize::from(w)] = true;
    }
    let top = used
        .iter()
        .zip(&near.stand_ins)
        .filter(|&(&used, _)| used)
        .flat_map(|(_, all)| all.iter().copied())
        .max()
        .unwrap_or(0);
    let min = (8 - top.leading_zeros()).max(2);
    let clear = 1u16 << min;
    let mut dictionary = Dictionary::new(clear.into());
    let mut bits = Bits {
        out: vec![min as u8],
        held: 0,
        n: 0,
    };
    let mut width = min + 1;
    bits.put(clear, width);
    written.clear();
    written.reserve_exact(wanted.len());
    // The last code, and where its string starts in `written`.
    let mut last: Option<(u16, usize)> = None;
    // Strings that match so far: code, length, summed error.
    let mut open = Vec::new();
    let mut at = 0;
    while at < wanted.len() {
        // The longest string of the dictionary that may go here, the closest of the longest.
        let (mut code, mut length, mut error) = (0, 0, u32::MAX);
        open.clear();
        let want = wanted[at];
        open.extend(
            near.stand_ins[usize::from(want)]
                .iter()
                .filter_map(|&root| near.error(want, root).map(|e| (u16::from(root), 1usize, e))),
        );
        for _ in 0..MAX_VISITS {
            let Some((node, len, sum)) = open.pop() else {
                break;
            };
            if len > length || (len == length && sum < error) {
                (code, length, error) = (node, len, sum);
            }
            let Some(&want) = wanted.get(at + len) else {
                continue;
            };
            let mut child = dictionary.child[usize::from(node)];
            while child != NONE {
                if let Some(e) = near.error(want, dictionary.index[usize::from(child)]) {
                    open.push((child, len + 1, sum + e));
                }
                child = dictionary.sibling[usize::from(child)];
            }
        }
        // The decoder is about to learn one more string: the last one and its own first index.
        // It may be written at once.
        let mut new_from = None;
        if let Some((_, from)) = last
            && dictionary.next < CODES
        {
            let before = at - from;
            let fits = before + 1 > length
                && at + before < wanted.len()
                && (0..=before).all(|i| {
                    near.error(wanted[at + i], written[from + i % before])
                        .is_some()
                });
            if fits {
                (code, length) = (dictionary.next as u16, before + 1);
                new_from = Some(from);
            }
        }
        bits.put(code, width);
        match new_from {
            Some(from) => {
                written.extend_from_within(from..);
                written.push(written[from]);
            }
            None if code < clear => written.push(code as u8),
            None => {
                let start = dictionary.start[usize::from(code)] as usize;
                written.extend_from_within(start..start + length);
            }
        }
        if let Some((parent, from)) = last
            && dictionary.next < CODES
        {
            dictionary.add(parent, written[at], from);
            if dictionary.next == 1 << width && width < 12 {
                width += 1;
            }
        }
        last = Some((code, at));
        at += length;
        if dictionary.next == CODES && at < wanted.len() {
            bits.put(clear, width);
            dictionary.reset();
            width = min + 1;
            last = None;
        }
    }
    bits.put(clear + 1, width);
    if bits.n > 0 {
        bits.out.push(bits.held as u8);
    }
    bits.out
}

#[cfg(test)]
mod tests {
    use ::gif::{ColorOutput, DecodeOptions, Encoder, Frame};

    use super::*;

    /// What the `gif` decoder reads back from a frame written with `data`.
    fn decoded((width, height): (u16, u16), data: Vec<u8>) -> Vec<u8> {
        let mut gif = Vec::new();
        let mut encoder = Encoder::new(&mut gif, width, height, &[0; 768]).expect("header");
        let frame = Frame {
            width,
            height,
            buffer: data.into(),
            ..Frame::default()
        };
        encoder.write_lzw_pre_encoded_frame(&frame).expect("frame");
        drop(encoder);
        let mut options = DecodeOptions::new();
        options.set_color_output(ColorOutput::Indexed);
        let mut decoder = options.read_info(&gif[..]).expect("reads");
        let frame = decoder.read_next_frame().expect("frame").expect("one");
        frame.buffer.to_vec()
    }

    /// Runs and noise, the same on every run.
    fn indices(pixels: usize, colors: u32, run: u32) -> Vec<u8> {
        let mut seed = 1u32;
        let mut next = move |below: u32| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 16) % below
        };
        let mut out = Vec::new();
        while out.len() < pixels {
            let index = next(colors) as u8;
            let len = 1 + next(run) as usize;
            out.extend(std::iter::repeat_n(index, len.min(pixels - out.len())));
        }
        out
    }

    #[test]
    fn exact_streams_round_trip() {
        for colors in [1, 2, 3, 255, 256] {
            let near = Near::new(colors as usize, |_, _| None);
            // Noise fills the dictionary many times over; long runs make long strings.
            for (side, run) in [(1, 1), (256, 1), (256, 5000)] {
                let pixels = usize::from(side) * usize::from(side);
                let wanted = indices(pixels, colors, run);
                let mut written = Vec::new();
                let data = compress(&wanted, &near, &mut written);
                assert!(written == wanted, "{colors} colors, {side}");
                assert!(
                    decoded((side, side), data) == wanted,
                    "{colors} colors, {side}"
                );
            }
        }
    }

    #[test]
    fn near_indices_are_written_and_decode_as_written() {
        // Index `i` may stand for its neighbors up to 2 away; 0 stands for itself alone.
        let near = Near::new(64, |a, b| {
            (a != 0 && b != 0 && a.abs_diff(b) <= 2).then(|| a.abs_diff(b))
        });
        for (side, run) in [(1, 1), (300, 1), (300, 3000)] {
            let pixels = usize::from(side) * usize::from(side);
            let wanted = indices(pixels, 64, run);
            let mut written = Vec::new();
            let data = compress(&wanted, &near, &mut written);
            let close = wanted
                .iter()
                .zip(&written)
                .all(|(&w, &s)| w.abs_diff(s) <= 2 && (w == 0) == (s == 0));
            assert!(close);
            assert!(decoded((side, side), data) == written);
        }
        // Noise within the bound packs to far less than it would exactly.
        let wanted = indices(1 << 16, 5, 1);
        let wanted: Vec<u8> = wanted.iter().map(|&w| w + 1).collect();
        let (mut written, exact) = (Vec::new(), Near::new(64, |_, _| None));
        let lossy = compress(&wanted, &near, &mut written).len();
        let lossless = compress(&wanted, &exact, &mut written).len();
        assert!(lossy * 2 < lossless, "{lossy} {lossless}");
    }
}
