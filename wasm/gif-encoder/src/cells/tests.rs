use super::*;

/// The nearest colour by definition: every colour tried, the lowest index
/// among equals.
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

/// Every pixel of `pixels` finds the brute-force answer, through the cells
/// and through the search they fall back to.
fn check(name: &str, colors: &[[u8; 3]], pixels: impl Iterator<Item = [u8; 3]>) {
    let nearest = Nearest::new(colors);
    let mut cells = Cells::new(colors).unwrap();
    for pixel in pixels {
        let want = brute_force(colors, pixel);
        assert_eq!(cells.find(pixel, &nearest), want, "{name}: {pixel:?}");
        assert_eq!(nearest.find(pixel), want, "{name}: search, {pixel:?}");
    }
}

/// Every colour of the cells holding the palette's colours, of the cells
/// next to them, and random colours.
fn around_the_palette(colors: &[[u8; 3]], random: &mut Random) -> Vec<[u8; 3]> {
    let mut pixels: Vec<[u8; 3]> = (0..4000).map(|_| random.colour()).collect();
    for &color in colors.iter().take(5) {
        let low = color.map(|c| c & !7);
        for (dr, dg, db) in [(0, 0, 0), (8, 0, 0), (0, 8, 0), (0, 0, 8)] {
            for r in 0..8u8 {
                for g in 0..8u8 {
                    for b in 0..8u8 {
                        pixels.push([
                            low[0].wrapping_add(dr).wrapping_add(r),
                            low[1].wrapping_add(dg).wrapping_add(g),
                            low[2].wrapping_add(db).wrapping_add(b),
                        ]);
                    }
                }
            }
        }
    }
    pixels.extend(colors.iter().copied());
    pixels
}

#[test]
fn random_palettes_of_every_size() {
    let mut random = Random(7);
    for size in (1..=24).chain([31, 32, 33, 64, 100, 128, 200, 254, 255, 256]) {
        let colors: Vec<[u8; 3]> = (0..size).map(|_| random.colour()).collect();
        let pixels = around_the_palette(&colors, &mut random);
        check(
            &format!("{size} random colours"),
            &colors,
            pixels.into_iter(),
        );
    }
}

#[test]
fn duplicate_colours_go_to_the_lowest_index() {
    let mut random = Random(3);
    let mut colors: Vec<[u8; 3]> = (0..60).map(|_| random.colour()).collect();
    for i in 0..30 {
        colors.push(colors[i]);
    }
    colors.insert(0, colors[10]);
    let pixels = around_the_palette(&colors, &mut random);
    check("duplicates", &colors, pixels.into_iter());
    check(
        "one colour twice",
        &[[9, 9, 9], [9, 9, 9]],
        (0..=255).map(|v| [v, 255 - v, v / 2]),
    );
}

/// Colours on cell borders and on the planes halfway between two colours,
/// where distances tie.
#[test]
fn colours_on_cell_borders_and_ties() {
    let mut colors = Vec::new();
    for v in [0u8, 7, 8, 15, 16, 127, 128, 135, 136, 248, 255] {
        colors.push([v, v, v]);
        colors.push([v, 255 - v, 8]);
        colors.push([7, v, 248]);
    }
    let mut random = Random(5);
    let pixels = around_the_palette(&colors, &mut random);
    check("borders", &colors, pixels.into_iter());
    // Two colours 2 apart on every channel: the colour between them is a tie.
    let pair = [[100, 100, 100], [102, 102, 102], [98, 98, 98]];
    check(
        "ties",
        &pair,
        (90..=110).flat_map(|r| (90..=110).map(move |g| [r, g, 101])),
    );
}

#[test]
fn greys_and_clusters() {
    let greys: Vec<[u8; 3]> = (0..=255).map(|v| [v, v, v]).collect();
    let mut random = Random(9);
    let pixels = around_the_palette(&greys, &mut random);
    check("256 greys", &greys, pixels.into_iter());
    let mut cluster = Vec::new();
    for i in 0..255u32 {
        let c = |k: u32| (120 + (i * k) % 13) as u8;
        cluster.push([c(1), c(3), c(7)]);
    }
    let pixels = around_the_palette(&cluster, &mut random);
    check("a tight cluster", &cluster, pixels.into_iter());
    let page: Vec<[u8; 3]> = (0..255u32)
        .map(|i| match i % 3 {
            0 => [
                (250 - i / 3) as u8,
                (250 - i / 3) as u8,
                (248 - i / 3) as u8,
            ],
            1 => [13, (110 + i / 4) as u8, 253],
            _ => [(i % 60 + 40) as u8; 3],
        })
        .collect();
    let pixels = around_the_palette(&page, &mut random);
    check("page-like", &page, pixels.into_iter());
}

/// Every colour of a spread of whole cells, against a learned-looking palette.
#[test]
fn every_colour_of_many_cells() {
    let mut random = Random(13);
    let colors: Vec<[u8; 3]> = (0..255).map(|_| random.colour()).collect();
    let cells: Vec<usize> = (0..SIDE * SIDE * SIDE).step_by(331).collect();
    let pixels = cells.into_iter().flat_map(|cell| {
        let low = bounds_of(cell).low.map(|l| l as u8);
        (0..512u32).map(move |k| {
            [
                low[0] + (k >> 6) as u8,
                low[1] + (k >> 3 & 7) as u8,
                low[2] + (k & 7) as u8,
            ]
        })
    });
    check("whole cells", &colors, pixels);
}

/// The cells of `colors` with every cell `pixels` fall in filled, patched to
/// `patched` (`changed` its entries that differ or were added): every pixel
/// of `pixels`, and of whole cells around each colour that changed, finds the
/// patched palette's brute-force answer. Returns how many filled cells the
/// patch kept, and how many it unfilled.
fn check_patched(
    name: &str,
    colors: &[[u8; 3]],
    patched: &[[u8; 3]],
    pixels: &[[u8; 3]],
) -> (usize, usize) {
    let mut cells = Cells::new(colors).unwrap();
    let nearest = Nearest::new(colors);
    for &pixel in pixels {
        cells.find(pixel, &nearest);
    }
    let changed: [bool; 256] =
        std::array::from_fn(|i| i < patched.len() && colors.get(i) != Some(&patched[i]));
    let filled = |cells: &Cells| {
        cells
            .state
            .iter()
            .filter(|&&s| s != UNFILLED && s >> 8 != SEARCHED)
            .count()
    };
    let before = filled(&cells);
    let mut cells = cells.patched(patched, &changed).unwrap();
    let kept = filled(&cells);
    let nearest = Nearest::new(patched);
    let around = (0..patched.len()).filter(|&i| changed[i]).flat_map(|i| {
        let low = patched[i].map(|c| c & !7);
        (0..512u32).map(move |k| {
            [
                low[0] | (k >> 6) as u8,
                low[1] | (k >> 3 & 7) as u8,
                low[2] | (k & 7) as u8,
            ]
        })
    });
    for pixel in pixels.iter().copied().chain(around) {
        let want = brute_force(patched, pixel);
        assert_eq!(cells.find(pixel, &nearest), want, "{name}: {pixel:?}");
    }
    (kept, before - kept)
}

/// A palette patched (an entry moved, as a merge moves it; an entry given a
/// new colour, as a merge frees it; entries added) keeps every filled cell
/// whose answers it does not change and unfills the others: a pixel whose
/// nearest entry moved away, and one a new entry is nearer to, both find the
/// new answer, and so does every pixel of every cell filled before.
#[test]
fn patched_cells_answer_for_the_patched_palette() {
    let mut random = Random(17);
    let colors: Vec<[u8; 3]> = (0..200).map(|_| random.colour()).collect();
    let mut pixels: Vec<[u8; 3]> = (0..20_000).map(|_| random.colour()).collect();
    pixels.extend(around_the_palette(&colors, &mut random));
    let mut patched = colors.clone();
    // Entry 5 moves to the weighted mean of itself and entry 6, which takes a
    // far colour; two colours are added, one next to entry 9.
    patched[5] = std::array::from_fn(|c| {
        ((u32::from(colors[5][c]) * 3 + u32::from(colors[6][c])) / 4) as u8
    });
    patched[6] = [255, 0, 255];
    patched.push([0, 255, 0]);
    patched.push(colors[9].map(|c| c ^ 3));
    let next_to_moved = colors[5];
    let next_to_new = colors[9].map(|c| c ^ 2);
    pixels.extend([next_to_moved, next_to_new]);
    let (kept, unfilled) = check_patched("moved and added", &colors, &patched, &pixels);
    assert!(
        kept > 1000 && unfilled > 0,
        "{kept} kept, {unfilled} unfilled"
    );
    // The answers that changed: entry 5's colour is no longer the nearest to
    // itself, and the colour added next to entry 9 is nearer than it.
    assert_ne!(brute_force(&patched, next_to_moved), 5);
    assert_eq!(
        usize::from(brute_force(&patched, next_to_new)),
        patched.len() - 1
    );
    // A full palette of greys, two neighbours merged and a colour added in
    // the entry freed.
    let greys: Vec<[u8; 3]> = (0..255).map(|v| [v, v, v]).collect();
    let mut merged = greys.clone();
    merged[100] = [255, 0, 0];
    merged[101] = [100, 100, 100];
    let pixels: Vec<[u8; 3]> = (0..20_000).map(|_| random.colour()).collect();
    check_patched("merged greys", &greys, &merged, &pixels);
}

#[test]
fn an_empty_palette_answers_0() {
    let nearest = Nearest::new(&[]);
    assert_eq!(Cells::new(&[]).unwrap().find([1, 2, 3], &nearest), 0);
}

#[test]
fn a_group_scores_its_colours_lowest_index_first() {
    let group = [10, 20, 30, 4, 12, 20, 30, 2, 10, 22, 30, 9, 10, 20, 30, 1];
    // Places 0 and 3 are the same colour: index 1 wins the tie.
    assert_eq!(group_best(&group, [10, 20, 30]), 1);
    assert_eq!(scalar_group_best(&group, [10, 20, 30]), 1);
    assert_eq!(group_best(&group, [12, 20, 30]), 2);
    // The reddest place, (12, 20, 30), is the nearest to pure red.
    assert_eq!(
        group_best(&group, [255, 0, 0]),
        (243 * 243 + 20 * 20 + 30 * 30) << 8 | 2
    );
}

#[test]
fn an_integer_square_root_is_exact() {
    for n in (0..200_000).chain([195_075, 195_076, i32::MAX / 4]) {
        let root = isqrt(n);
        assert!(root * root <= n && (root + 1) * (root + 1) > n, "{n}");
    }
}
