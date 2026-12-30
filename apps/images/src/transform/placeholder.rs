//! The ThumbHash placeholder of `Bun.Image#placeholder()`: a PNG at most 32 px on its long side.

use image::RgbaImage;

use super::{TransformError, encode, error, still};

pub(super) fn render(source: &[u8]) -> Result<Vec<u8>, TransformError> {
    let mut img = still::decode_oriented(source)?;
    let longest = u64::from(img.width().max(img.height()));
    if longest > 100 {
        let side = |v: u32| (u64::from(v) * 100 / longest).max(1);
        let size = (side(img.width()), side(img.height()));
        if let Some(small) = still::resize(&img, size, Some("box"))? {
            img = small;
        }
    }
    let hash = thumbhash::rgba_to_thumb_hash(img.width() as usize, img.height() as usize, &img);
    let (w, h, pixels) =
        thumbhash::thumb_hash_to_rgba(&hash).map_err(|()| error("bad thumbhash"))?;
    let out =
        RgbaImage::from_raw(w as u32, h as u32, pixels).ok_or_else(|| error("bad thumbhash"))?;
    encode::png(&out, None)
}

#[cfg(test)]
mod tests {
    use super::super::testing::*;
    use super::*;

    #[test]
    fn is_at_most_32_px_and_keeps_aspect_and_colours() {
        let out = decoded(&render(&png_of(&quadrants(400, 300, WHITE))).expect("placeholder"));
        assert_eq!(out.dimensions(), (32, 23));
        assert!(out.get_pixel(2, 2).0[0] > 150);
        assert!(out.get_pixel(29, 2).0[1] > 150);
    }

    #[test]
    fn keeps_transparency_and_handles_one_pixel() {
        let clear = decoded(&render(&png_of(&quadrants(40, 40, CLEAR))).expect("placeholder"));
        assert_eq!(clear.dimensions(), (32, 32));
        assert!(clear.get_pixel(30, 30).0[3] < 128);
        assert!(clear.get_pixel(2, 2).0[3] > 200);
        let dot = RgbaImage::from_pixel(1, 1, image::Rgba([10, 20, 30, 255]));
        assert_eq!(
            decoded(&render(&png_of(&dot)).expect("placeholder")).width(),
            32
        );
    }
}
