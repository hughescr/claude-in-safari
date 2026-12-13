//! The nearest colour of a palette to a pixel by way of a table of cells:
//! exactly [`Nearest::find`]'s answer (the least squared RGB distance, the
//! lowest index among equals), usually without searching.
//!
//! RGB space is cut into 32 × 32 × 32 cells of 8 × 8 × 8 colours (the top
//! five bits of each channel). The first pixel that falls in a cell fills it
//! in: the palette colours that can be the nearest to some colour of the cell
//! are found, and when there are at most [`MOST_CANDIDATES`] of them the cell
//! keeps them, so a pixel in it is scored against those alone; a cell with
//! more keeps none and its pixels are searched for in the whole palette
//! ([`Nearest`]).
//!
//! A colour `j` is left out of a cell only when another colour `i` beats it at
//! every colour `x` of the cell: `|x − j|² − |x − i|²` is linear in `x`, so its
//! least value over the cell is at the corner chosen channel by channel, and
//! `i` beats `j` everywhere when that least value is above 0, or is 0 and `i`
//! has the lower index (equal distances go to the lower index). The colour
//! nearest to the cell's centre is tried as `i` against every colour first;
//! then the colours left are tried against each other. The nearest colour of
//! any pixel of the cell is never beaten everywhere, so it is always kept, and
//! scoring the kept colours with the same rule finds it.
//!
//! The kept colours are packed `[r, g, b, index]`, four to a 16-byte group, so
//! a group is scored at once in WebAssembly SIMD (absolute differences, then
//! `i32x4.dot_i16x8_s` to square and add them), or one by one in the scalar
//! version the host's tests run. A cell's unused places repeat its first
//! colour, which changes no least score.

use crate::memory::{self, OutOfMemory};
use crate::nearest::Nearest;

/// The most colours a cell keeps: two groups of four.
pub const MOST_CANDIDATES: usize = 8;

/// Bits of each channel dropped to make the cell coordinate.
const SHIFT: u32 = 3;

/// The cells along one channel.
const SIDE: usize = 256 >> SHIFT;

/// How many colours, after the first test, are tried against each other at
/// most; past this the cell is searched in the whole palette.
const MOST_TRIED: usize = 32;

/// The state of a cell no pixel has fallen in yet.
const UNFILLED: u16 = 0;

/// How many colours a cell whose pixels are searched for in the whole palette
/// keeps, as its state says it.
const SEARCHED: u16 = 0xFF;

/// A palette's cells, filled in as pixels fall in them.
pub struct Cells {
    colors: Vec<[u8; 3]>,
    /// The palette's indices in order of green, and their greens.
    by_green: Vec<u8>,
    greens: Vec<u8>,
    /// Per cell: how many colours it keeps (or [`SEARCHED`]) times 256, plus
    /// the index of its first; [`UNFILLED`] until a pixel falls in it. A cell
    /// that keeps one colour is answered from here alone.
    state: Vec<u16>,
    /// Per cell: its colours packed `[r, g, b, index]`, eight places.
    groups: Vec<[u8; 4 * MOST_CANDIDATES]>,
}

/// The colours of one cell, as coordinates in RGB space.
#[derive(Clone, Copy)]
struct Bounds {
    low: [i32; 3],
    high: [i32; 3],
}

impl Cells {
    /// The cells of the palette `colors` (at most 256), none filled yet
    /// (1 MiB and 64 KiB of tables).
    pub fn new(colors: &[[u8; 3]]) -> Result<Self, OutOfMemory> {
        Ok(Self::with_tables(
            colors,
            memory::filled(SIDE * SIDE * SIDE, UNFILLED)?,
            memory::filled(SIDE * SIDE * SIDE, [0; 4 * MOST_CANDIDATES])?,
        ))
    }

    /// The cells of the palette `colors` with the tables `state` and
    /// `groups`.
    fn with_tables(
        colors: &[[u8; 3]],
        state: Vec<u16>,
        groups: Vec<[u8; 4 * MOST_CANDIDATES]>,
    ) -> Self {
        let colors = colors[..colors.len().min(256)].to_vec();
        let mut by_green: Vec<u8> = (0..colors.len()).map(|i| i as u8).collect();
        by_green.sort_by_key(|&i| (colors[usize::from(i)][1], i));
        let greens = by_green
            .iter()
            .map(|&i| colors[usize::from(i)][1])
            .collect();
        Cells {
            colors,
            by_green,
            greens,
            state,
            groups,
        }
    }

    /// The cells of the palette `colors`, which is this one with the entries
    /// `changed` says changed or added (at most 256 colours): a copy of these
    /// cells in which every filled cell that keeps a changed entry, or that a
    /// changed entry might be the nearest colour somewhere in, is unfilled
    /// again, so every answer is the new palette's. A cell that keeps none of
    /// them is right for the entries that did not change (each one it left out
    /// is beaten everywhere in it by one it keeps, by transitivity, and those
    /// are the same colours), so it is kept when every changed entry is beaten
    /// everywhere in it by one of its colours; a cell searched in the whole
    /// palette stays so (the search is the new palette's).
    pub fn patched(&self, colors: &[[u8; 3]], changed: &[bool; 256]) -> Result<Self, OutOfMemory> {
        let mut state = Vec::new();
        memory::reserve_exact(&mut state, self.state.len())?;
        state.extend_from_slice(&self.state);
        let mut groups = Vec::new();
        memory::reserve_exact(&mut groups, self.groups.len())?;
        groups.extend_from_slice(&self.groups);
        let mut cells = Self::with_tables(colors, state, groups);
        let fresh: Vec<usize> = (0..cells.colors.len()).filter(|&i| changed[i]).collect();
        for cell in 0..cells.state.len() {
            let kept = cells.state[cell] >> 8;
            if cells.state[cell] == UNFILLED || kept == SEARCHED {
                continue;
            }
            if cells.stale(cell, usize::from(kept), changed, &fresh) {
                cells.state[cell] = UNFILLED;
            }
        }
        Ok(cells)
    }

    /// Whether filled `cell`, which keeps `kept` colours, keeps a changed
    /// entry, or has a changed entry (of `fresh`) that none of its colours
    /// beats everywhere in it.
    fn stale(&self, cell: usize, kept: usize, changed: &[bool; 256], fresh: &[usize]) -> bool {
        let places = &self.groups[cell];
        let keeps = || (0..kept).map(|place| usize::from(places[4 * place + 3]));
        if keeps().any(|index| changed[index]) {
            return true;
        }
        let bounds = bounds_of(cell);
        fresh
            .iter()
            .any(|&new| !keeps().any(|index| beats(&self.colors, index, new, &bounds)))
    }

    /// The index of the colour nearest to `pixel` (RGB), the lowest among
    /// equals, as `nearest` (the same palette's search) finds it; 0 for an
    /// empty palette.
    #[cfg(test)]
    pub fn find(&mut self, pixel: [u8; 3], nearest: &Nearest) -> u8 {
        (self.find_key(pixel, nearest) & 0xFF) as u8
    }

    /// [`Cells::find`]'s colour as `squared distance << 8 | index` (the
    /// scores pick it by, so the distance comes at no cost); 0 for an empty
    /// palette.
    pub fn find_key(&mut self, pixel: [u8; 3], nearest: &Nearest) -> u32 {
        let cell = cell_of(pixel);
        let mut state = self.state[cell];
        if state == UNFILLED {
            state = self.fill(cell, nearest);
        }
        match state >> 8 {
            1 => {
                let index = state & 0xFF;
                let color = self.colors[usize::from(index)];
                let distance: u32 = (0..3)
                    .map(|c| u32::from(color[c].abs_diff(pixel[c])).pow(2))
                    .sum();
                distance << 8 | u32::from(index)
            }
            SEARCHED => nearest.find_key(pixel),
            kept => {
                let group = &self.groups[cell];
                let mut best = group_best(&group[..16], pixel);
                if kept > 4 {
                    best = best.min(group_best(&group[16..], pixel));
                }
                best
            }
        }
    }

    /// Find the colours of `cell` that can be the nearest, keep them, and
    /// give its state.
    fn fill(&mut self, cell: usize, nearest: &Nearest) -> u16 {
        let kept = match self.candidates(cell, nearest) {
            Some(kept) if !kept.is_empty() && kept.len() <= MOST_CANDIDATES => kept,
            _ => {
                self.state[cell] = SEARCHED << 8;
                return SEARCHED << 8;
            }
        };
        let group = &mut self.groups[cell];
        for place in 0..MOST_CANDIDATES {
            let index = kept.get(place).copied().unwrap_or(kept[0]);
            let [r, g, b] = self.colors[index];
            group[4 * place..4 * place + 4].copy_from_slice(&[r, g, b, index as u8]);
        }
        let state = (kept.len() as u16) << 8 | kept[0] as u16;
        self.state[cell] = state;
        state
    }

    /// The colours of `cell` that no other colour beats everywhere in it, or
    /// `None` when more than [`MOST_TRIED`] are left after the first test.
    fn candidates(&self, cell: usize, nearest: &Nearest) -> Option<Vec<usize>> {
        if self.colors.is_empty() {
            return None;
        }
        let bounds = bounds_of(cell);
        let centre = bounds.low.map(|low| (low + (1 << (SHIFT - 1))) as u8);
        let first = usize::from(nearest.find(centre));
        let mut tried = Vec::with_capacity(MOST_TRIED);
        tried.push(first);
        for j in self.green_window(first, &bounds) {
            if j != first && !beats(&self.colors, first, j, &bounds) {
                if tried.len() == MOST_TRIED {
                    return None;
                }
                tried.push(j);
            }
        }
        Some(
            tried
                .iter()
                .copied()
                .filter(|&j| {
                    !tried
                        .iter()
                        .any(|&i| i != j && beats(&self.colors, i, j, &bounds))
                })
                .collect(),
        )
    }

    /// The colours whose green is near enough the cell's to be nearer than
    /// colour `first` to some colour of the cell: a colour whose green alone
    /// is farther from every colour of the cell than `first` can be (at the
    /// cell's corner farthest from it) is beaten by `first` everywhere.
    fn green_window(&self, first: usize, bounds: &Bounds) -> impl Iterator<Item = usize> + '_ {
        let color = self.colors[first].map(i32::from);
        let farthest: i32 = (0..3)
            .map(|c| {
                let d = (color[c] - bounds.low[c]).max(bounds.high[c] - color[c]);
                d * d
            })
            .sum();
        let reach = isqrt(farthest);
        let low = (bounds.low[1] - reach).max(0);
        let high = (bounds.high[1] + reach).min(255);
        let from = self.greens.partition_point(|&g| i32::from(g) < low);
        let to = self.greens.partition_point(|&g| i32::from(g) <= high);
        self.by_green[from..to].iter().map(|&i| usize::from(i))
    }
}

/// The largest integer whose square is at most `n` (`n` ≥ 0).
fn isqrt(n: i32) -> i32 {
    let mut root = f64::from(n).sqrt() as i32;
    while root * root > n {
        root -= 1;
    }
    while (root + 1) * (root + 1) <= n {
        root += 1;
    }
    root
}

/// Whether colour `i` is nearer than colour `j`, or as near with the lower
/// index, to every colour of the cell.
fn beats(colors: &[[u8; 3]], i: usize, j: usize, bounds: &Bounds) -> bool {
    let (ci, cj) = (colors[i].map(i32::from), colors[j].map(i32::from));
    // |x − j|² − |x − i|² = |j|² − |i|² − 2 x·(j − i), least at the corner
    // where each channel is high when j − i is positive there.
    let mut least: i32 = (0..3).map(|c| cj[c] * cj[c] - ci[c] * ci[c]).sum();
    for c in 0..3 {
        let d = cj[c] - ci[c];
        let x = if d > 0 { bounds.high[c] } else { bounds.low[c] };
        least -= 2 * x * d;
    }
    least > 0 || (least == 0 && i < j)
}

/// The cell `pixel` falls in.
pub fn cell_of(pixel: [u8; 3]) -> usize {
    let [r, g, b] = pixel.map(|c| usize::from(c >> SHIFT));
    (r * SIDE + g) * SIDE + b
}

fn bounds_of(cell: usize) -> Bounds {
    let low = [cell / (SIDE * SIDE), cell / SIDE % SIDE, cell % SIDE].map(|c| (c << SHIFT) as i32);
    Bounds {
        low,
        high: low.map(|l| l + (1 << SHIFT) - 1),
    }
}

/// The least (squared distance << 8 | index) of the four colours of `group`
/// (`[r, g, b, index]` each) to `pixel`, one by one: the scalar twin of the
/// SIMD version, which a SIMD build does not call.
#[cfg_attr(
    all(target_arch = "wasm32", target_feature = "simd128"),
    allow(dead_code)
)]
fn scalar_group_best(group: &[u8], pixel: [u8; 3]) -> u32 {
    group
        .as_chunks::<4>()
        .0
        .iter()
        .map(|place| {
            let distance: u32 = (0..3)
                .map(|c| u32::from(place[c].abs_diff(pixel[c])).pow(2))
                .sum();
            distance << 8 | u32::from(place[3])
        })
        .min()
        .unwrap_or(u32::MAX)
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn group_best(group: &[u8], pixel: [u8; 3]) -> u32 {
    scalar_group_best(group, pixel)
}

/// [`scalar_group_best`], the four colours at once.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn group_best(group: &[u8], pixel: [u8; 3]) -> u32 {
    use core::arch::wasm32::{
        i32x4_add, i32x4_dot_i16x8, i32x4_shl, i32x4_shuffle, u16x8_extend_high_u8x16,
        u16x8_extend_low_u8x16, u32x4_extract_lane, u32x4_min, u32x4_shr, u32x4_splat,
        u8x16_sub_sat, v128, v128_and, v128_load, v128_or,
    };
    let Some(group) = group.get(..16) else {
        return u32::MAX;
    };
    // SAFETY: `group` is 16 readable bytes; `v128_load` has no alignment
    // requirement.
    let places = unsafe { v128_load(group.as_ptr().cast::<v128>()) };
    let wanted = u32x4_splat(u32::from_le_bytes([pixel[0], pixel[1], pixel[2], 0]));
    // |place − pixel| per byte, the index byte cleared.
    let apart = v128_or(u8x16_sub_sat(places, wanted), u8x16_sub_sat(wanted, places));
    let apart = v128_and(apart, u32x4_splat(0x00FF_FFFF));
    // Squares summed in pairs: (r² + g², b² + 0) for places 0, 1 and 2, 3.
    let low = u16x8_extend_low_u8x16(apart);
    let high = u16x8_extend_high_u8x16(apart);
    let pairs_low = i32x4_dot_i16x8(low, low);
    let pairs_high = i32x4_dot_i16x8(high, high);
    let distance = i32x4_add(
        i32x4_shuffle::<0, 2, 4, 6>(pairs_low, pairs_high),
        i32x4_shuffle::<1, 3, 5, 7>(pairs_low, pairs_high),
    );
    let keys = v128_or(i32x4_shl(distance, 8), u32x4_shr(places, 24));
    let pairs = u32x4_min(keys, i32x4_shuffle::<2, 3, 0, 1>(keys, keys));
    let least = u32x4_min(pairs, i32x4_shuffle::<1, 0, 3, 2>(pairs, pairs));
    u32x4_extract_lane::<0>(least)
}

#[cfg(test)]
mod tests;
