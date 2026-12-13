use super::*;
use gif::{ColorOutput, DecodeOptions, Repeat};

const W: usize = 16;
const H: usize = 8;

/// Large enough that no test GIF reaches it unless the test means it to.
const NO_LIMIT: usize = usize::MAX;

/// A stream as [`GifStream::new`] makes it (memory never runs out here).
fn new_stream(width: u16, height: u16, speed: i32, max_bytes: usize) -> GifStream {
    GifStream::new(width, height, speed, max_bytes).unwrap()
}

fn solid(width: usize, height: usize, rgb: [u8; 3]) -> Vec<u8> {
    [rgb[0], rgb[1], rgb[2], 255].repeat(width * height)
}

fn paint(image: &mut [u8], width: usize, rect: Rect, rgb: [u8; 3]) {
    for y in rect.top..rect.top + rect.height {
        for x in rect.left..rect.left + rect.width {
            image[(y * width + x) * RGBA..][..RGBA].copy_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
        }
    }
}

fn rect(left: usize, top: usize, width: usize, height: usize) -> Rect {
    Rect {
        left,
        top,
        width,
        height,
    }
}

/// One decoded frame: where it was written, its delay, whether it has a
/// transparent index or a colour table of its own, and the composited picture
/// after it (RGB).
struct Decoded {
    rect: Rect,
    delay: u16,
    transparent: Option<u8>,
    local_palette: bool,
    picture: Vec<[u8; 3]>,
}

struct DecodedGif {
    width: usize,
    height: usize,
    repeat: Repeat,
    palette_len: usize,
    frames: Vec<Decoded>,
}

fn decode(bytes: &[u8]) -> DecodedGif {
    let mut options = DecodeOptions::new();
    options.set_color_output(ColorOutput::Indexed);
    let mut decoder = options.read_info(bytes).expect("a GIF header");
    let width = usize::from(decoder.width());
    let height = usize::from(decoder.height());
    let global = decoder.global_palette().expect("a global palette").to_vec();
    let mut canvas = vec![[0u8; 3]; width * height];
    let mut frames = Vec::new();
    while let Some(frame) = decoder.read_next_frame().expect("a frame") {
        let r = rect(
            usize::from(frame.left),
            usize::from(frame.top),
            usize::from(frame.width),
            usize::from(frame.height),
        );
        let palette = frame.palette.clone().unwrap_or_else(|| global.clone());
        for y in 0..r.height {
            for x in 0..r.width {
                let index = frame.buffer[y * r.width + x];
                if Some(index) == frame.transparent {
                    continue;
                }
                let at = usize::from(index) * 3;
                canvas[(r.top + y) * width + r.left + x] =
                    [palette[at], palette[at + 1], palette[at + 2]];
            }
        }
        frames.push(Decoded {
            rect: r,
            delay: frame.delay,
            transparent: frame.transparent,
            local_palette: frame.palette.is_some(),
            picture: canvas.clone(),
        });
    }
    DecodedGif {
        width,
        height,
        repeat: decoder.repeat(),
        palette_len: global.len(),
        frames,
    }
}

/// Frames to add: RGBA pixels and their capture time in hundredths of a second.
type Timeline<'a> = Vec<(&'a [u8], u32)>;

/// Encode `frames` and finish at `end`.
fn encode(frames: &[(&[u8], u32)], end: u32, speed: i32) -> Vec<u8> {
    let mut stream = new_stream(W as u16, H as u16, speed, NO_LIMIT);
    for (pixels, at) in frames {
        stream.add_frame(pixels, *at).unwrap();
    }
    stream.finish(end).unwrap().to_vec()
}

/// The largest per-channel difference between a composited picture and the
/// RGBA input.
fn max_error(picture: &[[u8; 3]], rgba: &[u8]) -> u8 {
    picture
        .iter()
        .zip(rgba.as_chunks::<RGBA>().0)
        .flat_map(|(got, want)| (0..3).map(move |c| got[c].abs_diff(want[c])))
        .max()
        .unwrap_or(0)
}

#[test]
fn changed_rect_of_identical_images_is_none() {
    let a = solid(W, H, [10, 20, 30]);
    assert_eq!(changed_rect(&a, &a, W, H), None);
}

#[test]
fn changed_rect_of_one_pixel_is_that_pixel() {
    let a = solid(W, H, [10, 20, 30]);
    let mut b = a.clone();
    paint(&mut b, W, rect(5, 3, 1, 1), [200, 0, 0]);
    assert_eq!(changed_rect(&b, &a, W, H), Some(rect(5, 3, 1, 1)));
}

#[test]
fn changed_rect_bounds_separate_changes() {
    let a = solid(W, H, [10, 20, 30]);
    let mut b = a.clone();
    paint(&mut b, W, rect(9, 1, 2, 1), [200, 0, 0]);
    paint(&mut b, W, rect(2, 6, 1, 1), [0, 200, 0]);
    paint(&mut b, W, rect(15, 4, 1, 1), [0, 0, 200]);
    assert_eq!(changed_rect(&b, &a, W, H), Some(rect(2, 1, 14, 6)));
}

#[test]
fn changed_rect_at_the_corners() {
    let a = solid(W, H, [10, 20, 30]);
    let mut b = a.clone();
    paint(&mut b, W, rect(0, 0, 1, 1), [1, 2, 3]);
    paint(&mut b, W, rect(W - 1, H - 1, 1, 1), [1, 2, 3]);
    assert_eq!(changed_rect(&b, &a, W, H), Some(rect(0, 0, W, H)));
}

#[test]
fn writes_a_looping_gif89a_of_the_frame_size_with_a_full_global_palette() {
    let a = solid(W, H, [250, 250, 250]);
    let bytes = encode(&[(&a, 0)], 10, 10);
    assert_eq!(&bytes[..6], b"GIF89a");
    assert_eq!(*bytes.last().unwrap(), 0x3B);
    let gif = decode(&bytes);
    assert_eq!((gif.width, gif.height), (W, H));
    assert_eq!(gif.repeat, Repeat::Infinite);
    assert_eq!(gif.palette_len, 256 * 3);
    assert_eq!(gif.frames.len(), 1);
    assert_eq!(gif.frames[0].rect, rect(0, 0, W, H));
    assert_eq!(gif.frames[0].transparent, None);
    assert!(!gif.frames[0].local_palette);
    assert_eq!(gif.frames[0].delay, 10);
}

#[test]
fn later_frames_hold_only_the_changed_rectangle_with_unchanged_pixels_transparent() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(4, 2, 3, 2), [20, 20, 20]);
    paint(&mut b, W, rect(10, 5, 1, 1), [20, 20, 20]);
    let gif = decode(&encode(&[(&a, 0), (&b, 10)], 30, 10));
    assert_eq!(gif.frames.len(), 2);
    let second = &gif.frames[1];
    assert_eq!(second.rect, rect(4, 2, 7, 4));
    assert_eq!(second.transparent, Some(TRANSPARENT_INDEX));
    assert_eq!(second.delay, 20);
    for (frame, input) in gif.frames.iter().zip([&a, &b]) {
        assert!(
            max_error(&frame.picture, input) <= 8,
            "composited frame differs from its input"
        );
    }
}

/// Each frame is shown from its capture to the next frame that changed
/// something; an unchanged frame adds its time to the frame before it.
#[test]
fn an_unchanged_frame_extends_the_delay_of_the_frame_before() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(0, 0, 2, 2), [0, 0, 0]);
    let mut stream = new_stream(W as u16, H as u16, 10, NO_LIMIT);
    for (pixels, at) in [(&a, 0), (&a, 10), (&a, 30), (&b, 35), (&b, 65)] {
        stream.add_frame(pixels, at).unwrap();
    }
    assert_eq!(stream.stats().folded, 3);
    let gif = decode(stream.finish(72).unwrap());
    let delays: Vec<u16> = gif.frames.iter().map(|f| f.delay).collect();
    assert_eq!(delays, vec![35, 37]);
}

/// Frames given closer together than browsers show still count for 2
/// hundredths each, so no delay is shorter.
#[test]
fn every_frame_counts_for_at_least_the_shortest_delay() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(0, 0, 2, 2), [0, 0, 0]);
    let gif = decode(&encode(&[(&a, 0), (&b, 1), (&a, 1)], 1, 10));
    let delays: Vec<u16> = gif.frames.iter().map(|f| f.delay).collect();
    assert_eq!(delays, vec![2, 2, 2]);
}

/// The sum of every frame's delay, in hundredths of a second.
fn total_delay(gif: &DecodedGif) -> u32 {
    gif.frames.iter().map(|f| u32::from(f.delay)).sum()
}

/// The playing time a finish reports is the sum of the delays it wrote: with
/// changed, folded and refolded frames, frames closer than the shortest delay,
/// an end at the last frame, continuations, and after earlier finishes.
#[test]
fn a_finish_reports_the_playing_time_it_wrote() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(0, 0, 2, 2), [0, 0, 0]);
    let cases: [(&str, Timeline, u32); 5] = [
        ("one frame", vec![(&a, 0)], 20),
        (
            "changes and folds",
            vec![(&a, 0), (&b, 20), (&b, 40), (&a, 60)],
            80,
        ),
        (
            "closer than the shortest delay",
            vec![(&a, 0), (&b, 1), (&a, 1)],
            1,
        ),
        ("ended at the last frame", vec![(&a, 0), (&b, 30)], 30),
        (
            "past one frame's delay",
            vec![(&a, 0), (&b, 70_000)],
            140_000,
        ),
    ];
    for (name, frames, end) in cases {
        let mut stream = new_stream(W as u16, H as u16, 10, NO_LIMIT);
        for (pixels, at) in &frames {
            stream.add_frame(pixels, *at).unwrap();
            stream.finish(*at + 5).unwrap();
            let early = total_delay(&decode(stream.finish_bytes().unwrap()));
            assert_eq!(
                stream.finished_delay(),
                Some(early),
                "{name}: after a frame"
            );
        }
        let gif = decode(stream.finish(end).unwrap());
        assert_eq!(stream.finished_delay(), Some(total_delay(&gif)), "{name}");
    }
    let mut stream = new_stream(W as u16, H as u16, 10, NO_LIMIT);
    assert_eq!(stream.finished_delay(), None);
    stream.add_frame(&a, 0).unwrap();
    stream.finish(10).unwrap();
    stream.add_frame(&b, 20).unwrap();
    assert_eq!(
        stream.finished_delay(),
        None,
        "a frame after a finish takes it back"
    );
}

/// A still page held for 655.35 s (exactly what one frame holds), 700 s and
/// 1,300 s, ended at once and through unchanged frames: the GIF keeps the
/// whole duration, and the picture stays the same.
#[test]
fn a_delay_past_one_frame_continues_in_transparent_frames_keeping_the_total() {
    let a = solid(W, H, [250, 250, 250]);
    let cases: [(&str, u32, Timeline); 6] = [
        ("655.35 s ended at once", 65_535, vec![(&a, 0)]),
        ("700 s ended at once", 70_000, vec![(&a, 0)]),
        ("1,300 s ended at once", 130_000, vec![(&a, 0)]),
        ("655.35 s folded", 65_535, vec![(&a, 0), (&a, 65_000)]),
        ("700 s folded", 70_000, vec![(&a, 0), (&a, 35_000)]),
        (
            "1,300 s folded",
            130_000,
            vec![(&a, 0), (&a, 10), (&a, 65_010)],
        ),
    ];
    for (name, total, frames) in cases {
        let gif = decode(&encode(&frames, total, 10));
        assert_eq!(total_delay(&gif), total, "{name}");
        assert_eq!(
            gif.frames.len(),
            1 + usize::try_from(total.div_ceil(65_535) - 1).unwrap(),
            "{name}: one frame, then one continuation per further 65,535"
        );
        for frame in &gif.frames[1..] {
            assert_eq!(frame.rect, rect(0, 0, 1, 1), "{name}");
            assert_eq!(frame.transparent, Some(TRANSPARENT_INDEX), "{name}");
        }
        let last = gif.frames.last().unwrap();
        assert!(max_error(&last.picture, &a) <= 8, "{name}");
    }
}

/// A long still stretch followed by a change: the change comes after the whole
/// delay, and every frame after it is right.
#[test]
fn a_long_still_stretch_before_a_change_keeps_its_duration_and_the_change() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(3, 2, 4, 3), [20, 20, 20]);
    let gif = decode(&encode(&[(&a, 0), (&a, 100), (&b, 130_100)], 130_125, 10));
    assert_eq!(total_delay(&gif), 130_125);
    let at_change = gif.frames.len() - 1;
    assert_eq!(gif.frames[at_change].rect, rect(3, 2, 4, 3));
    assert_eq!(gif.frames[at_change].delay, 25);
    assert!(max_error(&gif.frames[at_change - 1].picture, &a) <= 8);
    assert!(max_error(&gif.frames[at_change].picture, &b) <= 8);
}

/// A delay of `u32::MAX`, from an identical frame or from a changed one that
/// changes no colour shown (folded alike), and 2 more at the finish: the
/// delays saturate, and the size projected before the finish is the size
/// written.
#[test]
fn a_delay_past_u32_saturates_rather_than_wraps() {
    let a = solid(W, H, [250, 250, 250]);
    let grey = solid(W, H, [85, 85, 85]);
    let nudge = solid(W, H, [86, 85, 85]);
    for (name, first, second) in [
        ("identical", &a, &a),
        ("changes no colour shown", &grey, &nudge),
    ] {
        let mut stream = new_stream(W as u16, H as u16, 10, NO_LIMIT);
        stream.add_frame(first, 0).unwrap();
        let written = stream.written();
        stream.add_frame(second, u32::MAX).unwrap();
        assert_eq!(stream.written(), written, "{name}: folded");
        let projected = stream.finished_len();
        let bytes = stream.finish(u32::MAX).unwrap().to_vec();
        assert_eq!(projected, bytes.len(), "{name}");
        let gif = decode(&bytes);
        let total: u64 = gif.frames.iter().map(|f| u64::from(f.delay)).sum();
        assert_eq!(total, u64::from(u32::MAX), "{name}");
        assert_eq!(
            gif.frames.len(),
            u32::MAX.div_ceil(65_535) as usize,
            "{name}"
        );
    }
}

/// A page on which a colour the first frame lacked appears: the frame that
/// brings it carries a colour table of its own, which has it, while the global
/// palette (learned from the first frame) does not.
#[test]
fn a_colour_the_first_frame_lacks_comes_in_a_local_palette() {
    let mut first = solid(W, H, [255, 255, 255]);
    paint(&mut first, W, rect(0, 0, W, 2), [30, 30, 30]);
    let mut later = first.clone();
    paint(&mut later, W, rect(4, 3, 8, 4), [220, 30, 40]);
    let gif = decode(&encode(&[(&first, 0), (&later, 10)], 20, 1));
    let panel = &gif.frames[1];
    assert!(panel.local_palette);
    assert_eq!(panel.transparent, Some(TRANSPARENT_INDEX));
    assert_eq!(panel.rect, rect(4, 3, 8, 4));
    assert!(max_error(&panel.picture, &later) <= 16);
    assert!(!gif.frames[0].local_palette);
}

/// A changed frame in colours the global palette has keeps the global palette.
#[test]
fn a_frame_the_global_palette_fits_has_no_local_palette() {
    let mut first = solid(W, H, [255, 255, 255]);
    paint(&mut first, W, rect(0, 0, W, 2), [30, 30, 30]);
    paint(&mut first, W, rect(0, 6, W, 2), [220, 30, 40]);
    let mut later = first.clone();
    paint(&mut later, W, rect(4, 3, 8, 2), [220, 30, 40]);
    paint(&mut later, W, rect(4, 5, 8, 1), [30, 30, 30]);
    let mut stream = new_stream(W as u16, H as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&later, 10).unwrap();
    assert_eq!(stream.stats().local_palettes, 0);
    let gif = decode(stream.finish(20).unwrap());
    assert!(!gif.frames[1].local_palette);
    assert!(max_error(&gif.frames[1].picture, &later) <= 8);
}

/// The threshold: a sub-frame whose global-palette error is just under it
/// keeps the global palette; one well over it gets its own.
#[test]
fn the_local_palette_threshold_separates_a_close_colour_from_a_new_one() {
    let base = solid(W, H, [128, 128, 128]);
    let at_error = |level: u8| {
        let mut later = base.clone();
        paint(
            &mut later,
            W,
            rect(0, 0, W, 4),
            [128 + level, 128 - level, 128],
        );
        let mut stream = new_stream(W as u16, H as u16, 1, NO_LIMIT);
        stream.add_frame(&base, 0).unwrap();
        stream.add_frame(&later, 10).unwrap();
        stream.stats().local_palettes
    };
    // 5 levels off on two channels: a mean squared error of about 17 per channel.
    assert_eq!(at_error(5), 0);
    // 12 levels: about 96, well over the threshold; 40 levels: about 1,067.
    assert_eq!(at_error(12), 1);
    assert_eq!(at_error(40), 1);
}

/// A frame `width` pixels wide in which pixel `i` (row-major) is `even` for even
/// `i` and `odd` otherwise: with an odd `width`, a checkerboard.
fn alternating(width: usize, height: usize, even: [u8; 3], odd: [u8; 3]) -> Vec<u8> {
    (0..width * height)
        .flat_map(|i| {
            let [r, g, b] = if i % 2 == 0 { even } else { odd };
            [r, g, b, 255]
        })
        .collect()
}

/// A change of two colours in a pattern as long as the sampling stride is
/// still exactly those two colours: the palette is the colours themselves, not
/// a learned approximation of a sample that could see only one of them.
#[test]
fn a_periodic_two_colour_change_keeps_both_colours_exactly() {
    let (width, height) = (513, 252);
    let first = solid(width, height, [255, 255, 255]);
    let later = alternating(width, height, [255, 0, 0], [0, 0, 255]);
    for speed in [1, 10] {
        let mut stream = new_stream(width as u16, height as u16, speed, NO_LIMIT);
        stream.add_frame(&first, 0).unwrap();
        stream.add_frame(&later, 10).unwrap();
        assert_eq!(stream.stats().local_palettes, 1, "speed {speed}");
        let gif = decode(stream.finish(20).unwrap());
        assert!(gif.frames[1].local_palette, "speed {speed}");
        assert_eq!(
            max_error(&gif.frames[1].picture, &later),
            0,
            "speed {speed}"
        );
    }
}

/// One new pixel is one new colour: the palette has it exactly, where NeuQuant
/// learning from a single sample gives a grey.
#[test]
fn a_single_changed_pixel_keeps_its_colour_exactly() {
    let (width, height) = (16, 16);
    let first = solid(width, height, [255, 255, 255]);
    let mut later = first.clone();
    paint(&mut later, width, rect(0, 0, 1, 1), [255, 0, 0]);
    for speed in [1, 10] {
        let mut stream = new_stream(width as u16, height as u16, speed, NO_LIMIT);
        stream.add_frame(&first, 0).unwrap();
        stream.add_frame(&later, 10).unwrap();
        let gif = decode(stream.finish(20).unwrap());
        assert_eq!(gif.frames[1].rect, rect(0, 0, 1, 1), "speed {speed}");
        assert_eq!(gif.frames[1].picture[0], [255, 0, 0], "speed {speed}");
        assert_eq!(
            max_error(&gif.frames[1].picture, &later),
            0,
            "speed {speed}"
        );
    }
}

/// A change of exactly 255 colours (the most a table holds beside the
/// transparent index) is all of them exactly.
#[test]
fn a_change_of_255_colours_is_exact() {
    let (width, height) = (32, 16);
    let first = solid(width, height, [255, 255, 255]);
    let exact: Vec<u8> = (0..width * height)
        .flat_map(|i| {
            let step = (i % 255) as u8;
            [step, 7, 200 - step / 2, 255]
        })
        .collect();
    let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&exact, 10).unwrap();
    let gif = decode(stream.finish(20).unwrap());
    assert!(gif.frames[1].local_palette);
    assert_eq!(max_error(&gif.frames[1].picture, &exact), 0);
}

/// A pattern of more than 255 colours that repeats at the sampling stride is
/// still learned from both of its phases.
#[test]
fn a_periodic_change_of_many_colours_is_learned_from_both_phases() {
    let (width, height) = (513, 252);
    let first = solid(width, height, [255, 255, 255]);
    let later: Vec<u8> = (0..width * height)
        .flat_map(|i| {
            let step = (i / 2 % 256) as u8;
            if i % 2 == 0 {
                [255, step, 0, 255]
            } else {
                [0, step, 255, 255]
            }
        })
        .collect();
    for speed in [1, 10] {
        let mut stream = new_stream(width as u16, height as u16, speed, NO_LIMIT);
        stream.add_frame(&first, 0).unwrap();
        stream.add_frame(&later, 10).unwrap();
        assert_eq!(stream.stats().local_palettes, 1, "speed {speed}");
        let gif = decode(stream.finish(20).unwrap());
        assert!(
            max_error(&gif.frames[1].picture, &later) <= 48,
            "speed {speed}"
        );
    }
}

/// A sample takes one pixel per stratum, and a pattern that alternates between
/// two colour families (512 colours, so no exact palette applies) is sampled in
/// both phases at every stride (a plain even stride would see only one), with
/// either way of placing the pixel in its stratum.
#[test]
fn a_stratified_sample_sees_every_phase_of_a_periodic_pattern() {
    let pixels: Vec<[u8; RGBA]> = (0..20_000usize)
        .map(|i| {
            let step = (i / 2 % 256) as u8;
            if i % 2 == 0 {
                [255, step, 0, 255]
            } else {
                [0, step, 255, 255]
            }
        })
        .collect();
    for offsets in [Offsets::Hashed, Offsets::Spread] {
        for stride in [1, 2, 4, 6, 10, 100] {
            let ordinals: Vec<usize> = stratified_sample(pixels.len(), stride, offsets).collect();
            assert!(
                ordinals
                    .iter()
                    .enumerate()
                    .all(|(stratum, &o)| o / stride == stratum),
                "{offsets:?}, stride {stride}: one per stratum, in order"
            );
            let taken: Vec<[u8; RGBA]> = ordinals.iter().map(|&o| pixels[o]).collect();
            assert_eq!(
                taken.len(),
                pixels.len().div_ceil(stride),
                "{offsets:?}, stride {stride}"
            );
            if stride > 1 {
                let red = taken.iter().filter(|p| p[0] == 255).count();
                let blue = taken.iter().filter(|p| p[2] == 255).count();
                assert!(
                    red > taken.len() / 4 && blue > taken.len() / 4,
                    "{offsets:?}, stride {stride}: {red} red, {blue} blue"
                );
            }
        }
        let again: Vec<usize> = stratified_sample(pixels.len(), 10, offsets).collect();
        assert!(
            again
                .iter()
                .copied()
                .eq(stratified_sample(pixels.len(), 10, offsets)),
            "{offsets:?}: deterministic"
        );
    }
}

/// The set holds colours in the order first seen, at most 255 of them, and finds
/// each again.
#[test]
fn a_colour_set_holds_255_colours_in_the_order_first_seen() {
    let mut set = ColourSet::new();
    for i in 0..PALETTE_COLORS {
        let color = [(i * 7 % 256) as u8, i as u8, 3];
        assert_eq!(set.insert(color), Some(i as u8));
        assert_eq!(set.insert(color), Some(i as u8));
    }
    assert_eq!(set.insert([1, 2, 4]), None);
    assert_eq!(set.insert([0, 0, 3]), Some(0));
    assert_eq!(set.index_of([7, 1, 3]), Some(1));
    assert_eq!(set.index_of([1, 2, 4]), None);
    assert_eq!(set.colors.len(), PALETTE_COLORS);
}

/// The delays of the frames of a GIF of one still picture shown for `delay`.
fn still_delays(delay: u32) -> Vec<u16> {
    let a = solid(W, H, [250, 250, 250]);
    let gif = decode(&encode(&[(&a, 0)], delay, 10));
    gif.frames.iter().map(|f| f.delay).collect()
}

/// A delay one hundredth past what a frame holds does not leave a continuation
/// of 1/100 s, which browsers show as 1/10 s: the frame before gives it one.
#[test]
fn a_continuation_is_never_shorter_than_the_shortest_delay() {
    assert_eq!(still_delays(65_535), vec![65_535]);
    assert_eq!(still_delays(65_536), vec![65_534, 2]);
    assert_eq!(still_delays(65_537), vec![65_535, 2]);
    assert_eq!(still_delays(131_071), vec![65_535, 65_534, 2]);
    assert_eq!(still_delays(131_072), vec![65_535, 65_535, 2]);
}

/// The size check counts the continuation frames `write_frame` writes.
#[test]
fn the_continuations_counted_are_the_continuations_written() {
    let around = |edge: u32| edge - 3..=edge + 3;
    let delays = around(65_535)
        .chain(around(131_070))
        .chain(around(196_605))
        .chain([2, 100, 1_000_000]);
    for delay in delays {
        let delays = still_delays(delay);
        assert_eq!(delays.len() - 1, continuations(delay), "delay {delay}");
        assert_eq!(delays.iter().map(|d| u32::from(*d)).sum::<u32>(), delay);
        assert!(
            delays.iter().all(|d| u32::from(*d) >= MIN_DELAY_CS),
            "delay {delay}: {delays:?}"
        );
    }
}

/// A change larger than a local palette learns from whole: it learns from a
/// spread of the changed pixels, and still holds the new colours.
#[test]
fn a_large_change_learns_its_palette_from_a_spread_of_its_pixels() {
    let (width, height) = (512, 160);
    assert!(width * height > LOCAL_PALETTE_SAMPLES);
    let first = solid(width, height, [255, 255, 255]);
    let mut later = first.clone();
    let half = height / 2;
    paint(&mut later, width, rect(0, 0, width, half), [220, 30, 40]);
    paint(&mut later, width, rect(0, half, width, half), [20, 160, 60]);
    let mut stream = new_stream(width as u16, height as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&later, 10).unwrap();
    assert_eq!(stream.stats().local_palettes, 1);
    let gif = decode(stream.finish(20).unwrap());
    assert!(max_error(&gif.frames[1].picture, &later) <= 8);
}

/// A local palette is the frame's alone: the global palette's colour cache
/// still gives the global palette's own answer for every colour it holds, so
/// a later frame in the global palette is right.
#[test]
fn a_local_palette_does_not_touch_the_global_palettes_cache() {
    let first = solid(W, H, [255, 255, 255]);
    let mut panel = first.clone();
    paint(&mut panel, W, rect(0, 0, 8, 8), [220, 30, 40]);
    paint(&mut panel, W, rect(8, 0, 8, 8), [20, 160, 60]);
    let mut back = panel.clone();
    paint(&mut back, W, rect(0, 0, 4, 8), [255, 255, 255]);
    let mut stream = new_stream(W as u16, H as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&panel, 10).unwrap();
    stream.add_frame(&back, 20).unwrap();
    assert_eq!(stream.stats().local_palettes, 1);
    let global = stream.global.as_ref().unwrap();
    for &(key, answer) in &global.cache {
        let pixel = key.to_le_bytes();
        let index = global.nearest.find([pixel[0], pixel[1], pixel[2]]);
        let error = squared_error(&pixel, global.colors[usize::from(index)]);
        assert_eq!(answer, error << 8 | u32::from(index), "{pixel:?}");
    }
    let gif = decode(stream.finish(30).unwrap());
    assert!(!gif.frames[2].local_palette);
    assert!(max_error(&gif.frames[1].picture, &panel) <= 8);
    assert!(max_error(&gif.frames[2].picture, &back) <= 8);
}

/// The GIF finished after every frame is a complete GIF of the frames so far;
/// finishing changes nothing that follows, so the last finish gives the same
/// bytes as a stream never finished before.
#[test]
fn a_finish_at_any_point_is_a_valid_gif_and_the_stream_goes_on() {
    let a = solid(W, H, [250, 250, 250]);
    let frames: Vec<Vec<u8>> = (0..6)
        .map(|i| {
            let mut f = a.clone();
            paint(&mut f, W, rect(i, i % H, 3, 2), [0, 0, 200]);
            f
        })
        .collect();
    let mut stream = new_stream(W as u16, H as u16, 1, NO_LIMIT);
    let mut unfinished = new_stream(W as u16, H as u16, 1, NO_LIMIT);
    for (i, frame) in frames.iter().enumerate() {
        let at = 10 * i as u32;
        stream.add_frame(frame, at).unwrap();
        unfinished.add_frame(frame, at).unwrap();
        let bytes = stream.finish(at + 20).unwrap().to_vec();
        assert_eq!(stream.finished_len(), bytes.len());
        let gif = decode(&bytes);
        assert_eq!(gif.frames.len(), i + 1);
        assert_eq!(gif.frames.last().unwrap().delay, 20);
        assert!(max_error(&gif.frames.last().unwrap().picture, frame) <= 8);
    }
    let last = stream.finish(70).unwrap().to_vec();
    assert_eq!(last, unfinished.finish(70).unwrap());
}

/// The size the stream projects for its finished GIF is the size finishing
/// writes: with continuation frames and with a local palette.
#[test]
fn the_projected_size_is_the_finished_size() {
    let mut first = solid(W, H, [255, 255, 255]);
    paint(&mut first, W, rect(0, 0, W, 2), [30, 30, 30]);
    let mut later = first.clone();
    paint(&mut later, W, rect(4, 3, 8, 4), [220, 30, 40]);
    let mut stream = new_stream(W as u16, H as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    let mark = stream.written();
    stream.add_frame(&later, 200_000).unwrap();
    // The first frame is written: with three continuation frames.
    let pending = stream.pending.as_ref().unwrap().len();
    assert_eq!(stream.finished_len(), stream.written() + pending + 1);
    assert!(stream.written() > mark + 3 * stream.continuation.len());
    let finished = stream.finish(200_002).unwrap().len();
    assert_eq!(finished, stream.written() + pending + 1);
    assert_eq!(stream.finished_len(), finished);
}

/// A frame that would take the finished GIF past the limit is refused and
/// changes nothing: the GIF ends with the frames before it, its delays intact.
#[test]
fn a_frame_past_the_size_limit_is_refused_and_changes_nothing() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(0, 0, W, H / 2), [20, 20, 20]);
    let mut probe = new_stream(W as u16, H as u16, 10, NO_LIMIT);
    probe.add_frame(&a, 0).unwrap();
    let room = probe.finished_len() + RESERVED_CONTINUATIONS * probe.continuation.len();
    let mut stream = new_stream(W as u16, H as u16, 10, room);
    stream.add_frame(&a, 0).unwrap();
    stream.add_frame(&a, 10).unwrap();
    assert_eq!(stream.add_frame(&b, 20), Err(StreamError::Full));
    let gif = decode(stream.finish(30).unwrap());
    assert_eq!(gif.frames.len(), 1);
    assert_eq!(gif.frames[0].delay, 30);
    assert!(max_error(&gif.frames[0].picture, &a) <= 8);

    let mut tiny = new_stream(W as u16, H as u16, 10, room - 1);
    assert_eq!(tiny.add_frame(&a, 0), Err(StreamError::Full));
    assert!(matches!(tiny.finish(10), Err(StreamError::NoFrames)));
    assert_eq!(tiny.finished_len(), 0);
}

/// The size of a GIF of one frame of `a` finished at `end`, with no limit.
fn one_frame_len(a: &[u8], end: u32) -> usize {
    encode(&[(a, 0)], end, 1).len()
}

/// An identical frame that would lengthen the pending delay past the room the
/// size limit keeps is refused and changes nothing: the delay stays what the
/// frames before it made, and the stream goes on.
#[test]
fn an_identical_frame_past_the_size_limit_is_refused_and_changes_nothing() {
    let a = solid(W, H, [250, 250, 250]);
    let room = one_frame_len(&a, 196_605);
    let mut stream = new_stream(W as u16, H as u16, 1, room);
    stream.add_frame(&a, 0).unwrap();
    stream.add_frame(&a, 65_535).unwrap();
    assert_eq!(stream.stats().folded, 1);
    // One continuation frame would be needed, and the room is for two beyond it.
    assert_eq!(stream.add_frame(&a, 65_536), Err(StreamError::Full));
    assert_eq!(stream.stats().folded, 1);
    let bytes = stream.finish(65_540).unwrap().to_vec();
    assert!(bytes.len() <= room);
    assert_eq!(total_delay(&decode(&bytes)), 65_540);
}

/// A changed frame that would write nothing (every pixel keeps the colour
/// shown) is folded like an identical one, so past the room the size limit
/// keeps it is refused the same way: the picture the next frame is compared
/// with stays the frame before's, and so do the colours kept as shown.
#[test]
fn a_frame_left_empty_past_the_size_limit_is_refused_and_changes_nothing() {
    let a = solid(W, H, [250, 250, 250]);
    let room = one_frame_len(&a, 196_605);
    let mut stream = new_stream(W as u16, H as u16, 1, room);
    stream.add_frame(&a, 0).unwrap();
    stream.add_frame(&a, 65_535).unwrap();
    let (shown, written) = (stream.shown.clone(), stream.written());
    let empty = nudged(&a, W, rect(0, 0, W, H));
    assert_eq!(stream.add_frame(&empty, 65_536), Err(StreamError::Full));
    assert_eq!(stream.previous(), &a[..]);
    assert!(stream.shown == shown && stream.written() == written);
    // Within the room it folds, and the picture compared with is its own.
    let mut roomy = new_stream(W as u16, H as u16, 1, room);
    roomy.add_frame(&a, 0).unwrap();
    let before = roomy.written();
    roomy.add_frame(&empty, 10).unwrap();
    assert_eq!(roomy.written(), before, "nothing written");
    assert_eq!((roomy.stats().folded, roomy.previous()), (0, &empty[..]));
    assert_shown_is_decoded(&mut stream, 65_540, "after the refusal");
}

/// A finish at an end that would write more continuation frames than the size
/// limit has room for is refused, changes nothing, and leaves the stream usable.
#[test]
fn a_finish_past_the_size_limit_is_refused_and_the_stream_stays_usable() {
    let a = solid(W, H, [250, 250, 250]);
    let room = one_frame_len(&a, 196_605);
    let mut stream = new_stream(W as u16, H as u16, 1, room);
    stream.add_frame(&a, 0).unwrap();
    assert!(matches!(stream.finish(196_606), Err(StreamError::Full)));
    assert!(stream.finish_bytes().is_none());
    let bytes = stream.finish(100_000).unwrap().to_vec();
    assert!(bytes.len() <= room);
    assert_eq!(total_delay(&decode(&bytes)), 100_000);
    let longest = stream.finish(196_605).unwrap().to_vec();
    assert_eq!(longest.len(), room);
    assert_eq!(total_delay(&decode(&longest)), 196_605);
    assert!(matches!(stream.finish(196_606), Err(StreamError::Full)));
    assert_eq!(stream.add_frame(&a, 10), Ok(()));
}

#[test]
fn refuses_pixels_of_the_wrong_size() {
    let a = solid(W, H, [250, 250, 250]);
    let mut stream = new_stream(W as u16, H as u16, 10, NO_LIMIT);
    assert_eq!(stream.add_frame(&a[4..], 0), Err(StreamError::WrongLength));
    stream.add_frame(&a, 0).unwrap();
    assert_eq!(stream.add_frame(&a[4..], 10), Err(StreamError::WrongLength));
}

#[test]
fn finishing_without_a_frame_is_refused() {
    let mut stream = new_stream(W as u16, H as u16, 10, NO_LIMIT);
    assert!(matches!(stream.finish(10), Err(StreamError::NoFrames)));
}

/// NeuQuant learns from one pixel in `speed`, so the image is big enough for
/// the fastest setting to see every colour.
#[test]
fn every_quality_produces_a_valid_gif() {
    let (width, height) = (256, 128);
    let mut a = solid(width, height, [250, 250, 250]);
    paint(&mut a, width, rect(10, 10, 100, 60), [10, 120, 200]);
    paint(&mut a, width, rect(150, 70, 80, 40), [200, 40, 10]);
    for speed in [1, 10, 30] {
        let mut stream = new_stream(width as u16, height as u16, speed, NO_LIMIT);
        stream.add_frame(&a, 0).unwrap();
        let gif = decode(stream.finish(10).unwrap());
        assert!(max_error(&gif.frames[0].picture, &a) <= 16, "speed {speed}");
    }
}

/// A small deterministic generator (xorshift64*), so the tests need no crate.
struct Xorshift(u64);

impl Xorshift {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn pixel(&mut self) -> [u8; RGBA] {
        let bits = self.next().to_le_bytes();
        [bits[0], bits[1], bits[2], bits[3]]
    }

    /// A number below `n`.
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    /// An opaque colour.
    fn colour(&mut self) -> [u8; 3] {
        let [r, g, b, _] = self.pixel();
        [r, g, b]
    }
}

/// Every pixel's index through the caches equals the uncached search's answer.
fn assert_cached_indices_match_quantizer(pixels: &[[u8; RGBA]]) {
    let mut rng = Xorshift(7);
    let sample: Vec<u8> = (0..4096).flat_map(|_| rng.pixel()).collect();
    let mut palette = Palette::learn(10, &sample).unwrap();
    for pixel in pixels {
        let direct = palette.nearest.find([pixel[0], pixel[1], pixel[2]]);
        let error = squared_error(pixel, palette.colors[usize::from(direct)]);
        assert_eq!(
            palette.match_pixel(pixel),
            (direct, error),
            "pixel {pixel:?}"
        );
    }
}

#[test]
fn cached_palette_indices_equal_the_uncached_search_on_random_pixels() {
    let mut rng = Xorshift(1);
    let pixels: Vec<[u8; RGBA]> = (0..50_000).map(|_| rng.pixel()).collect();
    assert_cached_indices_match_quantizer(&pixels);
}

/// Long runs of a colour, drawn from a few hundred colours so the
/// direct-mapped table evicts and refills as well as hits.
#[test]
fn cached_palette_indices_equal_the_uncached_search_on_run_heavy_pixels() {
    let mut rng = Xorshift(2);
    let colors: Vec<[u8; RGBA]> = (0..600).map(|_| rng.pixel()).collect();
    let mut pixels = Vec::new();
    while pixels.len() < 100_000 {
        let color = colors[(rng.next() % colors.len() as u64) as usize];
        let run = 1 + (rng.next() % 200) as usize;
        pixels.extend(std::iter::repeat_n(color, run));
    }
    assert_cached_indices_match_quantizer(&pixels);
}

#[test]
fn cached_palette_indices_equal_the_uncached_search_when_two_colors_share_a_slot() {
    // Find two distinct colours whose keys hash to the same table slot.
    let slot_of = |pixel: &[u8; RGBA]| {
        u32::from_le_bytes(*pixel).wrapping_mul(0x9E37_79B1) >> (32 - CACHE_BITS)
    };
    let a = [10, 20, 30, 255];
    let b = (0..=u8::MAX)
        .map(|r| [r, 99, 7, 255])
        .find(|pixel| pixel != &a && slot_of(pixel) == slot_of(&a))
        .or_else(|| {
            (0..=u8::MAX)
                .flat_map(|g| (0..=u8::MAX).map(move |r| [r, g, 7, 255]))
                .find(|pixel| pixel != &a && slot_of(pixel) == slot_of(&a))
        })
        .expect("a colliding colour");
    let pixels: Vec<[u8; RGBA]> = [a, a, b, b, a, b, a, a, b].to_vec();
    assert_cached_indices_match_quantizer(&pixels);
}

/// The colours the stream keeps as shown are the picture its GIF shows.
fn assert_shown_is_decoded(stream: &mut GifStream, end: u32, name: &str) {
    let shown = stream.shown.clone();
    let gif = decode(stream.finish(end).unwrap());
    let picture = &gif.frames.last().unwrap().picture;
    for (at, (color, &kept)) in picture.iter().zip(&shown).enumerate() {
        assert_eq!(packed(*color), kept, "{name}: pixel {at}");
    }
}

/// A page with a few colours and a noisy block, `width × height`.
fn busy_page(width: usize, height: usize, seed: u64) -> Vec<u8> {
    let mut random = Xorshift(seed);
    let mut page = solid(width, height, [250, 250, 248]);
    paint(&mut page, width, rect(0, 0, width, 3), [33, 37, 41]);
    paint(&mut page, width, rect(4, 6, 10, 6), [13, 110, 253]);
    for y in height / 2..height {
        for x in width / 2..width {
            let [r, g, b, _] = random.pixel();
            page[(y * width + x) * RGBA..][..3].copy_from_slice(&[r, g, b]);
        }
    }
    page
}

/// `image` with every pixel of `area` one level brighter in red, where it
/// can be: colours the palette writes as they were written before.
fn nudged(image: &[u8], width: usize, area: Rect) -> Vec<u8> {
    let mut out = image.to_vec();
    for y in area.top..area.top + area.height {
        for x in area.left..area.left + area.width {
            let red = &mut out[(y * width + x) * RGBA];
            *red = red.saturating_add(1);
        }
    }
    out
}

/// Through global, new and carried palettes, folds, snapshots, frames that
/// hide the colours already shown and frames that do not, the colours the
/// stream keeps as shown are the GIF's picture, and each frame's picture is
/// its input's as the palette writes it.
#[test]
fn the_colours_kept_as_shown_are_the_gifs_picture() {
    let (width, height) = (64, 40);
    let first = busy_page(width, height, 1);
    let (red, green) = ([220, 30, 40], [20, 160, 60]);
    let mut panel = first.clone();
    paint(&mut panel, width, rect(2, 20, 20, 10), red);
    paint(&mut panel, width, rect(24, 8, 6, 6), green);
    let mut swapped = panel.clone();
    paint(&mut swapped, width, rect(2, 20, 20, 10), green);
    paint(&mut swapped, width, rect(24, 8, 6, 6), red);
    let noise = busy_page(width, height, 2);
    let mut nudge = nudged(&noise, width, rect(0, 0, width, height));
    paint(&mut nudge, width, rect(30, 5, 4, 4), [0, 0, 0]);
    let frames: [(&str, &[u8]); 7] = [
        ("first", &first),
        ("a new panel", &panel),
        ("its colours swapped, in the carried palette", &swapped),
        ("new noise", &noise),
        ("the same", &noise),
        ("nudged", &nudge),
        ("back", &first),
    ];
    for speed in [1, 10] {
        let mut stream = new_stream(width as u16, height as u16, speed, NO_LIMIT);
        for (k, (name, pixels)) in frames.iter().enumerate() {
            let at = 10 * k as u32;
            stream.add_frame(pixels, at).unwrap();
            assert_shown_is_decoded(&mut stream, at + 5, name);
        }
        assert!(stream.stats().local_palettes >= 2, "speed {speed}");
        assert!(stream.stats().carried_palettes >= 1, "speed {speed}");
    }
}

/// The colour of `colors` nearest `pixel` (the least squared error, the
/// lowest index among equals), by brute force.
fn nearest_colour(colors: &[[u8; 3]], pixel: &[u8; RGBA]) -> [u8; 3] {
    *colors
        .iter()
        .min_by_key(|&&color| squared_error(pixel, color))
        .expect("a colour")
}

/// The colours of the palette the frame just given to `stream` was written
/// in, from how its counts moved from `before`.
fn palette_written(stream: &GifStream, before: Stats) -> Vec<[u8; 3]> {
    let after = stream.stats();
    let palette = if after.local_palettes > before.local_palettes {
        stream.carried.as_deref()
    } else {
        stream.global.as_ref()
    };
    palette.expect("a palette").colors.clone()
}

/// A page of `width` columns scrolled down by `offset` rows: many colours
/// (more than a palette holds) that repeat every 32 rows, none of them white.
fn scrolled_page(width: usize, height: usize, offset: usize) -> Vec<u8> {
    (0..width * height)
        .flat_map(|i| {
            let (x, y) = (i % width, (i / width + offset) % 32);
            [
                (x * 2 + y) as u8,
                (y * 7) as u8,
                100 + (x % 9 * 10) as u8,
                255,
            ]
        })
        .collect()
}

/// A scroll through a page in colours the first frame lacks: the first frame
/// of it learns a palette, every later one is written in that palette,
/// carried, and each changed pixel of every frame shows its nearest colour in
/// the palette written (and the colours kept as shown are the picture). A
/// panel in a colour the carried palette cannot show within the threshold
/// then makes a new palette, written exactly.
#[test]
fn a_scroll_is_written_in_the_palette_its_first_frame_learned() {
    let (width, height) = (96, 64);
    let mut frames = vec![solid(width, height, [255, 255, 255])];
    frames.extend((0..8).map(|k| scrolled_page(width, height, 3 * k)));
    let mut panel = frames.last().unwrap().clone();
    paint(&mut panel, width, rect(10, 20, 30, 12), [255, 0, 255]);
    frames.push(panel);
    let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    let mut palettes = vec![Vec::new()];
    for (k, frame) in frames.iter().enumerate() {
        let before = stream.stats();
        stream.add_frame(frame, 10 * k as u32).unwrap();
        if k > 0 {
            palettes.push(palette_written(&stream, before));
        }
        assert_shown_is_decoded(&mut stream, 10 * k as u32 + 5, &format!("frame {k}"));
    }
    let stats = stream.stats();
    assert_eq!(stats.local_palettes, 9, "{stats:?}");
    assert_eq!(stats.carried_palettes, 7, "{stats:?}");
    let gif = decode(stream.finish(200).unwrap());
    assert_eq!(gif.frames.len(), frames.len());
    for k in 1..frames.len() {
        let pairs = frames[k]
            .as_chunks::<RGBA>()
            .0
            .iter()
            .zip(frames[k - 1].as_chunks::<RGBA>().0);
        for (at, (pixel, before)) in pairs.enumerate() {
            if pixel != before {
                let want = nearest_colour(&palettes[k], pixel);
                assert_eq!(gif.frames[k].picture[at], want, "frame {k}, pixel {at}");
            }
        }
    }
    let last = gif.frames.last().unwrap();
    assert!(last.local_palette);
    for y in 20..32 {
        for x in 10..40 {
            assert_eq!(last.picture[y * width + x], [255, 0, 255], "({x}, {y})");
        }
    }
    assert_eq!(stream.carried.as_ref().unwrap().colors, vec![[255, 0, 255]]);
}

/// A frame written in the carried palette writes transparent the pixels whose
/// colour in it is the colour already shown, though another palette (here the
/// global one) wrote that colour: colours are compared, not indices, and the
/// rectangle shrinks to the pixels left.
#[test]
fn a_carried_palette_hides_a_colour_another_palette_showed() {
    let (width, height) = (64, 40);
    let (red, white) = ([220, 30, 40], [255, 255, 255]);
    let mut first = solid(width, height, white);
    paint(&mut first, width, rect(0, 0, 32, 20), [128, 128, 128]);
    let stripes = |even: [u8; 3], odd: [u8; 3]| {
        let mut frame = first.clone();
        for x in 0..32 {
            let colour = if x % 2 == 0 { even } else { odd };
            paint(&mut frame, width, rect(x, 0, 1, 20), colour);
        }
        frame
    };
    let striped = stripes(red, white);
    let mut swapped = stripes(white, red);
    paint(&mut swapped, width, rect(32, 20, 32, 20), [254, 255, 255]);
    let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    for (k, frame) in [&first, &striped, &swapped].into_iter().enumerate() {
        stream.add_frame(frame, 10 * k as u32).unwrap();
        assert_shown_is_decoded(&mut stream, 10 * k as u32 + 5, &format!("frame {k}"));
    }
    assert_eq!(stream.stats().local_palettes, 2);
    assert_eq!(stream.stats().carried_palettes, 1);
    let gif = decode(stream.finish(40).unwrap());
    let last = &gif.frames[2];
    assert!(last.local_palette);
    assert_eq!(last.rect, rect(0, 0, 32, 20));
    let mut want = stripes(white, red);
    paint(&mut want, width, rect(0, 20, 64, 20), white);
    assert_eq!(max_error(&last.picture, &want), 0);
}

/// A frame refused for the size limit, though a new palette was made for it,
/// leaves the carried palette as it was; the next frame is matched in it.
#[test]
fn a_refused_frame_leaves_the_carried_palette() {
    let (width, height) = (64, 40);
    let first = solid(width, height, [255, 255, 255]);
    let mut red = first.clone();
    paint(&mut red, width, rect(2, 2, 20, 10), [220, 30, 40]);
    let mut green = red.clone();
    paint(&mut green, width, rect(30, 20, 30, 15), [20, 160, 60]);
    let mut probe = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    probe.add_frame(&first, 0).unwrap();
    probe.add_frame(&red, 10).unwrap();
    let room = probe.finished_len() + RESERVED_CONTINUATIONS * probe.continuation.len() + 20;
    let mut stream = new_stream(width as u16, height as u16, 10, room);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&red, 10).unwrap();
    assert_eq!(stream.stats().local_palettes, 1);
    assert_eq!(stream.add_frame(&green, 20), Err(StreamError::Full));
    assert_eq!(stream.carried.as_ref().unwrap().colors, vec![[220, 30, 40]]);
    assert_eq!(stream.stats().local_palettes, 1);
}

/// A frame whose changed pixels mostly keep the colour the GIF shows writes
/// only the others, in the rectangle around them, and the picture is the same
/// as if it had written them all.
#[test]
fn pixels_already_showing_their_colour_are_transparent() {
    let (width, height) = (64, 40);
    let first = busy_page(width, height, 3);
    let mut later = nudged(&first, width, rect(0, 0, width, height));
    // New pixels in a colour the page has.
    paint(&mut later, width, rect(10, 30, 3, 2), [13, 110, 253]);
    let mut stream = new_stream(width as u16, height as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&later, 10).unwrap();
    assert_eq!(stream.stats().local_palettes, 0);
    let global = stream.global.as_mut().unwrap();
    let colors = global.packed_colors();
    for (at, pixel) in later.as_chunks::<RGBA>().0.iter().enumerate() {
        let written = colors[usize::from(global.index_of(pixel))];
        assert_eq!(stream.shown[at], written, "pixel {at}");
    }
    let gif = decode(stream.finish(20).unwrap());
    let frame = &gif.frames[1];
    // The header rows keep their colour, nudged, so the frame starts below
    // them; it holds the new block.
    assert!(frame.rect.top >= 3, "{:?}", frame.rect);
    assert!(frame.rect.left <= 10 && frame.rect.left + frame.rect.width >= 13);
    assert!(frame.rect.top + frame.rect.height >= 32, "{:?}", frame.rect);
}

/// A changed frame every pixel of which would show the colour already shown
/// writes nothing: its time goes to the frame before, and the next frame is
/// compared with it. It is not counted as identical.
#[test]
fn a_frame_that_changes_no_colour_shown_is_folded() {
    let (width, height) = (64, 40);
    let first = solid(width, height, [128, 128, 128]);
    let later = nudged(&first, width, rect(0, 0, width, height / 2));
    let mut stream = new_stream(width as u16, height as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    let written = stream.written();
    stream.add_frame(&later, 30).unwrap();
    assert_eq!(stream.written(), written, "nothing written");
    assert_eq!(stream.stats().folded, 0);
    assert_eq!(stream.previous(), &later[..]);
    let mut last = later.clone();
    paint(&mut last, width, rect(0, 0, 2, 2), [0, 0, 0]);
    stream.add_frame(&last, 50).unwrap();
    let gif = decode(stream.finish(60).unwrap());
    let delays: Vec<u16> = gif.frames.iter().map(|f| f.delay).collect();
    assert_eq!(delays, vec![50, 10]);
    assert_eq!(gif.frames[1].rect, rect(0, 0, 2, 2));
}

/// A frame refused for the size limit changes neither the picture the next
/// frame is compared with nor the colours kept as shown.
#[test]
fn a_refused_frame_changes_no_colour_kept_as_shown() {
    let (width, height) = (64, 40);
    let first = busy_page(width, height, 4);
    let big = busy_page(width, height, 5);
    let mut probe = new_stream(width as u16, height as u16, 10, NO_LIMIT);
    probe.add_frame(&first, 0).unwrap();
    let room = probe.finished_len() + RESERVED_CONTINUATIONS * probe.continuation.len() + 20;
    let mut stream = new_stream(width as u16, height as u16, 10, room);
    stream.add_frame(&first, 0).unwrap();
    let (shown, previous) = (stream.shown.clone(), stream.previous.clone());
    assert_eq!(stream.add_frame(&big, 10), Err(StreamError::Full));
    assert!(stream.shown == shown && stream.previous == previous);
    assert_shown_is_decoded(&mut stream, 20, "after the refusal");
}

/// The same frames give the same bytes, frame after frame.
#[test]
fn the_same_frames_give_the_same_gif() {
    let (width, height) = (64, 40);
    let frames = [
        busy_page(width, height, 6),
        busy_page(width, height, 7),
        nudged(&busy_page(width, height, 7), width, rect(0, 0, 40, 30)),
    ];
    let run = || {
        let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
        for (k, frame) in frames.iter().enumerate() {
            stream.add_frame(frame, 10 * k as u32).unwrap();
        }
        stream.finish(40).unwrap().to_vec()
    };
    assert!(run() == run());
}

/// The rectangle shrinks to the pixels left to write, and only then.
#[test]
fn a_rectangle_shrinks_to_the_pixels_written() {
    let t = TRANSPARENT_INDEX;
    let mut indices = vec![t, t, t, t, t, 1, 2, t, t, t, 3, t];
    let inner = shrink(&mut indices, rect(5, 7, 4, 3)).unwrap();
    assert_eq!(inner, rect(6, 8, 2, 2));
    assert_eq!(indices, vec![1, 2, t, 3]);
    let mut full = vec![1, t, t, 2];
    assert_eq!(shrink(&mut full, rect(0, 0, 2, 2)), Some(rect(0, 0, 2, 2)));
    assert_eq!(full, vec![1, t, t, 2]);
    assert_eq!(shrink(&mut vec![t; 6], rect(0, 0, 3, 2)), None);
}

mod decision;
mod patching;
