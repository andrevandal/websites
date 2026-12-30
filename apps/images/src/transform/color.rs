//! Colour work: embedded profiles to sRGB, and the two `modulate` flavours v1 used.

use image::RgbaImage;
use moxcms::{ColorProfile, DataColorSpace, Layout, RenderingIntent, TransformOptions};

/// Channel values of the probe cube, dense in the shadows where tone curves differ most.
const PROBE: [u8; 9] = [0, 16, 32, 55, 80, 128, 176, 224, 255];

/// Converts in place from an RGB profile to sRGB, leaving alpha. A profile that cannot be used
/// leaves the pixels alone.
pub(super) fn to_srgb(img: &mut RgbaImage, icc: &[u8]) {
    let Ok(profile) = ColorProfile::new_from_slice(icc) else {
        return;
    };
    if profile.color_space != DataColorSpace::Rgb {
        return;
    }
    let options = TransformOptions {
        rendering_intent: RenderingIntent::Perceptual,
        ..TransformOptions::default()
    };
    let srgb = ColorProfile::new_srgb();
    let Ok(transform) = profile.create_transform_8bit(Layout::Rgba, &srgb, Layout::Rgba, options)
    else {
        return;
    };
    // A profile that describes sRGB, whatever it is called, would only add rounding noise.
    let mut probe = Vec::with_capacity(PROBE.len().pow(3) * 4);
    for r in PROBE {
        for g in PROBE {
            for b in PROBE {
                probe.extend([r, g, b, 255]);
            }
        }
    }
    let mut mapped = vec![0; probe.len()];
    if transform.transform(&probe, &mut mapped).is_err()
        || probe.iter().zip(&mapped).all(|(a, b)| a.abs_diff(*b) <= 1)
    {
        return;
    }
    let stride = img.width() as usize * 4;
    let mut row = vec![0; stride];
    for target in img.chunks_exact_mut(stride) {
        row.copy_from_slice(target);
        if transform.transform(&row, target).is_err() {
            return;
        }
    }
}

/// Rounds half up; `as` saturates and turns NaN into 0.
fn channel(v: f64) -> u8 {
    (v + 0.5).floor() as u8
}

/// `Bun.Image#modulate`: saturation mixes with BT.601 luma, then brightness multiplies.
pub(super) fn modulate(img: &mut RgbaImage, brightness: f64, saturation: f64) {
    let (b, s) = (brightness.max(0.0), saturation.max(0.0));
    for px in img.as_chunks_mut::<4>().0 {
        let [r, g, bl, _] = px.map(f64::from);
        let luma = 0.299 * r + 0.587 * g + 0.114 * bl;
        for (out, v) in px.iter_mut().zip([r, g, bl]) {
            *out = channel((luma + (v - luma) * s) * b);
        }
    }
}

fn to_linear(v: u8) -> f64 {
    let c = f64::from(v) / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn from_linear(c: f64) -> u8 {
    let v = if c <= 0.003_130_8 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    };
    channel(v * 255.0)
}

fn lab_f(t: f64) -> f64 {
    if t > 0.008_856 {
        t.cbrt()
    } else {
        7.787 * t + 16.0 / 116.0
    }
}

fn lab_inverse(t: f64) -> f64 {
    if t > 0.206_893 {
        t * t * t
    } else {
        (t - 16.0 / 116.0) / 7.787
    }
}

/// `sharp#modulate`: scales LCh lightness and chroma. Hue is untouched, so chroma scales a and b.
fn lch([r, g, b]: [u8; 3], brightness: f64, saturation: f64) -> [u8; 3] {
    let (lr, lg, lb) = (to_linear(r), to_linear(g), to_linear(b));
    let fx = lab_f((0.4124 * lr + 0.3576 * lg + 0.1805 * lb) / 0.95047);
    let fy = lab_f(0.2126 * lr + 0.7152 * lg + 0.0722 * lb);
    let fz = lab_f((0.0193 * lr + 0.1192 * lg + 0.9505 * lb) / 1.08883);
    let l = (116.0 * fy - 16.0) * brightness;
    let ny = (l + 16.0) / 116.0;
    let x = 0.95047 * lab_inverse(ny + (fx - fy) * saturation);
    let y = lab_inverse(ny);
    let z = 1.08883 * lab_inverse(ny - (fy - fz) * saturation);
    [
        from_linear(3.2406 * x - 1.5372 * y - 0.4986 * z),
        from_linear(-0.9689 * x + 1.8758 * y + 0.0415 * z),
        from_linear(0.0557 * x - 0.2040 * y + 1.0570 * z),
    ]
}

pub(super) fn modulate_lch(img: &mut RgbaImage, brightness: f64, saturation: f64) {
    let (b, s) = (brightness.max(0.0), saturation.max(0.0));
    // Flat runs are the norm in GIFs, so remembering the last colour skips most of the math.
    let mut last = [0; 3];
    let mut out = lch(last, b, s);
    for px in img.as_chunks_mut::<4>().0 {
        let key = [px[0], px[1], px[2]];
        if key != last {
            last = key;
            out = lch(key, b, s);
        }
        px[..3].copy_from_slice(&out);
    }
}

#[cfg(test)]
mod tests {
    use super::super::still::decode_oriented;
    use super::super::testing::*;
    use super::*;

    #[test]
    fn a_display_p3_png_is_converted_to_srgb_with_alpha_untouched() {
        let profile = ColorProfile::new_display_p3().encode().expect("encodes");
        // The stored P3 values of the sRGB colour (200, 100, 50).
        let src = RgbaImage::from_pixel(8, 8, image::Rgba([187, 106, 63, 128]));
        let img = decode_oriented(&png_with_icc(&src, profile)).expect("decodes");
        let got = img.get_pixel(4, 4).0;
        assert!(near(got, [200, 100, 50, 128], 3), "{got:?}");
        assert_eq!(got[3], 128);
    }

    #[test]
    fn a_profile_is_judged_by_its_curves_not_its_name() {
        let srgb = ColorProfile::new_srgb();
        let mut img = RgbaImage::from_pixel(1, 1, image::Rgba([55, 56, 57, 255]));
        to_srgb(&mut img, &srgb.encode().expect("encodes"));
        assert_eq!(img.get_pixel(0, 0).0, [55, 56, 57, 255]);
        // Still named "sRGB", but with linear curves.
        let mut linear = srgb;
        linear.cicp = None;
        let curve = moxcms::ToneReprCurve::Lut(Vec::new());
        linear.red_trc = Some(curve.clone());
        linear.green_trc = Some(curve.clone());
        linear.blue_trc = Some(curve);
        to_srgb(&mut img, &linear.encode().expect("encodes"));
        let got = img.get_pixel(0, 0).0;
        assert!(near(got, [128, 129, 130, 255], 2), "{got:?}");
    }

    #[test]
    fn an_unusable_profile_leaves_the_pixels_alone() {
        let mut img = RgbaImage::from_pixel(2, 2, image::Rgba([1, 2, 3, 4]));
        to_srgb(&mut img, &[7; 480]);
        assert_eq!(img.get_pixel(0, 0).0, [1, 2, 3, 4]);
    }

    #[test]
    fn modulate_matches_bun() {
        let mut img = RgbaImage::from_pixel(1, 1, image::Rgba([200, 100, 50, 7]));
        modulate(&mut img, 1.0, 0.0);
        assert_eq!(img.get_pixel(0, 0).0, [124, 124, 124, 7]);
        let mut red = RgbaImage::from_pixel(1, 1, image::Rgba(RED));
        modulate(&mut red, 1.2, 0.5);
        assert_eq!(red.get_pixel(0, 0).0, [199, 46, 46, 255]);
    }
}
