//! What the JPEG markers say about the decoder's memory.

/// Bytes of DCT coefficients that the decoder holds besides the pixels: all of them until the
/// last scan of a progressive JPEG, and twice that with one scan per component, as measured.
/// 0 for any other file.
pub(super) fn buffered_bytes(source: &[u8]) -> u64 {
    scan(source).unwrap_or(0)
}

/// Reads the markers up to the first scan.
fn scan(source: &[u8]) -> Option<u64> {
    let mut rest = source.strip_prefix(b"\xff\xd8")?;
    // Coefficient bytes and components of a sequential frame.
    let mut frame = None;
    loop {
        // Stray and fill bytes are skipped, as decoders do.
        let at = rest
            .windows(2)
            .position(|w| matches!(w, [0xff, marker] if !matches!(marker, 0x00 | 0xff)))?;
        let (&marker, tail) = rest.get(at + 1..)?.split_first()?;
        rest = tail;
        match marker {
            // No length follows these.
            0x01 | 0xd0..=0xd8 => continue,
            0xd9 => return None,
            _ => {}
        }
        let len = usize::from(u16::from_be_bytes(*rest.first_chunk()?));
        let segment = rest.get(2..len)?;
        rest = rest.get(len..)?;
        match marker {
            0xc0..=0xc2 => {
                let (bytes, components) = coefficients(segment)?;
                if marker == 0xc2 {
                    return Some(bytes);
                }
                frame = Some((bytes, components));
            }
            0xda => {
                let (bytes, components) = frame?;
                return (*segment.first()? < components).then_some(2 * bytes);
            }
            _ => {}
        }
    }
}

/// Coefficient bytes of a frame header, two for every sample, and its number of components.
fn coefficients(segment: &[u8]) -> Option<(u64, u8)> {
    let [_, h0, h1, w0, w1, count, components @ ..] = segment else {
        return None;
    };
    let components = components.as_chunks::<3>().0.get(..usize::from(*count))?;
    let (mut samples, mut widest, mut tallest) = (0, 0, 0);
    for [_, sampling, _] in components {
        let (h, v) = (u64::from(sampling >> 4), u64::from(sampling & 15));
        samples += h * v;
        widest = widest.max(h);
        tallest = tallest.max(v);
    }
    let pixels =
        u64::from(u16::from_be_bytes([*h0, *h1])) * u64::from(u16::from_be_bytes([*w0, *w1]));
    let bytes = (2 * pixels * samples).checked_div(widest * tallest)?;
    Some((bytes, *count))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg(sof: u8, scan_components: u8) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2];
        // A stray byte and a fill byte, which decoders skip.
        bytes.extend([7, 0xff, 0xff, sof, 0, 17, 8, 0, 16, 0, 32, 3]);
        bytes.extend([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
        bytes.extend([0xff, 0xda, 0, 8, scan_components, 1, 0, 0, 63, 0]);
        bytes
    }

    #[test]
    fn only_a_jpeg_of_several_scans_buffers_its_coefficients() {
        // 16x32 at 4:2:0, two bytes a sample.
        let held = (16 * 32 + 2 * 8 * 16) * 2;
        assert_eq!(buffered_bytes(&jpeg(0xc0, 3)), 0);
        assert_eq!(buffered_bytes(&jpeg(0xc2, 3)), held);
        // One scan per component is held twice.
        assert_eq!(buffered_bytes(&jpeg(0xc0, 1)), 2 * held);
        assert_eq!(buffered_bytes(b"\x89PNG"), 0);
        let whole = jpeg(0xc2, 3);
        for len in 0..whole.len() {
            buffered_bytes(&whole[..len]);
        }
    }
}
