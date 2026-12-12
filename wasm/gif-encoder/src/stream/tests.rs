use super::*;
use gif::{ColorOutput, DecodeOptions};

const W: usize = 16;
const H: usize = 8;

/// Large enough that no test GIF reaches it unless the test means it to.
const NO_LIMIT: usize = usize::MAX;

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
    let mut stream = GifStream::new(W as u16, H as u16, speed, NO_LIMIT);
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
    let mut stream = GifStream::new(W as u16, H as u16, 10, NO_LIMIT);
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
        let mut stream = GifStream::new(W as u16, H as u16, 10, NO_LIMIT);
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
    let mut stream = GifStream::new(W as u16, H as u16, 10, NO_LIMIT);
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

#[test]
fn a_delay_past_u32_saturates_rather_than_wraps() {
    let a = solid(W, H, [250, 250, 250]);
    let mut stream = GifStream::new(W as u16, H as u16, 10, NO_LIMIT);
    stream.add_frame(&a, 0).unwrap();
    stream.add_frame(&a, u32::MAX).unwrap();
    // Shown for u32::MAX, then 2 more at the finish: saturated.
    let gif = decode(stream.finish(u32::MAX).unwrap());
    let total: u64 = gif.frames.iter().map(|f| u64::from(f.delay)).sum();
    assert_eq!(total, u64::from(u32::MAX));
    assert_eq!(gif.frames.len(), u32::MAX.div_ceil(65_535) as usize);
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
    let mut stream = GifStream::new(W as u16, H as u16, 1, NO_LIMIT);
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
        let mut stream = GifStream::new(W as u16, H as u16, 1, NO_LIMIT);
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
        let mut stream = GifStream::new(width as u16, height as u16, speed, NO_LIMIT);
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
        let mut stream = GifStream::new(width as u16, height as u16, speed, NO_LIMIT);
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
    let mut stream = GifStream::new(width as u16, height as u16, 10, NO_LIMIT);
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
        let mut stream = GifStream::new(width as u16, height as u16, speed, NO_LIMIT);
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
/// both phases at every stride (a plain even stride would see only one).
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
    for stride in [1, 2, 4, 6, 10, 100] {
        let sample = stratified_sample(pixels.iter(), stride);
        let taken = sample.as_chunks::<RGBA>().0;
        assert_eq!(
            taken.len(),
            pixels.len().div_ceil(stride),
            "stride {stride}"
        );
        if stride > 1 {
            let red = taken.iter().filter(|p| p[0] == 255).count();
            let blue = taken.iter().filter(|p| p[2] == 255).count();
            assert!(
                red > taken.len() / 4 && blue > taken.len() / 4,
                "stride {stride}: {red} red, {blue} blue"
            );
        }
    }
    let again = stratified_sample(pixels.iter(), 10);
    assert_eq!(again, stratified_sample(pixels.iter(), 10), "deterministic");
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
    let mut stream = GifStream::new(width as u16, height as u16, 1, NO_LIMIT);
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
    let mut stream = GifStream::new(W as u16, H as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    stream.add_frame(&panel, 10).unwrap();
    stream.add_frame(&back, 20).unwrap();
    assert_eq!(stream.stats().local_palettes, 1);
    let global = stream.global.as_ref().unwrap();
    for (key, index) in global.cache.iter().flatten() {
        let pixel = key.to_le_bytes();
        assert_eq!(*index as usize, global.quant.index_of(&pixel), "{pixel:?}");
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
    let mut stream = GifStream::new(W as u16, H as u16, 1, NO_LIMIT);
    let mut unfinished = GifStream::new(W as u16, H as u16, 1, NO_LIMIT);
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
    let mut stream = GifStream::new(W as u16, H as u16, 1, NO_LIMIT);
    stream.add_frame(&first, 0).unwrap();
    let mark = stream.written();
    stream.add_frame(&later, 200_000).unwrap();
    // The first frame is written: with three continuation frames.
    let pending = frame_block_len(stream.pending.as_ref().unwrap());
    assert_eq!(stream.finished_len(), stream.written() + pending + 1);
    assert!(stream.written() > mark + 3 * stream.continuation_len);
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
    let mut probe = GifStream::new(W as u16, H as u16, 10, NO_LIMIT);
    probe.add_frame(&a, 0).unwrap();
    let room = probe.finished_len() + RESERVED_CONTINUATIONS * probe.continuation_len;
    let mut stream = GifStream::new(W as u16, H as u16, 10, room);
    stream.add_frame(&a, 0).unwrap();
    stream.add_frame(&a, 10).unwrap();
    assert_eq!(stream.add_frame(&b, 20), Err(StreamError::Full));
    let gif = decode(stream.finish(30).unwrap());
    assert_eq!(gif.frames.len(), 1);
    assert_eq!(gif.frames[0].delay, 30);
    assert!(max_error(&gif.frames[0].picture, &a) <= 8);

    let mut tiny = GifStream::new(W as u16, H as u16, 10, room - 1);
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
    let mut stream = GifStream::new(W as u16, H as u16, 1, room);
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

/// A finish at an end that would write more continuation frames than the size
/// limit has room for is refused, changes nothing, and leaves the stream usable.
#[test]
fn a_finish_past_the_size_limit_is_refused_and_the_stream_stays_usable() {
    let a = solid(W, H, [250, 250, 250]);
    let room = one_frame_len(&a, 196_605);
    let mut stream = GifStream::new(W as u16, H as u16, 1, room);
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
    let mut stream = GifStream::new(W as u16, H as u16, 10, NO_LIMIT);
    assert_eq!(stream.add_frame(&a[4..], 0), Err(StreamError::WrongLength));
    stream.add_frame(&a, 0).unwrap();
    assert_eq!(stream.add_frame(&a[4..], 10), Err(StreamError::WrongLength));
}

#[test]
fn finishing_without_a_frame_is_refused() {
    let mut stream = GifStream::new(W as u16, H as u16, 10, NO_LIMIT);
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
        let mut stream = GifStream::new(width as u16, height as u16, speed, NO_LIMIT);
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
}

/// Every pixel's index through the caches equals NeuQuant's own answer.
fn assert_cached_indices_match_quantizer(pixels: &[[u8; RGBA]]) {
    let mut rng = Xorshift(7);
    let sample: Vec<u8> = (0..4096).flat_map(|_| rng.pixel()).collect();
    let mut palette = Palette::learn(10, &sample);
    for pixel in pixels {
        let direct = palette.quant.index_of(pixel.as_slice()) as u8;
        assert_eq!(palette.index_of(pixel), direct, "pixel {pixel:?}");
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
