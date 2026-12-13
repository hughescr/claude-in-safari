//! PNG row unfiltering for the capture pass ([`crate::capture`]): a row as
//! stored (its filter type's residuals) and the row above it, unfiltered,
//! give the row's bytes. The row above the first is all zero.
//!
//! The kernels write the row out of place, into a buffer of its own: the
//! stored row stays where the inflater wrote it, which its back-references
//! still read. Each has a scalar version, which is what the host's
//! `cargo test` runs, and a WebAssembly SIMD (`simd128`) version, which the
//! shipped module runs:
//!
//! - **None** is a copy, **Up** 16 bytes at a time (any pixel size).
//! - **Sub** for 4-byte pixels (RGBA) is a prefix sum over each 16 bytes
//!   (four pixels) plus the pixel before them; for 3-byte pixels (RGB) it
//!   goes a pixel at a time.
//! - **Average** and **Paeth** depend on the pixel just written, a chain
//!   through the row, so they go a pixel (one 32-bit lane) at a time.
//!   Paeth's arithmetic is 16-bit and reduced to what the chain needs: every
//!   test of the pixel to the left is a compare with a bound worked out from
//!   the pixels above beforehand (`PaethTerms` in the SIMD kernels).
//! - **Paeth where the row above is flat** (4-byte pixels). Where a pixel of
//!   the row above equals the one to its left (`b = c`), Paeth's prediction
//!   is the pixel to the left (`a`): it is Sub there. So four pixels whose
//!   row above is flat that way are a Sub prefix sum, no Paeth arithmetic;
//!   on a screenshot that is most of a Paeth row.
//!
//! The SIMD versions hand whatever does not fill a whole vector to their
//! scalar twins, so the two give the same bytes; the TS tests check the
//! shipped module's results against references computed in the test
//! (`tests/unit/capture/gif-capture-pass.test.ts`).

/// The PNG filter types.
const NONE: u8 = 0;
const SUB: u8 = 1;
const UP: u8 = 2;
const AVERAGE: u8 = 3;
const PAETH: u8 = 4;

/// A filter type that is not one of the five.
#[derive(Debug, PartialEq, Eq)]
pub struct UnknownFilter;

/// One pixel of a row being unfiltered: its residuals and the pixel above
/// it, and where it is written.
type Pixel<'a, const B: usize> = ((&'a [u8; B], &'a [u8; B]), &'a mut [u8; B]);

/// The Paeth predictor of `a` (left), `b` (above) and `c` (above left).
pub fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let (a16, b16, c16) = (i16::from(a), i16::from(b), i16::from(c));
    let pa = (b16 - c16).abs();
    let pb = (a16 - c16).abs();
    let pc = (a16 + b16 - 2 * c16).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// The scalar kernels, generic over the bytes per pixel `B`; also each SIMD
/// kernel's tail. Each takes the stored row `src`, the row above `prev`
/// (unfiltered) and writes `dst`, all the same length, from byte `from` on (a
/// whole number of pixels; `dst` before it is already written).
pub mod scalar {
    /// The pixel of `row` that ends where `at` starts, or zero at the start.
    fn before<const B: usize>(row: &[u8], at: usize) -> [u8; B] {
        at.checked_sub(B)
            .and_then(|start| row.get(start..at))
            .and_then(|pixel| pixel.try_into().ok())
            .unwrap_or([0; B])
    }

    /// The pixels of `src`, `prev` and `dst` from `from` on, with the pixel
    /// of `dst` before `from` (`a`) and of `prev` (`c`).
    fn pixels<'a, const B: usize>(
        src: &'a [u8],
        prev: &'a [u8],
        dst: &'a mut [u8],
        from: usize,
    ) -> (impl Iterator<Item = super::Pixel<'a, B>>, [u8; B], [u8; B]) {
        let (a, c) = (before::<B>(dst, from), before::<B>(prev, from));
        let tail = |row: &'a [u8]| row.get(from..).unwrap_or_default().as_chunks::<B>().0;
        let dst = dst
            .get_mut(from..)
            .unwrap_or_default()
            .as_chunks_mut::<B>()
            .0;
        (tail(src).iter().zip(tail(prev)).zip(dst), a, c)
    }

    pub fn sub<const B: usize>(src: &[u8], prev: &[u8], dst: &mut [u8], from: usize) {
        let (pixels, mut a, _) = pixels::<B>(src, prev, dst, from);
        for ((x, _), out) in pixels {
            *out = std::array::from_fn(|i| x[i].wrapping_add(a[i]));
            a = *out;
        }
    }

    pub fn up(src: &[u8], prev: &[u8], dst: &mut [u8], from: usize) {
        let (src, prev) = (
            src.get(from..).unwrap_or_default(),
            prev.get(from..).unwrap_or_default(),
        );
        for ((out, &x), &b) in dst
            .get_mut(from..)
            .unwrap_or_default()
            .iter_mut()
            .zip(src)
            .zip(prev)
        {
            *out = x.wrapping_add(b);
        }
    }

    #[cfg_attr(
        all(target_arch = "wasm32", target_feature = "simd128"),
        expect(dead_code, reason = "the SIMD kernel does whole rows, no tail")
    )]
    pub fn average<const B: usize>(src: &[u8], prev: &[u8], dst: &mut [u8], from: usize) {
        let (pixels, mut a, _) = pixels::<B>(src, prev, dst, from);
        for ((x, b), out) in pixels {
            // The mean of two bytes, rounded down, fits a byte.
            *out = std::array::from_fn(|i| {
                x[i].wrapping_add(((u16::from(a[i]) + u16::from(b[i])) >> 1) as u8)
            });
            a = *out;
        }
    }

    pub fn paeth<const B: usize>(src: &[u8], prev: &[u8], dst: &mut [u8], from: usize) {
        let (pixels, mut a, mut c) = pixels::<B>(src, prev, dst, from);
        for ((x, b), out) in pixels {
            *out = std::array::from_fn(|i| x[i].wrapping_add(super::paeth(a[i], b[i], c[i])));
            a = *out;
            c = *b;
        }
    }

    /// Unfilter the whole row with filter type `filter` (`1..=4`; `0` and
    /// any other value are a copy, checked by the caller).
    #[cfg_attr(
        all(target_arch = "wasm32", target_feature = "simd128"),
        expect(
            dead_code,
            reason = "the shipped module unfilters with the SIMD kernels"
        )
    )]
    pub fn row<const B: usize>(filter: u8, src: &[u8], prev: &[u8], dst: &mut [u8]) {
        match filter {
            super::SUB => sub::<B>(src, prev, dst, 0),
            super::UP => up(src, prev, dst, 0),
            super::AVERAGE => average::<B>(src, prev, dst, 0),
            super::PAETH => paeth::<B>(src, prev, dst, 0),
            _ => dst.copy_from_slice(src),
        }
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use super::{scalar, Pixel, AVERAGE, PAETH, SUB, UP};
    use core::arch::wasm32::{
        i16x8_abs, i16x8_add, i16x8_ge, i16x8_gt, i16x8_le, i16x8_shr, i16x8_splat, i16x8_sub,
        i32x4_shuffle, i64x2_shuffle, i8x16_all_true, i8x16_eq, i8x16_shuffle,
        u16x8_extend_high_u8x16, u16x8_extend_low_u8x16, u16x8_splat, u32x4_extract_lane,
        u32x4_splat, u8x16_add, u8x16_avgr, u8x16_narrow_i16x8, u8x16_splat, u8x16_sub, v128,
        v128_and, v128_bitselect, v128_load, v128_or, v128_store, v128_xor,
    };

    const LANES: usize = 16;
    const RGBA: usize = 4;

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

    /// A pixel of `B` bytes (3 or 4) in every 32-bit lane, a 3-byte one
    /// with a fourth byte of 0.
    fn pixel<const B: usize>(bytes: &[u8; B]) -> v128 {
        let mut four = [0; RGBA];
        four[..B].copy_from_slice(bytes);
        u32x4_splat(u32::from_le_bytes(four))
    }

    pub fn up(src: &[u8], prev: &[u8], dst: &mut [u8]) {
        let mut at = 0;
        while at + LANES <= dst.len() {
            store(dst, at, u8x16_add(load(src, at), load(prev, at)));
            at += LANES;
        }
        scalar::up(src, prev, dst, at);
    }

    /// The four pixels `x`, each plus all of those before it, plus `left`
    /// (the pixel before them, in every lane).
    fn prefix_sum(x: v128, left: v128) -> v128 {
        let zero = u8x16_splat(0);
        let x = u8x16_add(
            x,
            i8x16_shuffle::<16, 16, 16, 16, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11>(x, zero),
        );
        let x = u8x16_add(
            x,
            i8x16_shuffle::<16, 16, 16, 16, 16, 16, 16, 16, 0, 1, 2, 3, 4, 5, 6, 7>(x, zero),
        );
        u8x16_add(x, left)
    }

    /// The last pixel of `value` in every lane.
    fn last_pixel(value: v128) -> v128 {
        i32x4_shuffle::<3, 3, 3, 3>(value, value)
    }

    pub fn sub(src: &[u8], prev: &[u8], dst: &mut [u8]) {
        let mut left = u8x16_splat(0);
        let mut at = 0;
        while at + LANES <= dst.len() {
            let out = prefix_sum(load(src, at), left);
            store(dst, at, out);
            left = last_pixel(out);
            at += LANES;
        }
        scalar::sub::<RGBA>(src, prev, dst, at);
    }

    /// Four pixels as two vectors of 16-bit lanes: pixels 0 and 1, pixels 2 and 3.
    fn widen(value: v128) -> (v128, v128) {
        (
            u16x8_extend_low_u8x16(value),
            u16x8_extend_high_u8x16(value),
        )
    }

    /// Four pixels (16-bit lanes, each in both halves of its vector) as 16 bytes.
    fn narrow(p: [v128; 4]) -> v128 {
        u8x16_narrow_i16x8(
            i64x2_shuffle::<0, 2>(p[0], p[1]),
            i64x2_shuffle::<0, 2>(p[2], p[3]),
        )
    }

    /// The pixels of a row, `B` bytes each, as `(residual, above)` and the
    /// pixel to write.
    fn pixels<'a, const B: usize>(
        src: &'a [u8],
        prev: &'a [u8],
        dst: &'a mut [u8],
    ) -> impl Iterator<Item = Pixel<'a, B>> {
        let above = src.as_chunks::<B>().0.iter().zip(prev.as_chunks::<B>().0);
        above.zip(dst.as_chunks_mut::<B>().0)
    }

    /// Write the first `B` bytes of `value` (its first 32-bit lane) to `out`.
    fn put<const B: usize>(value: v128, out: &mut [u8; B]) {
        out.copy_from_slice(&u32x4_extract_lane::<0>(value).to_le_bytes()[..B]);
    }

    /// Sub for 3-byte pixels, a pixel at a time.
    pub fn sub_pixels<const B: usize>(src: &[u8], prev: &[u8], dst: &mut [u8]) {
        let mut a = u8x16_splat(0);
        for ((x, _), out) in pixels::<B>(src, prev, dst) {
            a = u8x16_add(pixel(x), a);
            put(a, out);
        }
    }

    pub fn average<const B: usize>(src: &[u8], prev: &[u8], dst: &mut [u8]) {
        let one = u8x16_splat(1);
        let mut a = u8x16_splat(0);
        for ((x, b), out) in pixels::<B>(src, prev, dst) {
            let b = pixel(b);
            // (a + b) / 2 rounded down: rounded up, less the bit it rounded.
            let mean = u8x16_sub(u8x16_avgr(a, b), v128_and(v128_xor(a, b), one));
            a = u8x16_add(pixel(x), mean);
            put(a, out);
        }
    }

    /// What Paeth needs of one pixel that does not depend on the pixel to its
    /// left (`a`), 16-bit lanes; `x` is the residual, `b` above, `c` above
    /// left, `bc = b - c` and `pa = |p - a| = |b - c|`.
    ///
    /// The prediction is `a` when `pa ≤ |p - b| = |a - c|` and
    /// `pa ≤ |p - c| = |(a - c) + bc|`, that is when `a` is outside
    /// `(c - pa, c + pa)` and outside `(c - pa - bc, c + pa - bc)`; else it
    /// is `b` when `|a - c| ≤ |(a - c) + bc|`, that is `bc (2(a - c) + bc) ≥
    /// 0`: `2a ≥ 3c - b` when `bc > 0`, `2a ≤ 3c - b` when `bc < 0` (when
    /// `bc = 0`, `b = c`). So each test is `a` against a bound worked out
    /// here, off the chain through `a`.
    struct PaethTerms {
        x: v128,
        /// `c + pa`, `c - pa`, `c + pa - bc`, `c - pa - bc`.
        a_bounds: [v128; 4],
        /// `⌈(3c - b) / 2⌉` and `⌊(3c - b) / 2⌋`.
        b_bounds: [v128; 2],
        /// `bc > 0`.
        above_rises: v128,
        /// `(x + b) mod 256`, `(x + c) mod 256`.
        xb: v128,
        xc: v128,
    }

    impl PaethTerms {
        fn new(x: v128, b: v128, c: v128, byte: v128) -> Self {
            let bc = i16x8_sub(b, c);
            let pa = i16x8_abs(bc);
            let (high, low) = (i16x8_add(c, pa), i16x8_sub(c, pa));
            let k = i16x8_sub(i16x8_add(c, i16x8_add(c, c)), b);
            Self {
                x,
                a_bounds: [high, low, i16x8_sub(high, bc), i16x8_sub(low, bc)],
                b_bounds: [i16x8_shr(i16x8_add(k, i16x8_splat(1)), 1), i16x8_shr(k, 1)],
                above_rises: i16x8_gt(bc, i16x8_splat(0)),
                xb: v128_and(i16x8_add(x, b), byte),
                xc: v128_and(i16x8_add(x, c), byte),
            }
        }

        /// The pixel, given the pixel to its left `a` (16-bit lanes).
        fn pixel(&self, a: v128, byte: v128) -> v128 {
            let [high, low, high_c, low_c] = self.a_bounds;
            let take_a = v128_and(
                v128_or(i16x8_ge(a, high), i16x8_le(a, low)),
                v128_or(i16x8_ge(a, high_c), i16x8_le(a, low_c)),
            );
            let [up, down] = self.b_bounds;
            let take_b = v128_bitselect(i16x8_ge(a, up), i16x8_le(a, down), self.above_rises);
            let xa = v128_and(i16x8_add(self.x, a), byte);
            v128_bitselect(xa, v128_bitselect(self.xb, self.xc, take_b), take_a)
        }
    }

    /// Paeth for the four pixels whose residuals are `x`, pixels above `b`
    /// and above left `c`, a pixel at a time; `a` is the pixel before them
    /// (16-bit lanes).
    fn paeth_four(x: v128, b: v128, c: v128, a: v128, byte: v128) -> v128 {
        let (x, b, c) = (widen(x), widen(b), widen(c));
        // Pixel `j` of the four, in both halves.
        let terms = |j: usize| -> PaethTerms {
            let nth = |(low, high): (v128, v128)| match j {
                0 => i64x2_shuffle::<0, 0>(low, low),
                1 => i64x2_shuffle::<1, 1>(low, low),
                2 => i64x2_shuffle::<0, 0>(high, high),
                _ => i64x2_shuffle::<1, 1>(high, high),
            };
            PaethTerms::new(nth(x), nth(b), nth(c), byte)
        };
        let p0 = terms(0).pixel(a, byte);
        let p1 = terms(1).pixel(p0, byte);
        let p2 = terms(2).pixel(p1, byte);
        let p3 = terms(3).pixel(p2, byte);
        narrow([p0, p1, p2, p3])
    }

    /// Paeth for the four pixels whose residuals are `x`, pixels above `b`
    /// and above left `c`; `left` is the pixel before them, in every 32-bit
    /// lane.
    fn paeth_block(x: v128, b: v128, c: v128, left: v128, byte: v128) -> v128 {
        if i8x16_all_true(i8x16_eq(b, c)) {
            // b = c for all four: the prediction is the pixel to the left.
            prefix_sum(x, left)
        } else {
            paeth_four(x, b, c, u16x8_extend_low_u8x16(left), byte)
        }
    }

    /// The first pixel of a Paeth row (no left or above left: the
    /// prediction is the pixel above), in every 32-bit lane.
    fn paeth_first(src: &[u8], prev: &[u8], dst: &mut [u8]) -> v128 {
        scalar::up(&src[..RGBA], &prev[..RGBA], &mut dst[..RGBA], 0);
        pixel::<RGBA>(dst[..RGBA].try_into().expect("4 bytes"))
    }

    pub fn paeth(src: &[u8], prev: &[u8], dst: &mut [u8]) {
        if dst.len() < RGBA {
            return;
        }
        let byte = u16x8_splat(0xFF);
        let mut left = paeth_first(src, prev, dst);
        let mut at = RGBA;
        while at + LANES <= dst.len() {
            let out = paeth_block(
                load(src, at),
                load(prev, at),
                load(prev, at - RGBA),
                left,
                byte,
            );
            store(dst, at, out);
            left = last_pixel(out);
            at += LANES;
        }
        scalar::paeth::<RGBA>(src, prev, dst, at);
    }

    /// Paeth a pixel at a time, for 3-byte pixels.
    pub fn paeth_pixels<const B: usize>(src: &[u8], prev: &[u8], dst: &mut [u8]) {
        let byte = u16x8_splat(0xFF);
        let (mut a, mut c) = (u16x8_splat(0), u16x8_splat(0));
        for ((x, b), out) in pixels::<B>(src, prev, dst) {
            let (x, b) = (
                u16x8_extend_low_u8x16(pixel(x)),
                u16x8_extend_low_u8x16(pixel(b)),
            );
            a = PaethTerms::new(x, b, c, byte).pixel(a, byte);
            c = b;
            put(u8x16_narrow_i16x8(a, a), out);
        }
    }

    /// Unfilter a row of `B`-byte pixels (3 or 4) with filter type `filter`
    /// (`1..=4`; `0` and any other value are a copy, checked by the caller).
    pub fn row<const B: usize>(filter: u8, src: &[u8], prev: &[u8], dst: &mut [u8]) {
        match (filter, B) {
            (SUB, RGBA) => sub(src, prev, dst),
            (SUB, _) => sub_pixels::<B>(src, prev, dst),
            (UP, _) => up(src, prev, dst),
            (AVERAGE, _) => average::<B>(src, prev, dst),
            (PAETH, RGBA) => paeth(src, prev, dst),
            (PAETH, _) => paeth_pixels::<B>(src, prev, dst),
            _ => dst.copy_from_slice(src),
        }
    }
}

/// Unfilter the stored row `src` (its bytes, without the filter type byte)
/// with filter type `filter`, `bpp` bytes per pixel (3 or 4), the row above
/// being `prev` (unfiltered), into `dst`; all three the same length.
pub fn unfilter(
    filter: u8,
    bpp: usize,
    src: &[u8],
    prev: &[u8],
    dst: &mut [u8],
) -> Result<(), UnknownFilter> {
    if filter > PAETH {
        return Err(UnknownFilter);
    }
    if filter == NONE {
        dst.copy_from_slice(src);
        return Ok(());
    }
    if bpp == 3 {
        fast::row::<3>(filter, src, prev, dst);
    } else {
        fast::row::<4>(filter, src, prev, dst);
    }
    Ok(())
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use simd as fast;

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
use scalar as fast;

#[cfg(test)]
mod tests;
