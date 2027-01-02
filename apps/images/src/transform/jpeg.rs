//! What the JPEG markers say about the decoder's memory.

/// Bytes of DCT coefficients that the decoder holds besides the pixels: all of them until the
/// last scan of a progressive JPEG, and twice that with one scan per component, as measured.
/// 0 for any other file. `size` is the decoder's, which may come from a DNL marker and not from
/// the frame header.
pub(super) fn buffered_bytes(source: &[u8], size: (u32, u32)) -> u64 {
    scan(source, size).unwrap_or(0)
}

/// Reads the markers up to the first scan.
fn scan(source: &[u8], size: (u32, u32)) -> Option<u64> {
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
        // Every other marker is skipped by its length, even those the standard gives none:
        // zune-jpeg does so, and the two must read the same frame.
        if marker == 0xd9 {
            return None;
        }
        let len = usize::from(u16::from_be_bytes(*rest.first_chunk()?));
        let segment = rest.get(2..len)?;
        rest = rest.get(len..)?;
        match marker {
            0xc0..=0xc2 => {
                let (bytes, components) = coefficients(segment, size)?;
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
fn coefficients(segment: &[u8], (w, h): (u32, u32)) -> Option<(u64, u8)> {
    let [_, _, _, _, _, count, components @ ..] = segment else {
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
    let pixels = u64::from(w) * u64::from(h);
    let bytes = (2 * pixels * samples).checked_div(widest * tallest)?;
    Some((bytes, *count))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held_by(source: &[u8]) -> u64 {
        buffered_bytes(source, (32, 16))
    }

    fn jpeg(sof: u8, scan_components: u8) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2];
        // A stray byte and a fill byte, which decoders skip.
        bytes.extend([7, 0xff, 0xff, sof, 0, 17, 8, 0, 16, 0, 32, 3]);
        bytes.extend([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
        bytes.extend([0xff, 0xda, 0, 8, scan_components, 1, 0, 0, 63, 0]);
        bytes
    }

    #[test]
    fn a_frame_hidden_in_a_marker_segment_is_not_believed() {
        let real = jpeg(0xc2, 3);
        let decoy = jpeg(0xc0, 3);
        for marker in [0x01, 0xd0, 0xd8] {
            // A segment holding a baseline frame and its scan, then the progressive frame.
            let body = &decoy[2..];
            let mut bytes = vec![0xff, 0xd8, 0xff, marker];
            bytes.extend((body.len() as u16 + 2).to_be_bytes());
            bytes.extend_from_slice(body);
            bytes.extend_from_slice(&real[2..]);
            assert_eq!(held_by(&bytes), held_by(&real), "{marker:x}");
        }
    }

    #[test]
    fn only_a_jpeg_of_several_scans_buffers_its_coefficients() {
        // 16x32 at 4:2:0, two bytes a sample.
        let held = (16 * 32 + 2 * 8 * 16) * 2;
        assert_eq!(held_by(&jpeg(0xc0, 3)), 0);
        assert_eq!(held_by(&jpeg(0xc2, 3)), held);
        // One scan per component is held twice.
        assert_eq!(held_by(&jpeg(0xc0, 1)), 2 * held);
        assert_eq!(held_by(b"\x89PNG"), 0);
        let whole = jpeg(0xc2, 3);
        for len in 0..whole.len() {
            held_by(&whole[..len]);
        }
    }
}
