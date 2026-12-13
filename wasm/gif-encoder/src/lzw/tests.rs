use super::*;

/// A small deterministic generator (xorshift64*), so the tests need no crate.
struct Xorshift(u64);

impl Xorshift {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// What `weezl` (the `gif` crate's encoder) writes for `indices`.
fn weezl(indices: &[u8], min_code_size: u8) -> Vec<u8> {
    weezl::encode::Encoder::new(weezl::BitOrder::Lsb, min_code_size)
        .encode(indices)
        .expect("weezl encodes")
}

/// LZW as a textbook writes it, for comparison: the table a map from (prefix
/// code, index) to code, the longest string in the table matched at each
/// step, and GIF's clear, width and end rules as the module describes them.
fn textbook(indices: &[u8], min_code_size: u8) -> Vec<u8> {
    let clear = 1u32 << min_code_size;
    let mut out = Vec::new();
    let (mut bits, mut count) = (0u64, 0u32);
    let mut put = |code: u32, size: u32, out: &mut Vec<u8>| {
        bits |= u64::from(code) << count;
        count += size;
        while count >= 8 {
            out.push(bits as u8);
            bits >>= 8;
            count -= 8;
        }
    };
    let mut table = std::collections::HashMap::new();
    let (mut next, mut size) = (clear + 2, u32::from(min_code_size) + 1);
    put(clear, size, &mut out);
    let mut iter = indices.iter();
    if let Some(&first) = iter.next() {
        let mut prefix = u32::from(first);
        for &index in iter {
            if let Some(&code) = table.get(&(prefix, index)) {
                prefix = code;
                continue;
            }
            put(prefix, size, &mut out);
            if next < 4096 {
                table.insert((prefix, index), next);
            }
            next += 1;
            if next > 1 << size && size < 12 {
                size += 1;
            }
            if next > 4096 {
                put(clear, size, &mut out);
                table.clear();
                (next, size) = (clear + 2, u32::from(min_code_size) + 1);
            }
            prefix = u32::from(index);
        }
        put(prefix, size, &mut out);
        if next >= 1 << size && size < 12 {
            size += 1;
        }
    }
    put(clear + 1, size, &mut out);
    put(0, 7, &mut out);
    out
}

/// Encode `indices` both ways, check the bytes against each other, the
/// textbook's and, where `weezl` matches every string it adds (no prefix
/// followed by more than 16 different indices), `weezl`'s, and decode them
/// with `weezl`'s decoder.
fn check(name: &str, indices: &[u8]) {
    let min = min_code_size(indices.iter().copied().max().unwrap_or(0));
    let mut lzw = Lzw::new();
    let mut fast = Vec::new();
    lzw.encode(indices, min, &mut fast).unwrap();
    let mut plain = Vec::new();
    lzw.encode_plain(indices, min, &mut plain).unwrap();
    assert!(fast == plain, "{name}: the run path wrote other bytes");
    assert!(
        fast == textbook(indices, min),
        "{name}: not the textbook's bytes"
    );
    let mut seen = [false; 256];
    indices.iter().for_each(|&i| seen[usize::from(i)] = true);
    if seen.iter().filter(|&&s| s).count() <= 16 {
        assert!(fast == weezl(indices, min), "{name}: not weezl's bytes");
    }
    let decoded = weezl::decode::Decoder::new(weezl::BitOrder::Lsb, min)
        .decode(&fast)
        .expect("weezl decodes");
    assert!(decoded == indices, "{name}: decodes to other indices");
}

#[test]
fn runs_of_one_index_at_every_table_and_width_boundary() {
    let lengths = [
        1, 2, 3, 4, 5, 255, 256, 257, 4093, 4094, 4095, 4096, 4097, 4098, 4099, 4100, 8191, 8192,
        65_535, 65_536, 3_000_000,
    ];
    for length in lengths {
        for index in [0, 1, 7, 255] {
            check(&format!("{length} × {index}"), &vec![index; length]);
        }
    }
}

#[test]
fn nothing_and_single_indices() {
    check("empty", &[]);
    for index in [0, 3, 4, 15, 16, 128, 255] {
        check(&format!("[{index}]"), &[index]);
    }
}

#[test]
fn random_indices_of_every_palette_size() {
    let mut random = Xorshift(3);
    for colours in [2, 3, 4, 5, 16, 17, 255, 256] {
        for length in [10, 1000, 5000, 70_000, 300_000] {
            let indices: Vec<u8> = (0..length).map(|_| random.below(colours) as u8).collect();
            check(&format!("{length} of {colours}"), &indices);
        }
    }
}

#[test]
fn alternating_and_repeating_patterns() {
    let patterns: [&[u8]; 6] = [
        &[0, 1],
        &[5, 5, 9],
        &[255, 0],
        &[1, 1, 1, 1, 2],
        &[3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4],
        &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
    ];
    for pattern in patterns {
        for length in [7, 4096, 100_000] {
            let indices: Vec<u8> = pattern.iter().copied().cycle().take(length).collect();
            check(&format!("{pattern:?} for {length}"), &indices);
        }
    }
}

/// Index streams like a frame's: runs of random length (mostly short, some
/// thousands long) of a few hundred indices, the transparent 255 among them,
/// and stretches of noise.
#[test]
fn frame_like_index_streams() {
    let mut random = Xorshift(9);
    for (colours, size) in [(4, 200_000), (16, 500_000), (256, 1_000_000)] {
        let mut indices = Vec::with_capacity(size);
        while indices.len() < size {
            let index = random.below(colours) as u8;
            let run = match random.below(10) {
                0 => 1 + random.below(5000),
                1..=3 => 1 + random.below(40),
                _ => 1,
            };
            indices.extend(std::iter::repeat_n(index, run));
        }
        check(&format!("{colours} colours"), &indices);
    }
}

/// A run that starts as the table fills, so its codes straddle a clear.
#[test]
fn runs_across_a_clear() {
    let mut random = Xorshift(5);
    for prefix in [3_900, 4_000, 4_050, 4_090, 4_093] {
        let mut indices: Vec<u8> = (0..prefix * 3).map(|_| random.below(256) as u8).collect();
        indices.extend(std::iter::repeat_n(7, 20_000));
        indices.extend((0..5000).map(|_| random.below(256) as u8));
        indices.extend(std::iter::repeat_n(7, 20_000));
        check(&format!("{prefix}"), &indices);
    }
}

/// The encoder's tables carry nothing from one frame to the next.
#[test]
fn an_encoder_used_again_writes_what_a_new_one_writes() {
    let mut random = Xorshift(11);
    let first: Vec<u8> = (0..50_000).map(|_| random.below(3) as u8 * 100).collect();
    let second: Vec<u8> = (0..50_000).map(|_| random.below(2) as u8 * 100).collect();
    let mut lzw = Lzw::new();
    let mut out = Vec::new();
    lzw.encode(&first, 8, &mut out).unwrap();
    out.clear();
    lzw.encode(&second, 8, &mut out).unwrap();
    let mut fresh = Vec::new();
    Lzw::new().encode(&second, 8, &mut fresh).unwrap();
    assert!(out == fresh);
}

/// Codes a run of one index leaves before the table is full and cleared:
/// each code is the run one longer than the last, so the table fills after
/// `full` codes (`1 + 2 + … + full` indices) and the code after them comes
/// after a clear.
fn run_to_full_table(bits: u8) -> (usize, usize) {
    let full = (MAX_CODES - ((1 << bits) + 2) + 1) as usize;
    (full, full * (full + 1) / 2)
}

/// A run of one index long enough to fill the code table through the run path
/// alone, ending just before, at and just after the length that fills it, and
/// past the clear that follows: the run path writes what the plain loop writes,
/// and it decodes to the run. (The textbook and `weezl`'s encoder are left out:
/// at 7 to 8 million indices a case they would take seconds each.)
#[test]
fn a_run_of_one_index_fills_the_table_through_the_run_path_and_crosses_a_clear() {
    for (index, bits) in [(255u8, 8u8), (3, 2)] {
        let (full, filled) = run_to_full_table(bits);
        assert_eq!(min_code_size(index), bits);
        let lengths: &[usize] = if bits == 8 {
            &[
                filled - 1,
                filled,
                filled + 1,
                filled + 2,
                filled + full + 5,
            ]
        } else {
            &[filled, filled + 1]
        };
        let longest = lengths.iter().copied().max().unwrap_or(0);
        let run = vec![index; longest];
        let mut lzw = Lzw::new();
        for &length in lengths {
            let indices = &run[..length];
            let (mut fast, mut plain) = (Vec::new(), Vec::new());
            lzw.encode(indices, bits, &mut fast).unwrap();
            lzw.encode_plain(indices, bits, &mut plain).unwrap();
            assert!(
                fast == plain,
                "{length} × {index}: the run path wrote other bytes"
            );
            let decoded = weezl::decode::Decoder::new(weezl::BitOrder::Lsb, bits)
                .decode(&fast)
                .expect("weezl decodes");
            assert!(
                decoded == indices,
                "{length} × {index}: decodes to other indices"
            );
        }
    }
}

/// The 7.4 and 8.4 million indices of [`run_to_full_table`] for 8- and 2-bit
/// minimum code sizes.
#[test]
fn a_run_fills_the_table_after_a_triangular_number_of_indices() {
    assert_eq!(run_to_full_table(8), (3_839, 7_370_880));
    assert_eq!(run_to_full_table(2), (4_091, 8_370_186));
}

/// Memory refused for the output or for a run code refuses the encoding.
#[test]
fn memory_refused_part_way_refuses_the_encoding() {
    let mut random = Xorshift(13);
    let mut indices: Vec<u8> = (0..20_000).map(|_| random.below(4) as u8).collect();
    indices.extend(std::iter::repeat_n(2, 50_000));
    let mut want = Vec::new();
    Lzw::new().encode(&indices, 2, &mut want).unwrap();
    let mut refusals = 0;
    for n in 0.. {
        let mut out = Vec::new();
        crate::memory::fail_from(n);
        let result = Lzw::new().encode(&indices, 2, &mut out);
        crate::memory::fail_after(None);
        if result.is_ok() {
            assert!(out == want);
            break;
        }
        refusals += 1;
    }
    assert!(refusals > 2, "{refusals}");
}

#[test]
fn a_run_is_measured_to_its_last_index() {
    let mut indices = vec![4u8; 100];
    for end in [0, 1, 15, 16, 17, 31, 32, 99, 100] {
        let mut row = indices.clone();
        if end < row.len() {
            row[end] = 5;
        }
        assert_eq!(run_length(&row, 4), end.min(100), "end {end}");
        assert_eq!(scalar_run_length(&row, 4), end.min(100), "end {end}");
    }
    indices.clear();
    assert_eq!(run_length(&indices, 4), 0);
}

#[test]
fn the_minimum_code_size_is_the_gif_crates() {
    for (max, size) in [
        (0, 2),
        (3, 2),
        (4, 3),
        (7, 3),
        (8, 4),
        (127, 7),
        (128, 8),
        (255, 8),
    ] {
        assert_eq!(min_code_size(max), size, "max {max}");
    }
}
