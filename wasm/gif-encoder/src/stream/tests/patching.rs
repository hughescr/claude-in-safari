//! The far-pixel test and patched palettes, end to end: the reproductions of
//! small features a mean hid, the patched palette's answers, the colours kept
//! as shown, and a long drift.

use super::*;

/// The entry of `colors` nearest `pixel` and its squared error, by brute
/// force: the least error, the lowest index among equals.
fn brute(colors: &[[u8; 3]], pixel: &[u8; RGBA]) -> (u8, u32) {
    colors
        .iter()
        .enumerate()
        .map(|(i, &c)| (squared_error(pixel, c), i))
        .min()
        .map_or((0, 0), |(error, i)| (i as u8, error))
}

/// A palette patched (an entry moved, as a merge moves it; an entry given a
/// new colour; entries added) answers every pixel its cache and cells held
/// before the patch, and others, with the patched palette's brute-force
/// answer: a pixel cached as the entry that moved away, and one cached before
/// a new entry nearer to it was added, included.
#[test]
fn a_patched_palette_answers_for_its_own_colours() {
    let mut random = Xorshift(21);
    let colors: Vec<[u8; 3]> = (0..200).map(|_| random.colour()).collect();
    let mut palette = Palette::of(colors.clone()).unwrap();
    let mut pixels: Vec<[u8; RGBA]> = (0..30_000).map(|_| random.pixel()).collect();
    let moved = [colors[5][0], colors[5][1], colors[5][2], 255];
    let next_to_new = [colors[9][0] ^ 2, colors[9][1] ^ 2, colors[9][2] ^ 2, 255];
    pixels.extend([moved, next_to_new]);
    for pixel in &pixels {
        palette.match_pixel(pixel);
    }
    assert_eq!(palette.match_pixel(&moved).0, 5);
    let mut patched_colors = colors.clone();
    patched_colors[5] = [255, 0, 255];
    patched_colors[6] = std::array::from_fn(|c| colors[6][c] / 2 + colors[7][c] / 2);
    patched_colors.push([0, 255, 0]);
    patched_colors.push(colors[9].map(|c| c ^ 3));
    let changed: [bool; 256] = std::array::from_fn(|i| {
        i < patched_colors.len() && colors.get(i) != Some(&patched_colors[i])
    });
    let mut patched = palette.patched(patched_colors.clone(), &changed).unwrap();
    assert_ne!(brute(&patched_colors, &moved).0, 5);
    assert_eq!(
        usize::from(brute(&patched_colors, &next_to_new).0),
        patched_colors.len() - 1
    );
    let more: Vec<[u8; RGBA]> = (0..5000).map(|_| random.pixel()).collect();
    for pixel in pixels.iter().rev().chain(&more) {
        let want = brute(&patched_colors, pixel);
        assert_eq!(patched.match_pixel(pixel), want, "{pixel:?}");
    }
    // The palette it was patched from is unchanged.
    for pixel in &pixels {
        let want = brute(&colors, pixel);
        assert_eq!(palette.match_pixel(pixel), want, "{pixel:?}");
    }
}

/// The frames of the reviewed reproduction at 256 × 128: a grey ramp; grey
/// 128 with `count` pixels of red (254, 0, 0) where the decision sample looks
/// (a palette of exactly those two colours, carried); then those reds one
/// level up, 60 pixels the sample does not take near-white, and every other
/// pixel grey 129.
fn missed_by_the_mean(count: usize) -> [Vec<u8>; 3] {
    let (width, height) = (256, 128);
    let total = width * height;
    let mut sampled = vec![false; total];
    for ordinal in stratified_sample(total, total.div_ceil(DECISION_SAMPLES), Offsets::Hashed) {
        sampled[ordinal] = true;
    }
    let red = |i: usize| i < 2 * count && sampled[i];
    let white = |i: usize| (512..632).contains(&i) && !sampled[i];
    let frame = |colour: &dyn Fn(usize) -> [u8; 3]| -> Vec<u8> {
        (0..total)
            .flat_map(|i| {
                let [r, g, b] = colour(i);
                [r, g, b, 255]
            })
            .collect()
    };
    [
        frame(&|i| [(i % 256) as u8; 3]),
        frame(&|i| if red(i) { [254, 0, 0] } else { [128; 3] }),
        frame(&|i| {
            if red(i) {
                [255, 0, 0]
            } else if white(i) {
                [254; 3]
            } else {
                [129; 3]
            }
        }),
    ]
}

/// The reviewed reproductions: a carried palette of grey and red, then 50 or
/// 100 reds a level up, 60 near-white pixels and the rest of the grey a level
/// up. The mean rule alone accepted the carried palette (and for 100 reds the
/// full-pass rule did too), wrote the near-white as grey 128 and folded the
/// frame; the near-white are far from every colour of it, so it is not good
/// enough, and the frame is written exactly, as its own frame.
#[test]
fn a_few_far_pixels_a_mean_hides_are_written_exactly() {
    for count in [50, 100] {
        let frames = missed_by_the_mean(count);
        let mut stream = new_stream(256, 128, 10, NO_LIMIT);
        for (k, frame) in frames.iter().enumerate() {
            stream.add_frame(frame, 10 * k as u32).unwrap();
        }
        assert_eq!(stream.stats().local_palettes, 2, "{count} reds");
        let gif = decode(stream.finish(30).unwrap());
        let delays: Vec<u16> = gif.frames.iter().map(|f| f.delay).collect();
        assert_eq!(delays, vec![10, 10, 10], "{count} reds: no frame folded");
        let error = max_error(&gif.frames[2].picture, &frames[2]);
        assert_eq!(error, 0, "{count} reds");
    }
}

/// `page` (`width` wide) with every pixel one level up in red, but for a red
/// column one pixel wide at `x`.
fn red_column(page: &[u8], width: usize, x: usize) -> Vec<u8> {
    let mut next = nudged(page, width, rect(0, 0, width, page.len() / RGBA / width));
    for y in 0..page.len() / RGBA / width {
        paint(&mut next, width, rect(x, y, 1, 1), [255, 0, 0]);
    }
    next
}

/// A red column one pixel wide on a 1920 × 1080 page that changes by a level
/// everywhere: 1,080 red pixels in two million are under the mean rule in the
/// global palette, which has no red. On a grey page the change is two colours
/// (written exactly); on a page of more colours than a palette holds the
/// global palette is patched with the red. Either way every pixel of the
/// column is pure red.
#[test]
fn a_red_column_one_pixel_wide_is_red() {
    let (width, height) = (1920, 1080);
    let grey = solid(width, height, [128, 128, 128]);
    let mut random = Xorshift(5);
    let shades: Vec<u8> = (0..width * height)
        .flat_map(|i| {
            let t = (((i % width) / 8 + (i / width) / 8) % 190) as u8;
            let blue = 60 + t + random.below(3) as u8;
            [40 + t, 40 + t, blue, 255]
        })
        .collect();
    for (name, page) in [("grey", &grey), ("shaded", &shades)] {
        let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
        stream.add_frame(page, 0).unwrap();
        let next = red_column(page, width, 1000);
        stream.add_frame(&next, 10).unwrap();
        let stats = stream.stats();
        let patched = u32::from(name == "shaded");
        assert_eq!(stats.patched_palettes, patched, "{name}: {stats:?}");
        let gif = decode(stream.finish(20).unwrap());
        assert_eq!(gif.frames.len(), 2, "{name}");
        let picture = &gif.frames[1].picture;
        for y in 0..height {
            assert_eq!(picture[y * width + 1000], [255, 0, 0], "{name}: row {y}");
        }
        let written = Measure::of(picture, &next, page);
        assert!(written.good(), "{name}: {written:?}");
    }
}

/// How the colours a picture shows fit the pixels that changed.
#[derive(Debug)]
struct Measure {
    error: u64,
    far: u32,
    changed: usize,
}

impl Measure {
    /// `picture` (RGB, decoded) at the pixels of `next` that differ from
    /// `before`.
    fn of(picture: &[[u8; 3]], next: &[u8], before: &[u8]) -> Self {
        let mut measure = Measure {
            error: 0,
            far: 0,
            changed: 0,
        };
        let pixels = next
            .as_chunks::<RGBA>()
            .0
            .iter()
            .zip(before.as_chunks::<RGBA>().0);
        for (&shown, (pixel, before)) in picture.iter().zip(pixels) {
            if pixel != before {
                let error = squared_error(pixel, shown);
                measure.error += u64::from(error);
                measure.far += u32::from(error > FAR_ERROR);
                measure.changed += 1;
            }
        }
        measure
    }

    fn good(&self) -> bool {
        self.error <= mean_limit(self.changed) && self.far <= FAR_PIXELS
    }
}

/// A page of shades of blue-grey along a line, with a random 0 to 2 more
/// blue: more colours than a palette holds, which one palette fits closely;
/// `shift` moves the shades along the page.
fn shaded_page(random: &mut Xorshift, width: usize, height: usize, shift: usize) -> Vec<u8> {
    (0..width * height)
        .flat_map(|i| {
            let t = ((i % width + i / width + shift) % 160) as u8;
            [40 + t, 40 + t, 60 + t + random.below(3) as u8, 255]
        })
        .collect()
}

/// Each changed pixel of `next` (against `before`) shows in `picture` the
/// colour of `colors` nearest it (brute force).
fn assert_nearest(picture: &[[u8; 3]], colors: &[[u8; 3]], next: &[u8], before: &[u8], name: &str) {
    let pixels = next
        .as_chunks::<RGBA>()
        .0
        .iter()
        .zip(before.as_chunks::<RGBA>().0);
    for (at, (pixel, before)) in pixels.enumerate() {
        if pixel != before {
            let want = colors[usize::from(brute(colors, pixel).0)];
            assert_eq!(picture[at], want, "{name}: pixel {at}");
        }
    }
}

/// A frame written in a patched palette (the global one patched in entries
/// its frame does not use; a carried palette of 255 colours, every one used,
/// patched by a merge) shows each changed pixel as the patched palette's
/// nearest colour (brute force), and the colours kept as shown are the
/// picture.
#[test]
fn a_patched_frame_shows_each_pixel_its_nearest_patched_colour() {
    let (width, height) = (96, 64);
    let mut random = Xorshift(31);
    let first = shaded_page(&mut random, width, height, 0);
    let mut badge = nudged(&first, width, rect(0, 0, width, height));
    paint(&mut badge, width, rect(10, 10, 6, 4), [255, 0, 0]);
    paint(&mut badge, width, rect(40, 30, 3, 3), [0, 200, 0]);
    let all: Vec<u8> = (0..width * height)
        .flat_map(|i| {
            let k = (i % PALETTE_COLORS) as u8;
            [k, k, 128, 255]
        })
        .collect();
    let mut merge = nudged(&all, width, rect(0, 0, width, height));
    paint(&mut merge, width, rect(50, 5, 5, 5), [255, 0, 0]);
    let frames = [&first, &badge, &all, &merge];
    let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    let mut outcomes = Vec::new();
    for (k, frame) in frames.iter().enumerate() {
        let before = stream.previous().to_vec();
        stream.add_frame(frame, 10 * k as u32).unwrap();
        outcomes.push(stream.patching.borrow().clone());
        let name = format!("frame {k}");
        assert_shown_is_decoded(&mut stream, 10 * k as u32 + 5, &name);
        if k == 1 || k == 3 {
            let colors = stream.carried.as_ref().unwrap().colors.clone();
            let gif = decode(stream.finish(10 * k as u32 + 5).unwrap());
            assert_nearest(&gif.frames[k].picture, &colors, frame, &before, &name);
        }
    }
    assert_eq!(stream.stats().patched_palettes, 2);
    assert_eq!(
        outcomes[1],
        [(Choice::Patched, Patching::Made { merges: 0 })],
        "{outcomes:?}"
    );
    assert!(
        matches!(outcomes[3][..], [(Choice::Patched, Patching::Made { merges })] if merges > 0),
        "{outcomes:?}"
    );
}

/// The palette indices of the last frame of `gif` and its transparent index
/// (`gif` crate), with its rectangle.
fn last_frame_indices(gif: &[u8]) -> (Rect, Vec<u8>, Option<u8>) {
    let mut options = DecodeOptions::new();
    options.set_color_output(ColorOutput::Indexed);
    let mut decoder = options.read_info(gif).unwrap();
    let mut last = None;
    while let Some(frame) = decoder.read_next_frame().unwrap() {
        let r = rect(
            usize::from(frame.left),
            usize::from(frame.top),
            usize::from(frame.width),
            usize::from(frame.height),
        );
        last = Some((r, frame.buffer.to_vec(), frame.transparent));
    }
    last.unwrap()
}

/// A frame written in a patched palette whose changed pixels mostly keep the
/// colour the GIF shows (a page a level redder, which the global palette and
/// the palette patched from it write as before) writes those pixels
/// transparent: colours are compared, across the change of palette, so the
/// picture is the frame's, and the colours kept as shown are the picture.
#[test]
fn a_patched_palette_hides_the_colours_already_shown() {
    let (width, height) = (96, 64);
    let mut random = Xorshift(33);
    let first = shaded_page(&mut random, width, height, 0);
    let mut badge = nudged(&first, width, rect(0, 0, width, height));
    paint(&mut badge, width, rect(20, 20, 8, 5), [255, 0, 0]);
    let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&badge, 10).unwrap();
    assert_eq!(stream.stats().patched_palettes, 1);
    assert_shown_is_decoded(&mut stream, 15, "the badge");
    let bytes = stream.finish(20).unwrap().to_vec();
    let (frame, indices, transparent) = last_frame_indices(&bytes);
    assert_eq!(transparent, Some(TRANSPARENT_INDEX));
    let hidden = indices
        .iter()
        .enumerate()
        .filter(|&(k, &index)| {
            let at = (frame.top + k / frame.width) * width + frame.left + k % frame.width;
            let pixel = at * RGBA..at * RGBA + 4;
            index == TRANSPARENT_INDEX && first[pixel.clone()] != badge[pixel]
        })
        .count();
    let many = hidden > width * height / 5;
    assert!(many, "{hidden} changed pixels hidden");
    let gif = decode(&bytes);
    let colors = stream.carried.as_ref().unwrap().colors.clone();
    assert_nearest(&gif.frames[1].picture, &colors, &badge, &first, "the badge");
}

/// The reviewed reproduction of a stale count, end to end: a carried palette
/// of exactly greys 0 to 253 (one entry free), then a frame whose first row
/// is each of those greys once but for grey 85, there red, plus a green and a
/// near-black (256 colours: no exact palette). The carried palette is
/// patched: the red takes the free entry, and grey 85, whose one pixel was
/// the red, serves none, so the green takes its entry and no two greys are
/// merged; every grey shows as itself (a merge of greys 1 and 2 drew grey 1
/// as 2).
#[test]
fn an_entry_whose_one_pixel_was_patched_away_takes_the_next_colour() {
    let (width, height) = (256, 256);
    let mut stream = new_stream(width as u16, height as u16, 1, NO_LIMIT);
    stream.add_frame(&busy_page(width, height, 11), 0).unwrap();
    let ramp: Vec<u8> = (0..width)
        .flat_map(|k| {
            let v = ((k + 1) % 254) as u8;
            [v, v, v, 255]
        })
        .collect::<Vec<u8>>()
        .repeat(height);
    stream.add_frame(&ramp, 10).unwrap();
    assert_eq!(stream.carried.as_ref().unwrap().colors.len(), 254);
    let mut next: Vec<u8> = (0..254u8).flat_map(|v| [v, v, v, 255]).collect();
    next[4 * 85..4 * 86].copy_from_slice(&[255, 0, 0, 255]);
    next.extend([0, 240, 0, 255, 0, 0, 1, 255]);
    let first_row = width * RGBA;
    let all_changed = next
        .as_chunks::<RGBA>()
        .0
        .iter()
        .zip(ramp[..first_row].as_chunks::<RGBA>().0)
        .all(|(a, b)| a != b);
    assert!(all_changed);
    next.extend_from_slice(&ramp[first_row..]);
    stream.add_frame(&next, 20).unwrap();
    assert_eq!(
        stream.patching.borrow()[..],
        [(Choice::Patched, Patching::Made { merges: 0 })]
    );
    assert_eq!(stream.written_in.get(), Some(Choice::Patched));
    for (at, pixel) in next[..first_row].as_chunks::<RGBA>().0.iter().enumerate() {
        let want = if at == width - 1 {
            [0; 3]
        } else {
            [pixel[0], pixel[1], pixel[2]]
        };
        assert_eq!(stream.shown[at], packed(want), "pixel {at}");
    }
}

/// Forty frames whose colours drift along a page and away from the first
/// frame's, each with a badge of a colour none of its palettes has in a new
/// place: palettes are patched again and again, and learned when patching
/// will not do, and every frame is written good enough (a mean squared error
/// per channel within the threshold, at most the far pixels allowed), so
/// repeated patching does not blur a palette past the mean rule.
#[test]
fn a_long_drift_stays_good_enough_through_repeated_patches() {
    let (width, height) = (80, 48);
    let mut random = Xorshift(41);
    let badges = [[255, 0, 0], [0, 220, 0], [255, 0, 255], [0, 0, 255]];
    let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    let mut before = shaded_page(&mut random, width, height, 0);
    stream.add_frame(&before, 0).unwrap();
    let mut worst: f64 = 0.0;
    for k in 1..40 {
        let mut frame: Vec<u8> = shaded_page(&mut random, width, height, 2 * k)
            .as_chunks::<RGBA>()
            .0
            .iter()
            .flat_map(|p| {
                [
                    p[0].saturating_add(2 * k as u8),
                    p[1],
                    p[2].saturating_sub(k as u8),
                    255,
                ]
            })
            .collect();
        let at = rect(random.below(width - 6), random.below(height - 4), 6, 4);
        paint(&mut frame, width, at, badges[k % badges.len()]);
        stream.add_frame(&frame, 10 * k as u32).unwrap();
        let gif = decode(stream.finish(10 * k as u32 + 5).unwrap());
        let written = Measure::of(&gif.frames.last().unwrap().picture, &frame, &before);
        let stats = stream.stats();
        assert!(written.good(), "frame {k}: {written:?}, {stats:?}");
        worst = worst.max(written.error as f64 / (3 * written.changed) as f64);
        before = frame;
    }
    let stats = stream.stats();
    assert!(stats.patched_palettes >= 10, "{stats:?}");
    assert!(worst <= LOCAL_PALETTE_MSE as f64, "{worst}");
}
