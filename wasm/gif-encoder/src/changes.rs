//! Which pixels of a rectangle differ from the frame before ([`ChangeMap`]):
//! one bit per pixel, found in one pass over the pixels, so that what comes
//! after (counting them, finding the ones a sample takes, matching the frame)
//! reads the bits instead of the pixels. Four pixels are compared at once in
//! WebAssembly SIMD (`i32x4.eq` and its bitmask, so a pixel is changed when
//! any of its four bytes is), or one by one in the scalar version the host's
//! tests run; both give the same bits.

use crate::memory::{self, OutOfMemory};

const RGBA: usize = 4;

/// Bytes of four pixels.
const BLOCK: usize = 4 * RGBA;

/// Pixels per word of the map.
pub const WORD: usize = 64;

/// Bit `k` set when pixel `k` of the (up to) four pixels of `row` differs
/// from that of `before`, one by one: the scalar twin of the SIMD version,
/// which a SIMD build does not call for whole blocks.
fn scalar_mask(row: &[u8], before: &[u8]) -> u64 {
    let (row, before) = (row.as_chunks::<RGBA>().0, before.as_chunks::<RGBA>().0);
    (0..4)
        .filter(|&k| row.get(k) != before.get(k))
        .fold(0, |mask, k| mask | 1 << k)
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn mask(row: &[u8; BLOCK], before: &[u8; BLOCK]) -> u64 {
    scalar_mask(row, before)
}

/// [`scalar_mask`], the four pixels at once.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn mask(row: &[u8; BLOCK], before: &[u8; BLOCK]) -> u64 {
    use core::arch::wasm32::{i32x4_bitmask, i32x4_eq, v128, v128_load};
    // SAFETY: both are 16 readable bytes; `v128_load` has no alignment
    // requirement.
    let same = unsafe {
        i32x4_eq(
            v128_load(row.as_ptr().cast::<v128>()),
            v128_load(before.as_ptr().cast::<v128>()),
        )
    };
    u64::from(!i32x4_bitmask(same) & 0xF)
}

/// Which pixels of a rectangle changed: bit `x % 64` of word `x / 64` of a
/// row is set when the pixel in column `x` differs from the frame before.
pub struct ChangeMap {
    words_per_row: usize,
    words: Vec<u64>,
    /// How many pixels of each row changed.
    per_row: Vec<usize>,
}

impl ChangeMap {
    /// The map of `rows`, `height` of them: pairs of RGBA rows of `width`
    /// pixels, the frame's and the frame before's.
    pub fn new<'a>(
        width: usize,
        height: usize,
        rows: impl Iterator<Item = (&'a [u8], &'a [u8])>,
    ) -> Result<Self, OutOfMemory> {
        let words_per_row = width.div_ceil(WORD);
        let mut map = ChangeMap {
            words_per_row,
            words: Vec::new(),
            per_row: Vec::new(),
        };
        memory::reserve_exact(&mut map.words, words_per_row * height)?;
        memory::reserve_exact(&mut map.per_row, height)?;
        for (row, before) in rows.take(height) {
            let start = map.words.len();
            map.words.resize(start + words_per_row, 0);
            let words = &mut map.words[start..];
            let (whole, rest) = row.as_chunks::<BLOCK>();
            let (whole_before, rest_before) = before.as_chunks::<BLOCK>();
            for (block, (a, b)) in whole.iter().zip(whole_before).enumerate() {
                words[block / 16] |= mask(a, b) << (block % 16 * 4);
            }
            let block = whole.len();
            if let Some(word) = words.get_mut(block / 16) {
                *word |= scalar_mask(rest, rest_before) << (block % 16 * 4);
            }
            map.per_row
                .push(words.iter().map(|w| w.count_ones() as usize).sum());
        }
        Ok(map)
    }

    /// How many pixels changed.
    pub fn total(&self) -> usize {
        self.per_row.iter().sum()
    }

    /// The words of row `y` (from 0).
    pub fn row(&self, y: usize) -> &[u64] {
        &self.words[y * self.words_per_row..(y + 1) * self.words_per_row]
    }

    /// Call `found(y, x)` with the row and column (in the rectangle) of each
    /// changed pixel whose ordinal, counting every changed pixel from 0 row by
    /// row, is one of `ordinals`, which increase. An ordinal past the last
    /// changed pixel finds nothing.
    pub fn select(
        &self,
        ordinals: impl Iterator<Item = usize>,
        mut found: impl FnMut(usize, usize),
    ) {
        let mut wanted = ordinals.peekable();
        let mut seen = 0;
        for (y, &count) in self.per_row.iter().enumerate() {
            if wanted.peek().is_none_or(|&n| n >= seen + count) {
                seen += count;
                continue;
            }
            for (w, &word) in self.row(y).iter().enumerate() {
                let ones = word.count_ones() as usize;
                while let Some(n) = wanted.next_if(|&n| n < seen + ones) {
                    found(y, w * WORD + nth_bit(word, n - seen));
                }
                seen += ones;
            }
        }
    }
}

/// The position of the `n`th (from 0) set bit of `word`, which has more.
fn nth_bit(mut word: u64, n: usize) -> usize {
    for _ in 0..n {
        word &= word - 1;
    }
    word.trailing_zeros() as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Rows of `width` pixels, and the rows before them, differing where
    /// `changed(x, y)` says.
    fn frames(
        width: usize,
        height: usize,
        changed: impl Fn(usize, usize) -> bool,
    ) -> (Vec<u8>, Vec<u8>) {
        let before: Vec<u8> = (0..width * height * RGBA).map(|i| (i * 7) as u8).collect();
        let mut now = before.clone();
        for y in 0..height {
            for x in (0..width).filter(|&x| changed(x, y)) {
                // Each byte of the pixel in turn, so a change in any byte counts.
                now[(y * width + x) * RGBA + (x + y) % RGBA] ^= 0x10;
            }
        }
        (now, before)
    }

    #[test]
    fn maps_counts_and_selects_the_changed_pixels() {
        type Changed = fn(usize, usize) -> bool;
        let patterns: [(&str, Changed); 5] = [
            ("none", |_, _| false),
            ("all", |_, _| true),
            ("every third", |x, y| (x + y) % 3 == 0),
            ("a run", |x, _| (5..71).contains(&x)),
            ("the last", |x, y| x == 136 && y == 2),
        ];
        for width in [1, 3, 4, 5, 15, 16, 17, 63, 64, 65, 137] {
            for (name, changed) in patterns {
                let (now, before) = frames(width, 3, changed);
                let stride = width * RGBA;
                let rows = now.chunks(stride).zip(before.chunks(stride));
                let map = ChangeMap::new(width, 3, rows).unwrap();
                let cells: Vec<(usize, usize)> = (0..3)
                    .flat_map(|y| (0..width).map(move |x| (y, x)))
                    .filter(|&(y, x)| changed(x, y))
                    .collect();
                assert_eq!(map.total(), cells.len(), "{name}, {width}");
                for (y, x) in (0..3).flat_map(|y| (0..width).map(move |x| (y, x))) {
                    let bit = map.row(y)[x / WORD] >> (x % WORD) & 1;
                    assert_eq!(bit == 1, changed(x, y), "{name}, {width}: ({x}, {y})");
                }
                let select = |ordinals: Vec<usize>| {
                    let mut found = Vec::new();
                    map.select(ordinals.into_iter(), |y, x| found.push((y, x)));
                    found
                };
                assert_eq!(
                    select((0..=cells.len()).collect()),
                    cells,
                    "{name}, {width}"
                );
                let odd: Vec<usize> = (1..cells.len()).step_by(2).collect();
                let want: Vec<(usize, usize)> = odd.iter().map(|&n| cells[n]).collect();
                assert_eq!(select(odd), want, "{name}, {width}: every other");
            }
        }
    }

    #[test]
    fn a_mask_has_a_bit_per_changed_pixel() {
        let (now, before) = frames(4, 1, |x, _| x == 1 || x == 3);
        let block = |pixels: &[u8]| pixels.as_chunks::<BLOCK>().0[0];
        assert_eq!(mask(&block(&now), &block(&before)), 0b1010);
        assert_eq!(scalar_mask(&now, &before), 0b1010);
        assert_eq!(nth_bit(0b1010, 0), 1);
        assert_eq!(nth_bit(0b1010, 1), 3);
    }
}
