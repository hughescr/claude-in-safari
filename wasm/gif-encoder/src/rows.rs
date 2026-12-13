//! Row kernels of the capture pass ([`crate::capture`]) and the frame diff
//! ([`crate::stream::changed_rect`]): RGB to RGBA, the opacity check, the
//! `k × k` box average, the first and last pixel where two rows differ, and
//! the comparison of a stored row with the one kept from the capture before.
//!
//! Each kernel has a scalar version, which is what the host's `cargo test`
//! runs, and a WebAssembly SIMD (`simd128`) version, which the shipped module
//! (built with `+simd128`) runs; the SIMD version hands whatever does not fill
//! a whole vector to its scalar twin, so the two give the same bytes. The TS
//! tests check the shipped module's results against references computed in the
//! test (`tests/unit/capture/gif-capture-pass.test.ts`).
//!
//! The box average of a `k × k` block rounds half up: `(sum + k² / 2) / k²`
//! per channel ([`box_value`]). A pixel that is not fully opaque is first put
//! over black ([`over_black`]), as drawing the capture on the black canvas of
//! the other decoding path does.

const RGBA: usize = 4;

/// A pixel's colour over black: each channel times its alpha, rounded to the
/// nearest, `(c × a + 127) / 255`, and opaque.
pub fn over_black(pixel: [u8; RGBA]) -> [u8; RGBA] {
    let alpha = u16::from(pixel[3]);
    // At most (255 × 255 + 127) / 255, which is 255.
    let scaled = |c: u8| ((u16::from(c) * alpha + 127) / 255) as u8;
    [scaled(pixel[0]), scaled(pixel[1]), scaled(pixel[2]), 255]
}

/// Each pixel of the RGBA row `rgba` over black ([`over_black`]). Captures are
/// opaque but for a few pixels, if any, so it is only called for a row that
/// [`opaque`] found is not, and has no SIMD version.
pub fn row_over_black(rgba: &mut [u8]) {
    for pixel in rgba.as_chunks_mut::<RGBA>().0 {
        *pixel = over_black(*pixel);
    }
}

/// One channel of a `k × k` block whose `k²` values add up to `sum`: their
/// mean, rounded half up.
pub fn box_value(sum: u32, k: usize) -> u8 {
    let area = (k * k) as u32;
    // A sum of k² bytes over k² is at most 255.
    ((sum + area / 2) / area) as u8
}

/// The scalar kernels, which are also each SIMD kernel's tail.
pub mod scalar {
    use super::{box_value, RGBA};

    /// `src` (RGB) as RGBA in `dst` (opaque), `dst.len() / 4` pixels.
    pub fn expand_rgb(src: &[u8], dst: &mut [u8]) {
        for (rgb, rgba) in src
            .as_chunks::<3>()
            .0
            .iter()
            .zip(dst.as_chunks_mut::<RGBA>().0)
        {
            *rgba = [rgb[0], rgb[1], rgb[2], 255];
        }
    }

    /// Whether every pixel of `rgba` is fully opaque.
    pub fn opaque(rgba: &[u8]) -> bool {
        rgba.as_chunks::<RGBA>()
            .0
            .iter()
            .all(|pixel| pixel[3] == 255)
    }

    /// Row `out` of the box average: each output pixel is the average of the
    /// `rows.len() × rows.len()` block under it (`rows` are the input rows,
    /// RGBA, `rows.len()` times as wide as `out`).
    pub fn box_row(rows: &[&[u8]], out: &mut [u8]) {
        let k = rows.len();
        for (x, pixel) in out.as_chunks_mut::<RGBA>().0.iter_mut().enumerate() {
            for (channel, value) in pixel.iter_mut().enumerate() {
                let sum: u32 = rows
                    .iter()
                    .flat_map(|row| {
                        row[x * k * RGBA..(x + 1) * k * RGBA]
                            .iter()
                            .skip(channel)
                            .step_by(RGBA)
                    })
                    .map(|&byte| u32::from(byte))
                    .sum();
                *value = box_value(sum, k);
            }
        }
    }

    /// [`box_row`], and whether every pixel of `rows` is fully opaque.
    pub fn box_row_opaque(rows: &[&[u8]], out: &mut [u8]) -> bool {
        box_row(rows, out);
        rows.iter().all(|row| opaque(row))
    }

    /// `row` copied to `out` (the same length), and whether every pixel of
    /// it is fully opaque.
    pub fn copy_opaque(row: &[u8], out: &mut [u8]) -> bool {
        out.copy_from_slice(row);
        opaque(row)
    }

    /// Whether `row` equals `kept` (the same length); when it does not,
    /// `kept` becomes `row` from the first byte that differs.
    pub fn keep(row: &[u8], kept: &mut [u8]) -> bool {
        match row.iter().zip(kept.iter()).position(|(a, b)| a != b) {
            None => true,
            Some(at) => {
                kept[at..].copy_from_slice(&row[at..]);
                false
            }
        }
    }

    /// The first and last pixel (indices) at which the RGBA rows `a` and `b`
    /// differ, or `None` when they are equal.
    pub fn changed_span(a: &[u8], b: &[u8]) -> Option<(usize, usize)> {
        let pixels = || a.as_chunks::<RGBA>().0.iter().zip(b.as_chunks::<RGBA>().0);
        let first = pixels().position(|(p, q)| p != q)?;
        let last = pixels().rposition(|(p, q)| p != q).unwrap_or(first);
        Some((first, last))
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use super::{scalar, RGBA};
    use core::arch::wasm32::{
        i16x8_shuffle, i8x16_all_true, i8x16_eq, i8x16_swizzle, u16x8_add, u16x8_extend_high_u8x16,
        u16x8_extend_low_u8x16, u16x8_shr, u16x8_splat, u8x16, u8x16_narrow_i16x8, u8x16_splat,
        v128, v128_and, v128_load, v128_or, v128_store, v128_store64_lane,
    };

    const LANES: usize = 16;

    /// The 16 bytes of `bytes` at `at`.
    fn load(bytes: &[u8], at: usize) -> v128 {
        let lanes: &[u8; LANES] = bytes[at..at + LANES].try_into().expect("16 bytes");
        // SAFETY: `lanes` is 16 readable bytes; `v128_load` has no alignment requirement.
        unsafe { v128_load(lanes.as_ptr().cast::<v128>()) }
    }

    /// Store `value` at `bytes[at..at + 16]`.
    fn store(bytes: &mut [u8], at: usize, value: v128) {
        let lanes: &mut [u8; LANES] = (&mut bytes[at..at + LANES]).try_into().expect("16 bytes");
        // SAFETY: `lanes` is 16 writable bytes; `v128_store` has no alignment requirement.
        unsafe { v128_store(lanes.as_mut_ptr().cast::<v128>(), value) }
    }

    pub fn expand_rgb(src: &[u8], dst: &mut [u8]) {
        // Four RGB pixels (12 bytes) to four RGBA pixels; index 0x80 gives 0.
        let spread = u8x16(0, 1, 2, 0x80, 3, 4, 5, 0x80, 6, 7, 8, 0x80, 9, 10, 11, 0x80);
        let alpha = u8x16(0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255);
        let pixels = dst.len() / RGBA;
        let mut pixel = 0;
        // Each load reads 16 bytes of which 12 are used, so it stops 4 short of the end.
        while (pixel + 4) * 3 + 4 <= src.len() && pixel + 4 <= pixels {
            let rgba = v128_or(i8x16_swizzle(load(src, pixel * 3), spread), alpha);
            store(dst, pixel * RGBA, rgba);
            pixel += 4;
        }
        scalar::expand_rgb(&src[pixel * 3..], &mut dst[pixel * RGBA..]);
    }

    /// Whether the alpha of every pixel in `all` (the AND of whole vectors of
    /// pixels) is 255.
    fn alpha_full(all: v128) -> bool {
        let colour = u8x16(
            255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 0,
        );
        i8x16_all_true(i8x16_eq(v128_or(all, colour), u8x16_splat(255)))
    }

    pub fn opaque(rgba: &[u8]) -> bool {
        let mut all = u8x16_splat(255);
        let mut at = 0;
        while at + LANES <= rgba.len() {
            all = v128_and(all, load(rgba, at));
            at += LANES;
        }
        alpha_full(all) && scalar::opaque(&rgba[at..])
    }

    pub fn copy_opaque(row: &[u8], out: &mut [u8]) -> bool {
        let mut all = u8x16_splat(255);
        let mut at = 0;
        while at + LANES <= out.len() {
            let pixels = load(row, at);
            all = v128_and(all, pixels);
            store(out, at, pixels);
            at += LANES;
        }
        let tail = scalar::copy_opaque(&row[at..], &mut out[at..]);
        alpha_full(all) && tail
    }

    pub fn box_row_opaque(rows: &[&[u8]], out: &mut [u8]) -> bool {
        let [top, bottom] = rows else {
            return scalar::box_row_opaque(rows, out);
        };
        let two = u16x8_splat(2);
        let mut all = u8x16_splat(255);
        let mut x = 0;
        // Four input pixels of each row (16 bytes) give two output pixels.
        while (x + 2) * 2 * RGBA <= top.len().min(bottom.len()) && (x + 2) * RGBA <= out.len() {
            let (a, b) = (load(top, x * 2 * RGBA), load(bottom, x * 2 * RGBA));
            all = v128_and(all, v128_and(a, b));
            // Column sums of pixels 0 and 1, and of 2 and 3, per channel.
            let low = u16x8_add(u16x8_extend_low_u8x16(a), u16x8_extend_low_u8x16(b));
            let high = u16x8_add(u16x8_extend_high_u8x16(a), u16x8_extend_high_u8x16(b));
            let left = i16x8_shuffle::<0, 1, 2, 3, 8, 9, 10, 11>(low, high);
            let right = i16x8_shuffle::<4, 5, 6, 7, 12, 13, 14, 15>(low, high);
            let mean = u16x8_shr(u16x8_add(u16x8_add(left, right), two), 2);
            // The low 8 bytes are the two output pixels.
            let pair: &mut [u8; 2 * RGBA] = (&mut out[x * RGBA..(x + 2) * RGBA])
                .try_into()
                .expect("8 bytes");
            // SAFETY: `pair` is 8 writable bytes; the store has no alignment requirement.
            unsafe {
                v128_store64_lane::<0>(
                    u8x16_narrow_i16x8(mean, mean),
                    pair.as_mut_ptr().cast::<u64>(),
                )
            };
            x += 2;
        }
        let rest = [&top[x * 2 * RGBA..], &bottom[x * 2 * RGBA..]];
        let tail = scalar::box_row_opaque(&rest, &mut out[x * RGBA..]);
        alpha_full(all) && tail
    }

    /// Whether the 16 bytes at `at` of `a` and `b` are equal.
    fn same(a: &[u8], b: &[u8], at: usize) -> bool {
        i8x16_all_true(i8x16_eq(load(a, at), load(b, at)))
    }

    /// Whether the 64 bytes at `at` of `a` and `b` are equal.
    fn same_64(a: &[u8], b: &[u8], at: usize) -> bool {
        let eq = |i: usize| i8x16_eq(load(a, at + i), load(b, at + i));
        i8x16_all_true(v128_and(
            v128_and(eq(0), eq(LANES)),
            v128_and(eq(2 * LANES), eq(3 * LANES)),
        ))
    }

    pub fn keep(row: &[u8], kept: &mut [u8]) -> bool {
        let len = row.len().min(kept.len());
        let mut at = 0;
        while at + 4 * LANES <= len && same_64(row, kept, at) {
            at += 4 * LANES;
        }
        while at + LANES <= len && same(row, kept, at) {
            at += LANES;
        }
        scalar::keep(&row[at..len], &mut kept[at..len])
    }

    pub fn changed_span(a: &[u8], b: &[u8]) -> Option<(usize, usize)> {
        let len = a.len().min(b.len()) / RGBA * RGBA;
        let mut start = 0;
        while start + LANES <= len && same(a, b, start) {
            start += LANES;
        }
        if start == len {
            return None;
        }
        let mut end = len;
        while end >= start + LANES && same(a, b, end - LANES) {
            end -= LANES;
        }
        // The rows differ between `start` and `end` (a multiple of 4 bytes each).
        let (first, last) = scalar::changed_span(&a[start..end], &b[start..end])?;
        Some((start / RGBA + first, start / RGBA + last))
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use simd as fast;

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
use scalar as fast;

/// `src` (RGB) as opaque RGBA in `dst`, which holds `dst.len() / 4` pixels.
pub fn expand_rgb(src: &[u8], dst: &mut [u8]) {
    fast::expand_rgb(src, dst);
}

/// Whether every pixel of `rgba` is fully opaque.
pub fn opaque(rgba: &[u8]) -> bool {
    fast::opaque(rgba)
}

/// Row `out` (RGBA) of the `k × k` box average of the `k = rows.len()` input
/// rows under it (RGBA, `k` times as wide), rounded half up ([`box_value`]),
/// and whether every pixel of `rows` is fully opaque. The SIMD kernels for
/// `k` 1 and 2 tell that from the loads that copy or average the pixels; the
/// scalar kernel (`k` 3, the tail of a row that does not fill a vector: for
/// `k` 2 the odd last output pixel, and every row on the host) averages
/// first, then checks. When one is not, `out` averaged the pixels as they
/// are, not put over black.
pub fn box_row(rows: &[&[u8]], out: &mut [u8]) -> bool {
    if let [row] = rows {
        fast::copy_opaque(&row[..out.len()], out)
    } else {
        fast::box_row_opaque(rows, out)
    }
}

/// The first and last pixel at which the RGBA rows `a` and `b` differ, or
/// `None` when they are equal.
pub fn changed_span(a: &[u8], b: &[u8]) -> Option<(usize, usize)> {
    fast::changed_span(a, b)
}

/// Whether `row` equals `kept` (the same length); when it does not, `kept`
/// becomes `row`, copied from the first byte that differs (the comparison
/// stops there).
pub fn keep(row: &[u8], kept: &mut [u8]) -> bool {
    fast::keep(row, kept)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_a_box_half_up() {
        assert_eq!(box_value(0, 2), 0);
        assert_eq!(box_value(1, 2), 0);
        assert_eq!(box_value(2, 2), 1);
        assert_eq!(box_value(1020, 2), 255);
        assert_eq!(box_value(4, 3), 0);
        assert_eq!(box_value(5, 3), 1);
        assert_eq!(box_value(9 * 255, 3), 255);
        assert_eq!(box_value(17, 1), 17);
        for k in 1..=3 {
            let area = (k * k) as u32;
            for sum in 0..=area * 255 {
                let exact = f64::from(sum) / f64::from(area);
                assert_eq!(
                    f64::from(box_value(sum, k)),
                    (exact + 0.5).floor(),
                    "k {k} sum {sum}"
                );
            }
        }
    }

    #[test]
    fn expands_rgb_to_opaque_rgba() {
        let src = [1, 2, 3, 4, 5, 6];
        let mut dst = [0; 8];
        expand_rgb(&src, &mut dst);
        assert_eq!(dst, [1, 2, 3, 255, 4, 5, 6, 255]);
    }

    #[test]
    fn opacity_looks_at_alpha_only() {
        assert!(opaque(&[0, 0, 0, 255, 9, 9, 9, 255]));
        assert!(!opaque(&[0, 0, 0, 255, 9, 9, 9, 254]));
        assert!(opaque(&[]));
    }

    #[test]
    fn box_averages_each_block() {
        let top = [
            0, 10, 20, 255, 2, 10, 21, 255, 100, 0, 0, 255, 101, 0, 0, 255,
        ];
        let bottom = [
            1, 10, 20, 255, 3, 10, 21, 255, 100, 0, 0, 255, 100, 0, 0, 255,
        ];
        let mut out = [0; 8];
        assert!(box_row(&[&top, &bottom], &mut out));
        // (0+2+1+3+2)/4 = 2, (20+21+20+21+2)/4 = 21, (100+101+100+100+2)/4 = 100.
        assert_eq!(out, [2, 10, 21, 255, 100, 0, 0, 255]);
        let row = [7, 8, 9, 255];
        let mut one = [0; 4];
        assert!(box_row(&[&row], &mut one));
        assert_eq!(one, row);
    }

    #[test]
    fn the_box_says_whether_every_pixel_under_it_is_opaque() {
        let opaque_row = [9u8, 9, 9, 255].repeat(6);
        for (row, pixel) in [(0, 0), (1, 5), (2, 2)] {
            let mut rows = [opaque_row.clone(), opaque_row.clone(), opaque_row.clone()];
            let mut out = [0; 24];
            for k in 1..=3 {
                let lines: Vec<&[u8]> = rows[..k].iter().map(Vec::as_slice).collect();
                assert!(box_row(&lines, &mut out[..24 / k / 4 * 4]), "k {k}");
            }
            rows[row][pixel * 4 + 3] = 254;
            for k in row + 1..=3 {
                let lines: Vec<&[u8]> = rows[..k].iter().map(Vec::as_slice).collect();
                assert!(
                    !box_row(&lines, &mut out[..24 / k / 4 * 4]),
                    "k {k}, row {row}"
                );
            }
        }
    }

    #[test]
    fn keeps_a_row_that_differs_and_says_whether_it_did() {
        let row: Vec<u8> = (0..150).map(|i| (i * 7) as u8).collect();
        let mut kept = row.clone();
        assert!(keep(&row, &mut kept));
        for at in [0, 1, 15, 16, 63, 64, 65, 127, 128, 149] {
            let mut kept = row.clone();
            kept[at] ^= 1;
            kept[149 - at / 2] ^= 2;
            assert!(!keep(&row, &mut kept), "{at}");
            assert_eq!(kept, row, "{at}");
        }
    }

    #[test]
    fn finds_the_first_and_last_changed_pixel() {
        let a = [0u8; 40];
        let mut b = a;
        assert_eq!(changed_span(&a, &b), None);
        b[9] = 1;
        assert_eq!(changed_span(&a, &b), Some((2, 2)));
        b[38] = 1;
        assert_eq!(changed_span(&a, &b), Some((2, 9)));
        b[0] = 1;
        assert_eq!(changed_span(&a, &b), Some((0, 9)));
    }
}
