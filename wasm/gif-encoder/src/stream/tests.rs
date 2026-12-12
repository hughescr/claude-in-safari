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

fn encode(frames: &[(&[u8], u16)], samples: &[&[u8]], speed: i32) -> Vec<u8> {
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

#[test]
fn delays_saturate_rather_than_wrap() {
    let a = solid(W, H, [250, 250, 250]);
    let bytes = encode(&[(&a, 65_000), (&a, 65_000)], &[], 10);
    assert_eq!(decode(&bytes).frames[0].delay, u16::MAX);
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
