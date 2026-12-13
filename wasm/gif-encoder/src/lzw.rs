//! GIF's LZW compression of a frame's palette indices, greedy (each code is
//! the longest string the table holds), with the conventions of the `weezl`
//! encoder (the one the `gif` crate uses): a clear code first; codes least
//! significant bit first, `min_code_size + 1` bits wide at the start and one
//! bit wider each time the table's next code no longer fits (at most 12
//! bits); a clear code, and a fresh table, right after the code whose table
//! entry would be the 4,097th; the code of the last string, then the end code,
//! as wide as the decoder will read it after adding its last entry; padding to
//! a whole byte. Its bytes are `weezl` 0.1.12's wherever `weezl` matches every
//! entry it adds; `weezl` never matches the 17th different index it records
//! after any one prefix, so where a prefix is followed by more than 16
//! different indices this encoder matches longer strings and writes a stream
//! of its own, as valid (on 2056 × 1238 frames of pages, photos and video,
//! up to 0.3 % smaller, and once 1 byte larger).
//!
//! - **The string table** is an open-addressed hash table of 8,192 slots (32
//!   KiB, at most half full) keyed by (prefix code, next index).
//! - **Runs of one index** (a page's background, a transparent stretch) are
//!   followed without the hash table: for each index `a`, the codes of `aa`,
//!   `aaa`, … that the table holds are kept in order, so a string that is a
//!   run of `a` followed by more `a` jumps straight to the longest run of `a`
//!   the table holds that the input still matches. Where a run of the input
//!   ends is found once per run, 16 indices at a time in WebAssembly SIMD
//!   (`u8x16.eq` and its bitmask), or one at a time in the scalar version the
//!   host's tests run. A jump reads the input exactly as the plain loop would,
//!   so the codes written are the same ([`Lzw::encode_plain`] is the plain
//!   loop, kept for the tests).

use crate::memory::{self, OutOfMemory};

/// log2 of the slots in the string table's hash: twice the most entries a
/// table holds, so a probe always meets an empty slot or the key.
const SLOT_BITS: u32 = 13;

/// The most codes a GIF code table holds (12-bit codes).
const MAX_CODES: u32 = 1 << MAX_CODE_SIZE;

const MAX_CODE_SIZE: u32 = 12;

/// An empty slot. An entry is `key << 12 | code` and its code is at least 6
/// (the first code after the clear and end codes of a 2-bit minimum), so no
/// entry is 0.
const EMPTY: u32 = 0;

/// A reusable LZW encoder: its tables keep their memory from one frame to the
/// next.
pub struct Lzw {
    /// The string table: `(prefix << 8 | index) << 12 | code`, or [`EMPTY`].
    slots: Vec<u32>,
    /// For each index `a`, the codes the table holds for `a` repeated 2, 3, …
    /// times, in that order.
    runs: Vec<Vec<u16>>,
    /// The indices whose `runs` are not empty.
    touched: Vec<u8>,
}

/// Codes packed least significant bit first.
struct BitWriter<'a> {
    bits: u64,
    count: u32,
    out: &'a mut Vec<u8>,
    /// Whether memory for the output was refused (what followed was dropped).
    refused: bool,
}

impl BitWriter<'_> {
    fn put(&mut self, code: u32, size: u32) {
        self.bits |= u64::from(code) << self.count;
        self.count += size;
        if self.count >= 32 {
            self.write(&(self.bits as u32).to_le_bytes());
            self.bits >>= 32;
            self.count -= 32;
        }
    }

    /// Append `bytes`, making room first (growing as a push would).
    fn write(&mut self, bytes: &[u8]) {
        if self.out.len() + bytes.len() > self.out.capacity()
            && memory::reserve(self.out, bytes.len()).is_err()
        {
            self.refused = true;
            return;
        }
        self.out.extend_from_slice(bytes);
    }

    /// Write the bits left, padded to a whole byte.
    fn finish(mut self) -> Result<(), OutOfMemory> {
        while self.count > 0 {
            self.write(&[self.bits as u8]);
            self.bits >>= 8;
            self.count = self.count.saturating_sub(8);
        }
        if self.refused {
            Err(OutOfMemory)
        } else {
            Ok(())
        }
    }
}

/// The code table's state between codes: the next code to assign and the
/// width codes are written at.
struct Codes {
    min_code_size: u32,
    next: u32,
    size: u32,
}

impl Codes {
    fn new(min_code_size: u32) -> Self {
        Codes {
            min_code_size,
            next: (1 << min_code_size) + 2,
            size: min_code_size + 1,
        }
    }

    fn clear(&self) -> u32 {
        1 << self.min_code_size
    }

    /// Whether the table has room for another entry (the code after the last
    /// one assigned is written, but its entry is not kept: a clear follows).
    fn has_room(&self) -> bool {
        self.next < MAX_CODES
    }

    /// Count the entry just made, widen the codes when the next one no longer
    /// fits, and say whether the table is full and must be cleared.
    fn advance(&mut self) -> bool {
        self.next += 1;
        if self.next > 1 << self.size && self.size < MAX_CODE_SIZE {
            self.size += 1;
        }
        self.next > MAX_CODES
    }

    fn reset(&mut self) {
        *self = Codes::new(self.min_code_size);
    }
}

impl Lzw {
    pub fn new() -> Self {
        Lzw {
            slots: vec![EMPTY; 1 << SLOT_BITS],
            runs: vec![Vec::new(); 256],
            touched: Vec::new(),
        }
    }

    /// Append the LZW code stream of `indices` (each below `1 <<
    /// min_code_size`, which is 2 to 8) to `out`. Refused when memory for the
    /// output or the run codes cannot be had (`out` then holds part of it).
    pub fn encode(
        &mut self,
        indices: &[u8],
        min_code_size: u8,
        out: &mut Vec<u8>,
    ) -> Result<(), OutOfMemory> {
        self.encode_with(indices, min_code_size, out, true)
    }

    /// [`Lzw::encode`] without the run path: every string looked up in the
    /// hash table. The same bytes, more slowly.
    #[cfg(test)]
    pub fn encode_plain(
        &mut self,
        indices: &[u8],
        min_code_size: u8,
        out: &mut Vec<u8>,
    ) -> Result<(), OutOfMemory> {
        self.encode_with(indices, min_code_size, out, false)
    }

    fn reset_table(&mut self) {
        self.slots.fill(EMPTY);
        for &index in &self.touched {
            self.runs[usize::from(index)].clear();
        }
        self.touched.clear();
    }

    /// The slot holding the entry for `key`, or the empty slot where it goes.
    fn slot_of(&self, key: u32) -> (usize, Option<u32>) {
        let mask = self.slots.len() - 1;
        let mut slot = (key.wrapping_mul(0x9E37_79B1) >> (32 - SLOT_BITS)) as usize;
        loop {
            let entry = self.slots[slot];
            if entry == EMPTY {
                return (slot, None);
            }
            if entry >> MAX_CODE_SIZE == key {
                return (slot, Some(entry & (MAX_CODES - 1)));
            }
            slot = (slot + 1) & mask;
        }
    }

    fn encode_with(
        &mut self,
        indices: &[u8],
        min_code_size: u8,
        out: &mut Vec<u8>,
        runs: bool,
    ) -> Result<(), OutOfMemory> {
        self.reset_table();
        let mut codes = Codes::new(u32::from(min_code_size));
        let mut bits = BitWriter {
            bits: 0,
            count: 0,
            out,
            refused: false,
        };
        bits.put(codes.clear(), codes.size);
        let Some((&first, _)) = indices.split_first() else {
            bits.put(codes.clear() + 1, codes.size);
            return bits.finish();
        };
        let mut string = Prefix {
            code: u32::from(first),
            run: Some((first, 1)),
        };
        let mut at = 1;
        // Where the run of the index at `at` ends, once found (exclusive).
        let mut run_end = 0;
        while at < indices.len() {
            let index = indices[at];
            if runs && string.run.is_some_and(|(of, _)| of == index) {
                if at >= run_end {
                    run_end = at + run_length(&indices[at..], index);
                }
                if let Some(taken) = self.follow_run(&mut string, index, run_end - at) {
                    at += taken;
                    continue;
                }
                // The table has no longer run of `index`: the string ends here.
                bits.put(string.code, codes.size);
                if codes.has_room() && self.add_run(index, codes.next).is_err() {
                    bits.refused = true;
                }
            } else {
                let key = string.code << 8 | u32::from(index);
                let (slot, found) = self.slot_of(key);
                if let Some(code) = found {
                    string.extend(code);
                    at += 1;
                    continue;
                }
                bits.put(string.code, codes.size);
                if codes.has_room() {
                    self.slots[slot] = key << MAX_CODE_SIZE | codes.next;
                }
            }
            if codes.advance() {
                bits.put(codes.clear(), codes.size);
                self.reset_table();
                codes.reset();
            }
            string = Prefix {
                code: u32::from(index),
                run: Some((index, 1)),
            };
            at += 1;
        }
        bits.put(string.code, codes.size);
        // The decoder adds an entry on reading that code, and reads the end
        // code at the width that entry leaves.
        if codes.next >= 1 << codes.size && codes.size < MAX_CODE_SIZE {
            codes.size += 1;
        }
        bits.put(codes.clear() + 1, codes.size);
        bits.finish()
    }

    /// `string` is `index` repeated, and the input repeats `index` for
    /// `ahead` more indices: take as many of them as the table's runs of
    /// `index` reach, and say how many (`None`: the table holds no longer run).
    fn follow_run(&self, string: &mut Prefix, index: u8, ahead: usize) -> Option<usize> {
        let (_, length) = string.run?;
        let held = &self.runs[usize::from(index)];
        // `held[k]` is the code of k + 2 copies.
        let longest = held.len() + 1;
        if longest <= length {
            return None;
        }
        let taken = ahead.min(longest - length);
        let length = length + taken;
        string.code = u32::from(held[length - 2]);
        string.run = Some((index, length));
        Some(taken)
    }

    /// The table's next entry, `code`, is `index` repeated once more than its
    /// longest run of `index` so far. Refused when memory for it cannot be had
    /// (the entry is then not kept).
    fn add_run(&mut self, index: u8, code: u32) -> Result<(), OutOfMemory> {
        let held = &mut self.runs[usize::from(index)];
        if held.len() == held.capacity() {
            memory::reserve(held, 1)?;
        }
        if held.is_empty() {
            self.touched.push(index);
        }
        held.push(code as u16);
        Ok(())
    }
}

/// The string being matched: its code, and when it is one index repeated, that
/// index and how many times.
struct Prefix {
    code: u32,
    run: Option<(u8, usize)>,
}

impl Prefix {
    /// The string followed by an index other than its own run's is the
    /// table's `code` (on the run path a run followed by its own index never
    /// comes here, and without it runs are not followed).
    fn extend(&mut self, code: u32) {
        self.code = code;
        self.run = None;
    }
}

/// How many of `indices` from the first are `index`, scalar: the twin of the
/// SIMD version, which a SIMD build does not call.
#[cfg_attr(
    all(target_arch = "wasm32", target_feature = "simd128"),
    allow(dead_code)
)]
fn scalar_run_length(indices: &[u8], index: u8) -> usize {
    indices
        .iter()
        .position(|&i| i != index)
        .unwrap_or(indices.len())
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn run_length(indices: &[u8], index: u8) -> usize {
    scalar_run_length(indices, index)
}

/// [`scalar_run_length`], 16 indices at a time.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn run_length(indices: &[u8], index: u8) -> usize {
    use core::arch::wasm32::{u8x16_bitmask, u8x16_eq, u8x16_splat, v128, v128_load};
    let wanted = u8x16_splat(index);
    let mut at = 0;
    while at + 16 <= indices.len() {
        // SAFETY: `at + 16 <= indices.len()`, so the 16 bytes at `at` are in
        // the slice; `v128_load` has no alignment requirement.
        let block = unsafe { v128_load(indices.as_ptr().add(at).cast::<v128>()) };
        let same = u8x16_bitmask(u8x16_eq(block, wanted));
        if same != 0xFFFF {
            return at + (!same).trailing_zeros() as usize;
        }
        at += 16;
    }
    at + scalar_run_length(&indices[at..], index)
}

/// The smallest LZW minimum code size for indices up to `max_index`: as the
/// `gif` crate chooses it, at least 2, as GIF requires.
pub fn min_code_size(max_index: u8) -> u8 {
    (u32::from(max_index) + 1)
        .max(4)
        .next_power_of_two()
        .trailing_zeros() as u8
}

#[cfg(test)]
mod tests;
