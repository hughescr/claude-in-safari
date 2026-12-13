use super::*;

/// The far pixels `pixels` (each with its error), grouped.
fn groups_of(pixels: &[([u8; 3], u32)]) -> FarGroups {
    let mut groups = FarGroups::default();
    for &(rgb, error) in pixels {
        groups.add(rgb, error);
    }
    groups
}

/// The entry of `colors` nearest `pixel`, by brute force: the least squared
/// error, the lowest index among equals.
fn brute_nearest(colors: &[[u8; 3]], pixel: [u8; 3]) -> usize {
    (0..colors.len())
        .min_by_key(|&i| (distance(colors[i], pixel), i))
        .unwrap_or(0)
}

/// `base` patched for the far pixels `far` (each with its error), grouped,
/// with how many of each group's pixels each entry of `base` is the nearest
/// colour of found by brute force; `pixels` per entry as [`patch`] takes it.
fn patch_of(base: &[[u8; 3]], far: &[([u8; 3], u32)], pixels: &[u32; 256]) -> Patch {
    let mut groups = FarGroups::default();
    let mut served = vec![[0u32; 256]; FAR_GROUPS];
    for &(rgb, error) in far {
        let k = groups.add(rgb, error).expect("few enough cells");
        served[k][brute_nearest(base, rgb)] += 1;
    }
    let list = groups.list().unwrap();
    patch(base, list, &served[..list.len()], pixels)
}

/// The squared error of `pixels` from `color`, summed, by definition.
fn brute_cost(pixels: &[[u8; 3]], color: [u8; 3]) -> u64 {
    pixels.iter().map(|&p| distance(p, color)).sum()
}

#[test]
fn far_pixels_are_grouped_by_cell_with_their_sums_and_cost() {
    let pixels = [
        ([255, 0, 0], 40_000),
        ([250, 3, 7], 39_000),
        ([0, 0, 255], 41_000),
        ([248, 0, 0], 38_000),
    ];
    let grouped = groups_of(&pixels);
    let groups = grouped.list().unwrap();
    assert_eq!(groups.len(), 2);
    let red = groups[0];
    assert_eq!(red.cell as usize, cell_of([255, 0, 0]));
    assert_eq!(red.pixels, 3);
    assert_eq!(red.sum, [753, 3, 7]);
    assert_eq!(red.cost, 117_000);
    assert_eq!(red.mean(), [251, 1, 2]);
    let members = [[255, 0, 0], [250, 3, 7], [248, 0, 0]];
    for color in [[0, 0, 0], [251, 1, 2], [128, 200, 7], [255, 255, 255]] {
        assert_eq!(red.cost_at(color), brute_cost(&members, color), "{color:?}");
    }
    assert_eq!(groups[1].pixels, 1);
    assert_eq!(groups[1].mean(), [0, 0, 255]);
}

/// A group as large as a frame of one colour can be: past 16,810,048 pixels
/// of 255 a channel's sum with the mean's rounding term no longer fits 32
/// bits (the reviewed reproduction: a 4112 × 4112 red frame, its red drawn
/// grey). Its mean, its cost at a colour and the patch made from it are
/// exact.
#[test]
fn a_group_of_most_of_a_large_frame_keeps_its_mean() {
    let n: u32 = 16_843_010;
    let red_error = 43_350;
    let mut group = Group {
        cell: cell_of([255, 0, 0]) as u16,
        ..NO_GROUP
    };
    for _ in 0..n {
        group.add([255, 0, 0], red_error);
    }
    assert_eq!(group.sum, [255 * u64::from(n), 0, 0]);
    assert_eq!(group.mean(), [255, 0, 0]);
    assert_eq!(group.cost, u64::from(n) * u64::from(red_error));
    assert_eq!(group.cost_at([255, 0, 0]), 0);
    assert_eq!(group.cost_at([85, 85, 85]), group.cost);
    let base = vec![[85, 85, 85]];
    let mut served = [0u32; 256];
    served[0] = n;
    let mut pixels = [0u32; 256];
    pixels[0] = n + 1000;
    let Patch::Patched { colors, .. } = patch(&base, &[group], &[served], &pixels) else {
        panic!("patched");
    };
    assert_eq!(colors, vec![[85, 85, 85], [255, 0, 0]]);
}

#[test]
fn far_pixels_in_more_cells_than_the_groups_hold_overflow() {
    let cells: Vec<[u8; 3]> = (0..=FAR_GROUPS)
        .map(|k| [(k * 8 % 256) as u8, (k / 32 * 8) as u8, 200])
        .collect();
    let held: Vec<([u8; 3], u32)> = cells[..FAR_GROUPS].iter().map(|&c| (c, 20_000)).collect();
    let mut groups = groups_of(&held);
    assert_eq!(groups.list().map(<[Group]>::len), Some(FAR_GROUPS));
    // A pixel in a cell held already still counts.
    groups.add(cells[3], 20_000);
    assert_eq!(groups.list().unwrap()[3].pixels, 2);
    groups.add(cells[FAR_GROUPS], 20_000);
    assert!(groups.list().is_none());
}

#[test]
fn a_tally_is_good_patchable_or_neither() {
    let limit = 1_000_000;
    let mut tally = Tally {
        error: limit,
        ..Tally::default()
    };
    assert!(tally.good(limit) && !tally.patchable(limit));
    tally.error += 1;
    let neither = !tally.good(limit) && !tally.patchable(limit);
    assert!(neither, "no far pixel");
    let mut far = Tally {
        error: 100 + 40_000 * u64::from(FAR_PIXELS),
        far: FAR_PIXELS,
        far_error: 40_000 * u64::from(FAR_PIXELS),
        far_cells: None,
    };
    assert!(far.good(limit), "{} far pixels", far.far);
    far.far += 1;
    far.far_error += 40_000;
    far.error += 40_000;
    assert!(!far.good(limit) && far.patchable(limit));
    for (cells, patchable) in [(FAR_GROUPS as u32, true), (FAR_GROUPS as u32 + 1, false)] {
        let counted = Tally {
            far_cells: Some(cells),
            ..far
        };
        assert_eq!(counted.too_scattered(), !patchable, "{cells} cells");
        assert_eq!(counted.patchable(limit), patchable, "{cells} cells");
    }
    far.error = far.far_error + limit + 1;
    let past = !far.patchable(limit);
    assert!(past, "the pixels not far are past the mean rule");
}

/// The cells a pass notes are the distinct cells of its far pixels: the
/// same count as the cells they are grouped in.
#[test]
fn far_cells_count_each_cell_once() {
    let pixel_of = |k: u32| {
        [
            (k * 37 % 256) as u8,
            (k * 11 % 64) as u8,
            (k % 7 * 40) as u8,
        ]
    };
    let mut cells = FarCells::default();
    let mut groups = FarGroups::default();
    for k in 0..300u32 {
        let pixel = pixel_of(k);
        cells.add(&[pixel[0], pixel[1], pixel[2], 255]);
        if k < 40 {
            groups.add(pixel, 20_000);
        }
        if k == 39 {
            let grouped = groups.list().map_or(0, <[Group]>::len);
            assert_eq!(cells.count() as usize, grouped);
        }
    }
    let distinct: std::collections::HashSet<usize> =
        (0..300u32).map(|k| cell_of(pixel_of(k))).collect();
    assert_eq!(cells.count() as usize, distinct.len());
}

/// `count` distinct greys, from 0 up.
fn greys(count: usize) -> Vec<[u8; 3]> {
    (0..count).map(|k| [k as u8; 3]).collect()
}

#[test]
fn a_palette_with_free_entries_takes_each_group_mean_in_one() {
    let base = vec![[128, 128, 128], [0, 0, 0], [255, 255, 255]];
    let far = [
        ([255, 0, 0], 43_350),
        ([255, 0, 0], 43_350),
        ([0, 0, 250], 41_000),
    ];
    let Patch::Patched {
        colors,
        changed,
        merges,
    } = patch_of(&base, &far, &[3; 256])
    else {
        panic!("patched");
    };
    assert_eq!(merges, 0);
    // The red group, of more cost, first.
    let want = [
        [128, 128, 128],
        [0, 0, 0],
        [255, 255, 255],
        [255, 0, 0],
        [0, 0, 250],
    ];
    assert_eq!(colors, want);
    assert_eq!(&changed[..6], &[false, false, false, true, true, false]);
}

#[test]
fn an_entry_no_changed_pixel_uses_is_freed_first() {
    let base = greys(255);
    let mut pixels = [7u32; 256];
    pixels[10] = 0;
    pixels[200] = 0;
    let far = [([255, 0, 0], 43_350), ([0, 255, 0], 43_350)];
    let Patch::Patched {
        colors,
        changed,
        merges,
    } = patch_of(&base, &far, &pixels)
    else {
        panic!("patched");
    };
    assert_eq!(merges, 0);
    // Of equal cost, the green's cell comes first.
    assert_eq!((colors[10], colors[200]), ([0, 255, 0], [255, 0, 0]));
    assert_eq!(changed.iter().filter(|&&c| c).count(), 2);
    assert_eq!(colors.len(), 255);
}

#[test]
fn a_full_palette_frees_the_entry_of_the_cheapest_ward_merge() {
    // Reds 0, 3, 6, … at three greens: entries 100 and 101 are 3 apart and
    // serve 1 and 3 pixels; every other pair serves 1,000 each, or is farther.
    let base: Vec<[u8; 3]> = (0..255)
        .map(|k| [(k % 86 * 3) as u8, (k / 86 * 90) as u8, 9])
        .collect();
    let mut pixels = [1000u32; 256];
    pixels[100] = 1;
    pixels[101] = 3;
    let Patch::Patched {
        colors,
        changed,
        merges,
    } = patch_of(&base, &[([255, 0, 255], 50_000)], &pixels)
    else {
        panic!("patched");
    };
    assert_eq!(merges, 1);
    // The entry with more pixels keeps their weighted mean; the other takes
    // the group's colour.
    let keep = base[101];
    let weighted = |c: usize| (u32::from(base[100][c]) + 3 * u32::from(keep[c]) + 2) / 4;
    let mean: [u8; 3] = std::array::from_fn(|c| weighted(c) as u8);
    assert_eq!(colors[101], mean);
    assert_eq!(colors[100], [255, 0, 255]);
    assert!(changed[100] && changed[101] == (mean != keep));
    let count = changed.iter().filter(|&&c| c).count();
    assert_eq!(count, 1 + usize::from(mean != keep));
}

#[test]
fn a_group_that_does_not_pay_for_a_merge_is_not_patched() {
    let base = greys(255);
    // Every entry serves a million pixels: the cheapest merge costs about
    // 1.5 million, more than one far pixel does.
    let pixels = [1_000_000u32; 256];
    assert_eq!(
        patch_of(&base, &[([255, 0, 0], 43_350)], &pixels),
        Patch::Nothing
    );
    assert_eq!(patch_of(&base, &[], &pixels), Patch::Nothing);
}

/// `count` colours each farther than [`FAR_ERROR`] from every other, so none
/// serves another's group: chosen greedily from a grid.
fn mutually_far(count: usize) -> Vec<[u8; 3]> {
    let mut chosen: Vec<[u8; 3]> = Vec::new();
    let steps = (0..=255u8).step_by(15);
    for r in steps.clone() {
        for g in steps.clone() {
            for b in steps.clone() {
                let color = [r, g, b];
                let far = |&c: &[u8; 3]| distance(c, color) > u64::from(FAR_ERROR);
                if chosen.iter().all(far) {
                    chosen.push(color);
                }
            }
        }
    }
    assert!(chosen.len() >= count, "{} found", chosen.len());
    chosen.truncate(count);
    chosen
}

#[test]
fn more_groups_than_the_cap_that_pay_give_up() {
    let base = vec![[128, 128, 128]];
    let far: Vec<([u8; 3], u32)> = mutually_far(MAX_PATCHES + 1)
        .into_iter()
        .map(|color| (color, 30_000))
        .collect();
    let pixels = [MAX_PATCHES as u32 + 1; 256];
    assert_eq!(patch_of(&base, &far, &pixels), Patch::Capped);
    assert!(matches!(
        patch_of(&base, &far[..MAX_PATCHES], &pixels),
        Patch::Patched { .. }
    ));
}

#[test]
fn a_short_sort_orders_by_its_key_keeping_equals_in_order() {
    let mut items: Vec<(u8, usize)> = [5, 3, 5, 1, 3, 9, 0, 5]
        .into_iter()
        .enumerate()
        .map(|(at, key)| (key, at))
        .collect();
    let mut want = items.clone();
    want.sort_by_key(|&(key, _)| key);
    sort_short(&mut items, |&(key, _)| key);
    assert_eq!(items, want);
    sort_short(&mut [0u8; 0], |&x| x);
}

#[test]
fn a_group_a_colour_already_added_serves_is_skipped() {
    let base = vec![[128, 128, 128]];
    // Two neighbouring cells of nearly the same red, and a blue.
    let far = [
        ([255, 0, 0], 43_350),
        ([255, 0, 0], 43_350),
        ([255, 8, 0], 42_000),
        ([0, 0, 255], 43_350),
    ];
    let Patch::Patched { colors, .. } = patch_of(&base, &far, &[4; 256]) else {
        panic!("patched");
    };
    assert_eq!(colors, vec![[128, 128, 128], [255, 0, 0], [0, 0, 255]]);
}

/// Greys 0 to 253, each the nearest colour of one changed pixel but for those
/// `extra` names (grey, pixels).
fn grey_counts(extra: &[(usize, u32)]) -> [u32; 256] {
    let mut pixels = [1u32; 256];
    pixels[254] = 0;
    pixels[255] = 0;
    for &(grey, count) in extra {
        pixels[grey] = count;
    }
    pixels
}

/// The reviewed reproduction: grey 85's one pixel is a far red, which takes
/// the palette's free entry; grey 85 then serves no pixel, so the far green
/// after it takes entry 85 and no two greys are merged (a merge of greys 1 and
/// 2 would draw grey 1 as 2).
#[test]
fn an_entry_whose_pixels_all_left_for_an_added_colour_is_free() {
    let base = greys(254);
    let far = [([255, 0, 0], 43_350), ([0, 240, 0], 38_400)];
    // Grey 80 is the green's nearest and its own pixel's.
    let pixels = grey_counts(&[(80, 2)]);
    let Patch::Patched { colors, merges, .. } = patch_of(&base, &far, &pixels) else {
        panic!("patched");
    };
    assert_eq!(merges, 0);
    assert_eq!((colors[254], colors[85]), ([255, 0, 0], [0, 240, 0]));
    assert_eq!(&colors[..3], &greys(3)[..]);
}

/// A far group that a colour added for another serves is that colour's too:
/// grey 88's one pixel is a red the red added serves, so grey 88 serves no
/// pixel and the green takes its entry.
#[test]
fn an_entry_whose_pixels_left_for_a_colour_that_serves_them_is_free() {
    let base = greys(254);
    let far = [
        ([255, 0, 0], 43_350),
        ([255, 8, 0], 42_033),
        ([0, 240, 0], 38_400),
    ];
    // Grey 85 keeps a pixel of its own; grey 80 is the green's and its own.
    let pixels = grey_counts(&[(85, 2), (80, 2)]);
    let Patch::Patched { colors, merges, .. } = patch_of(&base, &far, &pixels) else {
        panic!("patched");
    };
    assert_eq!(merges, 0);
    assert_eq!((colors[254], colors[88]), ([255, 0, 0], [0, 240, 0]));
    assert_eq!(colors[85], [85; 3]);
}
