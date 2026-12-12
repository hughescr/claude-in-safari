use super::*;
use gif::{ColorOutput, DecodeOptions};

const W: usize = 16;
const H: usize = 8;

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
/// transparent index, and the composited picture after it (RGB).
struct Decoded {
    rect: Rect,
    delay: u16,
    transparent: Option<u8>,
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
    let palette = decoder.global_palette().expect("a global palette").to_vec();
    let mut canvas = vec![[0u8; 3]; width * height];
    let mut frames = Vec::new();
    while let Some(frame) = decoder.read_next_frame().expect("a frame") {
        let r = rect(
            usize::from(frame.left),
            usize::from(frame.top),
            usize::from(frame.width),
            usize::from(frame.height),
        );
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
            picture: canvas.clone(),
        });
    }
    DecodedGif {
        width,
        height,
        repeat: decoder.repeat(),
        palette_len: palette.len(),
        frames,
    }
}

fn encode(frames: &[(&[u8], u32)], samples: &[&[u8]], speed: i32) -> Vec<u8> {
    let mut stream = GifStream::new(W as u16, H as u16, speed, samples.len());
    for sample in samples {
        stream.add_sample(sample).unwrap();
    }
    for (pixels, delay) in frames {
        stream.add_frame(pixels, *delay).unwrap();
    }
    stream.finish().unwrap()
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
fn sample_stride_shares_no_factor_with_the_row_length() {
    assert_eq!(sample_stride(0, 1280), 1);
    assert_eq!(sample_stride(1, 1280), 1);
    assert_eq!(sample_stride(8, 1280), 9);
    assert_eq!(sample_stride(8, 1279), 8);
    assert_eq!(sample_stride(3, 1238), 3);
    assert_eq!(sample_stride(2, 1238), 3);
}

#[test]
fn writes_a_looping_gif89a_of_the_frame_size_with_a_full_global_palette() {
    let a = solid(W, H, [250, 250, 250]);
    let bytes = encode(&[(&a, 10)], &[], 10);
    assert_eq!(&bytes[..6], b"GIF89a");
    assert_eq!(*bytes.last().unwrap(), 0x3B);
    let gif = decode(&bytes);
    assert_eq!((gif.width, gif.height), (W, H));
    assert_eq!(gif.repeat, Repeat::Infinite);
    assert_eq!(gif.palette_len, 256 * 3);
    assert_eq!(gif.frames.len(), 1);
    assert_eq!(gif.frames[0].rect, rect(0, 0, W, H));
    assert_eq!(gif.frames[0].transparent, None);
    assert_eq!(gif.frames[0].delay, 10);
}

#[test]
fn later_frames_hold_only_the_changed_rectangle_with_unchanged_pixels_transparent() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(4, 2, 3, 2), [20, 20, 20]);
    paint(&mut b, W, rect(10, 5, 1, 1), [20, 20, 20]);
    let bytes = encode(&[(&a, 10), (&b, 20)], &[], 10);
    let gif = decode(&bytes);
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

#[test]
fn an_unchanged_frame_extends_the_delay_of_the_frame_before() {
    let a = solid(W, H, [250, 250, 250]);
    let mut b = a.clone();
    paint(&mut b, W, rect(0, 0, 2, 2), [0, 0, 0]);
    let bytes = encode(&[(&a, 10), (&a, 20), (&a, 5), (&b, 30), (&b, 7)], &[], 10);
    let gif = decode(&bytes);
    let delays: Vec<u16> = gif.frames.iter().map(|f| f.delay).collect();
    assert_eq!(delays, vec![35, 37]);
}

/// Frames to add: RGBA pixels and a delay in hundredths of a second.
type Timeline<'a> = Vec<(&'a [u8], u32)>;

/// The sum of every frame's delay, in hundredths of a second.
fn total_delay(gif: &DecodedGif) -> u32 {
    gif.frames.iter().map(|f| u32::from(f.delay)).sum()
}

/// A still page held for 655.35 s (exactly what one frame holds), 700 s and
/// 1,300 s, as one long delay and as many short ones: the GIF keeps the whole
/// duration, and the picture stays the same.
#[test]
fn a_delay_past_one_frame_continues_in_transparent_frames_keeping_the_total() {
    let a = solid(W, H, [250, 250, 250]);
    let cases: [(&str, u32, Timeline); 6] = [
        ("655.35 s in one call", 65_535, vec![(&a, 65_535)]),
        ("700 s in one call", 70_000, vec![(&a, 70_000)]),
        ("1,300 s in one call", 130_000, vec![(&a, 130_000)]),
        ("655.35 s folded", 65_535, vec![(&a, 65_000), (&a, 535)]),
        ("700 s folded", 70_000, vec![(&a, 35_000), (&a, 35_000)]),
        (
            "1,300 s folded",
            130_000,
            vec![(&a, 10), (&a, 65_000), (&a, 64_990)],
        ),
    ];
    for (name, total, frames) in cases {
        let gif = decode(&encode(&frames, &[], 10));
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
    let gif = decode(&encode(&[(&a, 100), (&a, 130_000), (&b, 25)], &[], 10));
    assert_eq!(total_delay(&gif), 130_125);
    let at_change = gif.frames.len() - 1;
    assert_eq!(gif.frames[at_change].rect, rect(3, 2, 4, 3));
    assert_eq!(gif.frames[at_change].delay, 25);
    assert!(max_error(&gif.frames[at_change - 1].picture, &a) <= 8);
    assert!(max_error(&gif.frames[at_change].picture, &b) <= 8);
}

#[test]
fn a_delay_sum_past_u32_saturates_rather_than_wraps() {
    let a = solid(W, H, [250, 250, 250]);
    let mut stream = GifStream::new(W as u16, H as u16, 10, 0);
    stream.add_frame(&a, u32::MAX).unwrap();
    stream.add_frame(&a, 10).unwrap();
    let gif = decode(&stream.finish().unwrap());
    assert_eq!(gif.frames.len(), u32::MAX.div_ceil(65_535) as usize);
    assert_eq!(
        gif.frames.iter().map(|f| u64::from(f.delay)).sum::<u64>(),
        u64::from(u32::MAX)
    );
}

/// A page that gains a colour the first frame lacks: learning the palette
/// from a sample across the frames keeps that colour; learning it from the
/// first frame only does not.
#[test]
fn a_palette_sampled_across_frames_covers_colours_the_first_frame_lacks() {
    let mut first = solid(W, H, [255, 255, 255]);
    paint(&mut first, W, rect(0, 0, W, 2), [30, 30, 30]);
    let mut later = first.clone();
    paint(&mut later, W, rect(4, 3, 8, 4), [220, 30, 40]);
    let sampled = decode(&encode(&[(&first, 10), (&later, 10)], &[&first, &later], 1));
    let first_only = decode(&encode(&[(&first, 10), (&later, 10)], &[], 1));
    let sampled_error = max_error(&sampled.frames[1].picture, &later);
    let first_only_error = max_error(&first_only.frames[1].picture, &later);
    assert!(sampled_error <= 16, "sampled palette error {sampled_error}");
    assert!(
        first_only_error > 64,
        "first-frame palette error {first_only_error}"
    );
}

#[test]
fn refuses_pixels_of_the_wrong_size_and_samples_after_frames() {
    let a = solid(W, H, [250, 250, 250]);
    let mut stream = GifStream::new(W as u16, H as u16, 10, 1);
    assert_eq!(stream.add_sample(&a[4..]), Err(StreamError::WrongLength));
    assert_eq!(stream.add_frame(&a[4..], 10), Err(StreamError::WrongLength));
    stream.add_frame(&a, 10).unwrap();
    assert_eq!(stream.add_sample(&a), Err(StreamError::SampleAfterFrames));
}

#[test]
fn finishing_without_a_frame_is_refused() {
    let stream = GifStream::new(W as u16, H as u16, 10, 0);
    assert!(matches!(stream.finish(), Err(StreamError::NoFrames)));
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
        let mut stream = GifStream::new(width as u16, height as u16, speed, 0);
        stream.add_frame(&a, 10).unwrap();
        let gif = decode(&stream.finish().unwrap());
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
