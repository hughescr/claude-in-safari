//! The nearest colour of a palette to a pixel: the entry with the least squared
//! RGB distance, the lowest index among equals — exactly the error the encoder
//! measures (`stream::squared_error`).
//!
//! The palette's colours are sorted by green and kept in blocks of four
//! ([`Block`]), each with the range of green it covers. A search starts at the
//! block where the pixel's green falls and works outwards in both directions,
//! and stops in a direction at the first block whose green alone is farther
//! from the pixel than the nearest colour found so far (every block past it
//! is farther still). Within a block the four distances are computed at once
//! in WebAssembly SIMD (two `i32x4.dot_i16x8_s`), or one by one in the scalar
//! version the host's tests run; both visit the same blocks and keep the least
//! (distance, index), so they answer alike.

const LANES: usize = 4;

/// A colour that pads the last block; never nearer than a real colour (its
/// channels are out of range).
const FAR: i16 = 1024;

/// Four palette colours: `rg` interleaves their red and green, `b` their blue
/// with zeros, as the SIMD search reads them.
#[derive(Clone, Copy)]
struct Block {
    rg: [i16; 2 * LANES],
    b: [i16; 2 * LANES],
    index: [u32; LANES],
    green: (i32, i32),
}

/// A palette prepared for nearest-colour searches.
pub struct Nearest {
    blocks: Vec<Block>,
    /// The block to start from, for each green.
    start: [u8; 256],
}

impl Nearest {
    /// The palette `colors` (at most 256), prepared.
    pub fn new(colors: &[[u8; 3]]) -> Self {
        let mut order: Vec<usize> = (0..colors.len().min(256)).collect();
        order.sort_by_key(|&i| (colors[i][1], i));
        let blocks: Vec<Block> = order
            .chunks(LANES)
            .map(|chunk| {
                let mut block = Block {
                    rg: [FAR; 2 * LANES],
                    b: [0; 2 * LANES],
                    index: [u32::from(u8::MAX); LANES],
                    green: (i32::MAX, i32::MIN),
                };
                for (lane, &i) in chunk.iter().enumerate() {
                    let [r, g, b] = colors[i].map(i16::from);
                    block.rg[2 * lane] = r;
                    block.rg[2 * lane + 1] = g;
                    block.b[2 * lane] = b;
                    block.index[lane] = i as u32;
                    block.green = (block.green.0.min(g.into()), block.green.1.max(g.into()));
                }
                if chunk.len() < LANES {
                    for lane in chunk.len()..LANES {
                        block.b[2 * lane] = FAR;
                    }
                }
                block
            })
            .collect();
        let mut start = [0u8; 256];
        for (green, slot) in start.iter_mut().enumerate() {
            let at = blocks
                .iter()
                .position(|b| b.green.1 >= green as i32)
                .unwrap_or(blocks.len().saturating_sub(1));
            *slot = at as u8;
        }
        Nearest { blocks, start }
    }

    /// The index of the colour nearest to `pixel` (RGB), the lowest among
    /// equals; 0 for an empty palette.
    pub fn find(&self, pixel: [u8; 3]) -> u8 {
        (self.find_key(pixel) & 0xFF) as u8
    }

    /// [`Nearest::find`]'s colour as `squared distance << 8 | index`; 0 for
    /// an empty palette.
    pub fn find_key(&self, pixel: [u8; 3]) -> u32 {
        let green = i32::from(pixel[1]);
        // The least (distance << 8 | index) seen so far.
        let mut best = u32::MAX;
        let first = usize::from(self.start[usize::from(pixel[1])]);
        let (mut up, mut down) = (first, first);
        let (mut up_open, mut down_open) = (up < self.blocks.len(), true);
        while up_open || down_open {
            if up_open {
                let block = &self.blocks[up];
                if gap(block, green) > best >> 8 {
                    up_open = false;
                } else {
                    best = best.min(block_best(block, pixel));
                    up += 1;
                    up_open = up < self.blocks.len();
                }
            }
            if down_open {
                if down == 0 {
                    down_open = false;
                } else {
                    let block = &self.blocks[down - 1];
                    if gap(block, green) > best >> 8 {
                        down_open = false;
                    } else {
                        best = best.min(block_best(block, pixel));
                        down -= 1;
                    }
                }
            }
        }
        if best == u32::MAX {
            return 0;
        }
        best
    }
}

/// The squared distance in green alone from `green` to the nearest colour of
/// `block`: no colour of it, nor of any block past it, is nearer than this.
fn gap(block: &Block, green: i32) -> u32 {
    let (low, high) = block.green;
    let d = (low - green).max(green - high).max(0);
    (d * d) as u32
}

/// The least (distance << 8 | index) of the colours of `block` to `pixel`, one
/// by one: the scalar twin of the SIMD version, which a SIMD build does not call.
#[cfg_attr(
    all(target_arch = "wasm32", target_feature = "simd128"),
    allow(dead_code)
)]
fn scalar_block_best(block: &Block, pixel: [u8; 3]) -> u32 {
    let [r, g, b] = pixel.map(i32::from);
    (0..LANES)
        .map(|lane| {
            let dr = i32::from(block.rg[2 * lane]) - r;
            let dg = i32::from(block.rg[2 * lane + 1]) - g;
            let db = i32::from(block.b[2 * lane]) - b;
            (((dr * dr + dg * dg + db * db) as u32) << 8) | block.index[lane]
        })
        .min()
        .unwrap_or(u32::MAX)
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn block_best(block: &Block, pixel: [u8; 3]) -> u32 {
    scalar_block_best(block, pixel)
}

/// [`scalar_block_best`], the four colours at once.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn block_best(block: &Block, pixel: [u8; 3]) -> u32 {
    use core::arch::wasm32::{
        i16x8, i16x8_sub, i32x4_add, i32x4_dot_i16x8, i32x4_shl, i32x4_shuffle, u32x4,
        u32x4_extract_lane, u32x4_min, v128, v128_load, v128_or,
    };
    let [r, g, b] = pixel.map(i16::from);
    // SAFETY: each array is 16 readable bytes; `v128_load` has no alignment requirement.
    let (rg, bb) = unsafe {
        (
            v128_load(block.rg.as_ptr().cast::<v128>()),
            v128_load(block.b.as_ptr().cast::<v128>()),
        )
    };
    let drg = i16x8_sub(rg, i16x8(r, g, r, g, r, g, r, g));
    let db = i16x8_sub(bb, i16x8(b, 0, b, 0, b, 0, b, 0));
    let distance = i32x4_add(i32x4_dot_i16x8(drg, drg), i32x4_dot_i16x8(db, db));
    let [i0, i1, i2, i3] = block.index;
    let keys = v128_or(i32x4_shl(distance, 8), u32x4(i0, i1, i2, i3));
    let pairs = u32x4_min(keys, i32x4_shuffle::<2, 3, 0, 1>(keys, keys));
    let least = u32x4_min(pairs, i32x4_shuffle::<1, 0, 3, 2>(pairs, pairs));
    u32x4_extract_lane::<0>(least)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The nearest colour by definition: every colour tried.
    fn brute_force(colors: &[[u8; 3]], pixel: [u8; 3]) -> u8 {
        let distance = |c: &[u8; 3]| -> u32 {
            (0..3)
                .map(|i| u32::from(c[i].abs_diff(pixel[i])).pow(2))
                .sum()
        };
        (0..colors.len())
            .min_by_key(|&i| (distance(&colors[i]), i))
            .unwrap_or(0) as u8
    }

    struct Random(u64);

    impl Random {
        fn byte(&mut self) -> u8 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 >> 32) as u8
        }

        fn colour(&mut self) -> [u8; 3] {
            [self.byte(), self.byte(), self.byte()]
        }
    }

    #[test]
    fn finds_the_nearest_colour_lowest_index_first() {
        let mut random = Random(11);
        for size in [1, 2, 3, 4, 5, 17, 255, 256] {
            let mut colors: Vec<[u8; 3]> = (0..size).map(|_| random.colour()).collect();
            // Repeated colours and repeated greens, so ties happen.
            if size > 4 {
                colors[size - 1] = colors[0];
                colors[size - 2] = [colors[1][0] ^ 1, colors[1][1], colors[1][2]];
            }
            let nearest = Nearest::new(&colors);
            for _ in 0..3000 {
                let pixel = random.colour();
                assert_eq!(
                    nearest.find(pixel),
                    brute_force(&colors, pixel),
                    "palette of {size}, {pixel:?}"
                );
            }
            for &colour in &colors {
                assert_eq!(nearest.find(colour), brute_force(&colors, colour));
            }
        }
    }

    #[test]
    fn edge_colours() {
        let colors = [
            [0, 0, 0],
            [255, 255, 255],
            [0, 255, 0],
            [255, 0, 255],
            [128, 128, 128],
        ];
        let nearest = Nearest::new(&colors);
        for pixel in [
            [0, 0, 0],
            [255, 255, 255],
            [255, 0, 0],
            [0, 0, 255],
            [127, 128, 129],
            [1, 254, 1],
        ] {
            assert_eq!(
                nearest.find(pixel),
                brute_force(&colors, pixel),
                "{pixel:?}"
            );
        }
        assert_eq!(Nearest::new(&[]).find([1, 2, 3]), 0);
    }
}
