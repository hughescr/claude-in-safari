use super::*;

/// A deterministic generator (xorshift), so random inputs repeat.
struct Random(u64);

impl Random {
    fn byte(&mut self) -> u8 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 24) as u8
    }

    fn bytes(&mut self, len: usize) -> Vec<u8> {
        (0..len).map(|_| self.byte()).collect()
    }
}

/// The row `src` (filter type `filter`) unfiltered, the row above `prev`,
/// straight from the PNG specification's definition, a byte at a time.
fn reference(filter: u8, bpp: usize, src: &[u8], prev: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; src.len()];
    for i in 0..src.len() {
        let a = if i >= bpp { i32::from(out[i - bpp]) } else { 0 };
        let b = i32::from(prev[i]);
        let c = if i >= bpp {
            i32::from(prev[i - bpp])
        } else {
            0
        };
        let predicted = match filter {
            0 => 0,
            1 => a,
            2 => b,
            3 => (a + b) / 2,
            _ => {
                let p = a + b - c;
                let (pa, pb, pc) = ((p - a).abs(), (p - b).abs(), (p - c).abs());
                if pa <= pb && pa <= pc {
                    a
                } else if pb <= pc {
                    b
                } else {
                    c
                }
            }
        };
        out[i] = (i32::from(src[i]) + predicted) as u8;
    }
    out
}

/// Rows above of several kinds: random, all zero, all one colour, and runs
/// of one colour with random pixels between (flat, so `b = c`, in places).
fn rows_above(random: &mut Random, len: usize, bpp: usize) -> Vec<Vec<u8>> {
    let mut runs = random.bytes(len);
    for (i, byte) in runs.iter_mut().enumerate() {
        if !(i / bpp / 5).is_multiple_of(3) {
            *byte = [200, 17, 255, 0][i % bpp % 4];
        }
    }
    vec![
        random.bytes(len),
        vec![0; len],
        [9, 200, 31, 255][..bpp].repeat(len / bpp),
        runs,
    ]
}

#[test]
fn every_filter_unfilters_as_defined() {
    let mut random = Random(11);
    for bpp in [3, 4] {
        for pixels in 0..=41 {
            let len = pixels * bpp;
            for prev in rows_above(&mut random, len, bpp) {
                for zero_residuals in [false, true] {
                    let src = if zero_residuals {
                        vec![0; len]
                    } else {
                        random.bytes(len)
                    };
                    for filter in 0..=4 {
                        let mut dst = vec![0xA5; len];
                        assert_eq!(unfilter(filter, bpp, &src, &prev, &mut dst), Ok(()));
                        assert_eq!(
                            dst,
                            reference(filter, bpp, &src, &prev),
                            "filter {filter}, {bpp} bytes a pixel, {pixels} pixels"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn a_row_unfiltered_in_two_parts_is_the_row_unfiltered_whole() {
    let mut random = Random(12);
    let (src, prev) = (random.bytes(40), random.bytes(40));
    for from in (0..=40).step_by(4) {
        for filter in 1..=4 {
            let mut whole = vec![0; 40];
            scalar::row::<4>(filter, &src, &prev, &mut whole);
            let mut parts = whole.clone();
            parts[from..].fill(0);
            match filter {
                SUB => scalar::sub::<4>(&src, &prev, &mut parts, from),
                UP => scalar::up(&src, &prev, &mut parts, from),
                AVERAGE => scalar::average::<4>(&src, &prev, &mut parts, from),
                _ => scalar::paeth::<4>(&src, &prev, &mut parts, from),
            }
            assert_eq!(parts, whole, "filter {filter} from {from}");
        }
    }
}

#[test]
fn paeth_breaks_ties_left_then_above() {
    // p = a + b - c; the nearest of a, b, c to p, ties to a, then b.
    assert_eq!(paeth(10, 10, 10), 10);
    assert_eq!(paeth(3, 7, 5), 5);
    // p = 15: a and c both 5 away.
    assert_eq!(paeth(10, 25, 20), 10);
    // p = 15: b and c both 5 away.
    assert_eq!(paeth(25, 10, 20), 10);
    assert_eq!(paeth(255, 0, 255), 0);
    assert_eq!(paeth(100, 200, 150), 150);
    assert_eq!(paeth(50, 60, 255), 50);
    // b = c: always a.
    for a in [0, 1, 128, 255] {
        for b in [0, 77, 255] {
            assert_eq!(paeth(a, b, b), a);
        }
    }
}

#[test]
fn a_filter_type_past_paeth_is_refused() {
    let mut dst = [0; 8];
    for filter in [5, 6, 128, 255] {
        assert_eq!(
            unfilter(filter, 4, &[1; 8], &[2; 8], &mut dst),
            Err(UnknownFilter)
        );
    }
}
