use super::*;
use crate::png_file::SIGNATURE;
use crate::stream::changed_rect;
use png::{BitDepth, ColorType, Encoder, ScaledFloat, SrgbRenderingIntent};
use std::borrow::Cow;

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

/// Random opaque RGBA pixels.
fn opaque_pixels(random: &mut Random, width: usize, height: usize) -> Vec<u8> {
    let mut pixels = random.bytes(width * height * RGBA);
    for alpha in pixels.iter_mut().skip(3).step_by(RGBA) {
        *alpha = 255;
    }
    pixels
}

/// `pixels` (`channels` per pixel) as a PNG, with `info` adjusting the header.
fn encode_png(
    width: usize,
    height: usize,
    channels: usize,
    pixels: &[u8],
    info: impl FnOnce(&mut Encoder<'_, &mut Vec<u8>>),
) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = Encoder::new(&mut bytes, width as u32, height as u32);
    encoder.set_color(if channels == 3 {
        ColorType::Rgb
    } else {
        ColorType::Rgba
    });
    encoder.set_depth(BitDepth::Eight);
    info(&mut encoder);
    let mut writer = encoder.write_header().expect("a header");
    writer.write_image_data(pixels).expect("the pixels");
    writer.finish().expect("the end");
    bytes
}

fn rgba_png(width: usize, height: usize, pixels: &[u8]) -> Vec<u8> {
    encode_png(width, height, RGBA, pixels, |_| {})
}

/// A chunk: its type and data.
type Chunk = ([u8; 4], Vec<u8>);

/// The chunks of the well-formed PNG `png`, in order.
fn chunks_of(png: &[u8]) -> Vec<Chunk> {
    let mut chunks = Vec::new();
    let mut at = SIGNATURE.len();
    while at < png.len() {
        let len = u32::from_be_bytes(png[at..at + 4].try_into().expect("4 bytes")) as usize;
        let kind: [u8; 4] = png[at + 4..at + 8].try_into().expect("4 bytes");
        chunks.push((kind, png[at + 8..at + 8 + len].to_vec()));
        at += 12 + len;
    }
    chunks
}

/// A PNG of `chunks`, each chunk's CRC left zero (checksums are not read).
fn png_of(chunks: &[Chunk]) -> Vec<u8> {
    let mut png = SIGNATURE.to_vec();
    for (kind, data) in chunks {
        png.extend_from_slice(&u32::try_from(data.len()).expect("a length").to_be_bytes());
        png.extend_from_slice(kind);
        png.extend_from_slice(data);
        png.extend_from_slice(&[0; 4]);
    }
    png
}

/// A chunk of type `kind` holding `data`.
fn chunk(kind: &[u8; 4], data: &[u8]) -> Chunk {
    (*kind, data.to_vec())
}

/// `png` with `extra` put just before its first `IDAT`.
fn with_chunks(png: &[u8], extra: &[Chunk]) -> Vec<u8> {
    let mut chunks = chunks_of(png);
    let at = chunks
        .iter()
        .position(|(kind, _)| kind == b"IDAT")
        .expect("an IDAT");
    chunks.splice(at..at, extra.iter().cloned());
    png_of(&chunks)
}

/// The start of an `eXIf` chunk's data as Safari's captures carry it: a
/// big-endian TIFF header and an empty first directory.
const EXIF: [u8; 14] = [b'M', b'M', 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0];

/// The `k × k` box average of `pixels` (RGBA, `width × height`), computed
/// directly from the definition.
fn box_reference(pixels: &[u8], width: usize, height: usize, k: usize) -> Vec<u8> {
    let (out_w, out_h) = (width / k, height / k);
    let mut out = vec![0; out_w * out_h * RGBA];
    for y in 0..out_h {
        for x in 0..out_w {
            for c in 0..RGBA {
                let mut sum = 0u32;
                for dy in 0..k {
                    for dx in 0..k {
                        sum += u32::from(pixels[((y * k + dy) * width + x * k + dx) * RGBA + c]);
                    }
                }
                let area = (k * k) as u32;
                out[(y * out_w + x) * RGBA + c] = ((sum + area / 2) / area) as u8;
            }
        }
    }
    out
}

fn target(width: usize, height: usize) -> Target<'static> {
    Target {
        width,
        height,
        previous: &[],
    }
}

fn run(
    png: &[u8],
    scale: usize,
    target: &Target<'_>,
) -> Result<(Vec<u8>, Option<Rect>), CaptureError> {
    let mut out = vec![0; target.width * target.height * RGBA];
    decode(png, scale, target, &mut out, &mut RowStore::new()).map(|rect| (out, rect))
}

#[test]
fn a_capture_at_the_gifs_size_is_its_own_pixels() {
    let mut random = Random(1);
    let pixels = opaque_pixels(&mut random, 23, 7);
    let (out, rect) = run(&rgba_png(23, 7, &pixels), 1, &target(23, 7)).expect("decoded");
    assert_eq!(out, pixels);
    assert_eq!(rect, None);
}

#[test]
fn each_pixel_is_the_mean_of_its_block_rounded_half_up() {
    let mut random = Random(2);
    for k in 2..=3 {
        for (width, height) in [(4, 4), (11, 5), (33, 9)] {
            let pixels = opaque_pixels(&mut random, width * k, height * k);
            let (out, _) = run(
                &rgba_png(width * k, height * k, &pixels),
                k,
                &target(width, height),
            )
            .expect("decoded");
            assert_eq!(
                out,
                box_reference(&pixels, width * k, height * k, k),
                "k {k}, {width} × {height}"
            );
        }
    }
}

#[test]
fn an_rgb_capture_comes_out_opaque() {
    let mut random = Random(3);
    let rgb = random.bytes(10 * 6 * 3);
    let png = encode_png(10, 6, 3, &rgb, |_| {});
    let (out, _) = run(&png, 2, &target(5, 3)).expect("decoded");
    let rgba: Vec<u8> = rgb
        .as_chunks::<3>()
        .0
        .iter()
        .flat_map(|p| [p[0], p[1], p[2], 255])
        .collect();
    assert_eq!(out, box_reference(&rgba, 10, 6, 2));
}

#[test]
fn the_changed_rectangle_is_the_one_the_frame_diff_finds() {
    let mut random = Random(4);
    let before = opaque_pixels(&mut random, 40, 20);
    let mut after = before.clone();
    for (x, y) in [(3, 2), (30, 17), (12, 9)] {
        after[(y * 40 + x) * RGBA] ^= 0x55;
    }
    let previous = box_reference(&before, 40, 20, 2);
    let target = Target {
        width: 20,
        height: 10,
        previous: &previous,
    };
    let (out, rect) = run(&rgba_png(40, 20, &after), 2, &target).expect("decoded");
    assert_eq!(rect, changed_rect(&out, &previous, 20, 10));
    assert_eq!(
        rect,
        Some(Rect {
            left: 1,
            top: 1,
            width: 15,
            height: 8
        })
    );
    let (_, same) = run(&rgba_png(40, 20, &before), 2, &target).expect("decoded");
    assert_eq!(same, None);
}

#[test]
fn a_capture_not_exactly_scale_times_the_gif_is_refused() {
    let pixels = [9u8, 9, 9, 255].repeat(8 * 6);
    let png = rgba_png(8, 6, &pixels);
    assert_eq!(run(&png, 2, &target(4, 2)), Err(CaptureError::Size));
    assert_eq!(run(&png, 2, &target(3, 3)), Err(CaptureError::Size));
    assert_eq!(run(&png, 1, &target(4, 3)), Err(CaptureError::Size));
    assert_eq!(run(&png, 0, &target(8, 6)), Err(CaptureError::Size));
    assert_eq!(run(&png, 4, &target(2, 1)), Err(CaptureError::Size));
    assert!(run(&png, 2, &target(4, 3)).is_ok());
}

#[test]
fn a_pixel_that_is_not_opaque_is_put_over_black_first() {
    let mut random = Random(6);
    let pixels = random.bytes(12 * 8 * RGBA);
    let (out, _) = run(&rgba_png(12, 8, &pixels), 2, &target(6, 4)).expect("decoded");
    let flat: Vec<u8> = pixels
        .as_chunks::<RGBA>()
        .0
        .iter()
        .flat_map(|&p| rows::over_black(p))
        .collect();
    assert_eq!(out, box_reference(&flat, 12, 8, 2));
    assert_eq!(rows::over_black([200, 100, 1, 128]), [100, 50, 1, 255]);
    assert_eq!(rows::over_black([255, 255, 255, 255]), [255, 255, 255, 255]);
    assert_eq!(rows::over_black([255, 255, 255, 0]), [0, 0, 0, 255]);
}

#[test]
fn formats_it_does_not_take_are_refused() {
    let rgb = [7u8; 4 * 2 * 3];
    let refused = |png: Vec<u8>| assert_eq!(run(&png, 1, &target(4, 2)), Err(CaptureError::Format));
    refused(encode_png(4, 2, 3, &rgb, |e| {
        e.set_trns(vec![0, 7, 0, 7, 0, 7])
    }));
    refused(encode_png(4, 2, 3, &rgb, |e| {
        e.set_source_gamma(ScaledFloat::new(0.5))
    }));
    let mut gray = Vec::new();
    let mut encoder = Encoder::new(&mut gray, 4, 2);
    encoder.set_color(ColorType::Grayscale);
    let mut writer = encoder.write_header().expect("a header");
    writer.write_image_data(&[1; 8]).expect("the pixels");
    writer.finish().expect("the end");
    refused(gray);
    let mut deep = Vec::new();
    let mut encoder = Encoder::new(&mut deep, 4, 2);
    encoder.set_color(ColorType::Rgb);
    encoder.set_depth(BitDepth::Sixteen);
    let mut writer = encoder.write_header().expect("a header");
    writer.write_image_data(&[1; 48]).expect("the pixels");
    writer.finish().expect("the end");
    refused(deep);
    let mut info = png::Info::with_size(4, 2);
    info.color_type = ColorType::Rgb;
    info.icc_profile = Some(Cow::Owned(vec![0; 128]));
    let mut profiled = Vec::new();
    let mut writer = Encoder::with_info(&mut profiled, info)
        .expect("an encoder")
        .write_header()
        .expect("a header");
    writer.write_image_data(&rgb).expect("the pixels");
    writer.finish().expect("the end");
    refused(profiled);
    // The interlace byte of IHDR (8 signature + 8 chunk head + 12); checksums are not read.
    let mut interlaced = encode_png(4, 2, 3, &rgb, |_| {});
    interlaced[28] = 1;
    refused(interlaced);
}

#[test]
fn srgb_with_gamma_is_taken() {
    let rgb = [7u8; 4 * 2 * 3];
    let png = encode_png(4, 2, 3, &rgb, |e| {
        e.set_source_srgb(SrgbRenderingIntent::Perceptual)
    });
    assert!(run(&png, 1, &target(4, 2)).is_ok());
}

#[test]
fn checksums_are_not_verified() {
    let pixels = [9u8, 9, 9, 255].repeat(4 * 2);
    let mut png = rgba_png(4, 2, &pixels);
    // The IHDR chunk's CRC.
    png[29] ^= 0xFF;
    let end = png.len();
    // The last IDAT's Adler-32 sits before its CRC and the 12-byte IEND.
    png[end - 12 - 4 - 1] ^= 0xFF;
    assert_eq!(run(&png, 1, &target(4, 2)).map(|(out, _)| out), Ok(pixels));
}

#[test]
fn a_capture_laid_out_as_safaris_is_taken() {
    let mut random = Random(7);
    let pixels = opaque_pixels(&mut random, 24, 12);
    let png = with_chunks(
        &rgba_png(24, 12, &pixels),
        &[chunk(b"sRGB", &[0]), chunk(b"eXIf", &EXIF)],
    );
    let kinds: Vec<[u8; 4]> = chunks_of(&png).into_iter().map(|(kind, _)| kind).collect();
    assert_eq!(kinds, [*b"IHDR", *b"sRGB", *b"eXIf", *b"IDAT", *b"IEND"]);
    let (out, _) = run(&png, 2, &target(12, 6)).expect("decoded");
    assert_eq!(out, box_reference(&pixels, 24, 12, 2));
}

#[test]
fn ancillary_chunks_it_does_not_use_are_taken() {
    let pixels = [9u8, 9, 9, 255].repeat(4 * 2);
    // Compressed text chunks whose "compressed" text is not a zlib stream, and
    // a private chunk.
    let png = with_chunks(
        &rgba_png(4, 2, &pixels),
        &[
            chunk(b"zTXt", b"k\0\0not zlib"),
            chunk(b"iTXt", b"k\0\x01\0\0not zlib"),
            chunk(b"tEXt", b"k\0v"),
            chunk(b"pHYs", &[0, 0, 11, 19, 0, 0, 11, 19, 1]),
            chunk(b"prVt", &[1, 2, 3]),
        ],
    );
    assert_eq!(run(&png, 1, &target(4, 2)).map(|(out, _)| out), Ok(pixels));
}

#[test]
fn a_chunk_it_does_not_take_is_refused_by_its_presence_before_any_decoding() {
    let png = rgba_png(4, 2, &[9u8, 9, 9, 255].repeat(4 * 2));
    let refused = |extra: Chunk| {
        let kind = String::from_utf8_lossy(&extra.0).into_owned();
        assert_eq!(
            run(&with_chunks(&png, &[extra]), 1, &target(4, 2)),
            Err(CaptureError::Format),
            "{kind}"
        );
    };
    // A profile that is not even a keyword and a zlib stream, and one far over
    // what the decoder would inflate: both refused unread.
    refused(chunk(b"iCCP", &[1, 2, 3, 4]));
    let mut huge = b"p\0\0".to_vec();
    huge.extend(std::iter::repeat_n(0x55, 1 << 20));
    refused(chunk(b"iCCP", &huge));
    refused(chunk(b"cICP", &[1, 13, 0, 1]));
    refused(chunk(b"tRNS", &[0, 7, 0, 7, 0, 7]));
    refused(chunk(b"acTL", &[0, 0, 0, 1, 0, 0, 0, 0]));
    refused(chunk(b"fcTL", &[0; 26]));
    refused(chunk(b"gAMA", &[0, 0, 177, 143]));
    refused(chunk(b"cHRM", &[0; 32]));
    refused(chunk(b"ABCD", &[]));
    // An unknown critical chunk after the image data too.
    let mut chunks = chunks_of(&png);
    chunks.insert(chunks.len() - 1, chunk(b"ABCD", &[]));
    assert_eq!(
        run(&png_of(&chunks), 1, &target(4, 2)),
        Err(CaptureError::Format)
    );
    // Gamma with sRGB, in either order, is taken.
    for extra in [
        [chunk(b"sRGB", &[0]), chunk(b"gAMA", &[0, 0, 177, 143])],
        [chunk(b"gAMA", &[0, 0, 177, 143]), chunk(b"sRGB", &[0])],
    ] {
        assert!(run(&with_chunks(&png, &extra), 1, &target(4, 2)).is_ok());
    }
}

#[test]
fn a_chunk_list_that_is_not_whole_is_refused() {
    let png = rgba_png(4, 2, &[9u8, 9, 9, 255].repeat(4 * 2));
    let chunks = chunks_of(&png);
    let refused = |png: Vec<u8>, what: &str| {
        assert_eq!(
            run(&png, 1, &target(4, 2)),
            Err(CaptureError::Data),
            "{what}"
        );
    };
    let without_iend = &chunks[..chunks.len() - 1];
    refused(png_of(without_iend), "no IEND");
    let mut trailing = png.clone();
    trailing.push(0);
    refused(trailing, "a byte after IEND");
    let mut long_end = chunks.clone();
    long_end.push(chunk(b"IEND", &[1]));
    long_end.remove(long_end.len() - 2);
    refused(png_of(&long_end), "an IEND with data");
    let mut two_ends = chunks.clone();
    two_ends.push(chunk(b"IEND", &[]));
    refused(png_of(&two_ends), "a chunk after IEND");
    let mut split = chunks.clone();
    split.insert(2, chunk(b"tEXt", b"k\0v"));
    split.insert(3, chunk(b"IDAT", &[]));
    refused(png_of(&split), "IDATs apart");
    let mut no_data = chunks.clone();
    no_data.retain(|(kind, _)| kind != b"IDAT");
    refused(png_of(&no_data), "no IDAT");
    let mut late_header = chunks.clone();
    late_header.swap(0, 1);
    refused(png_of(&late_header), "IHDR not first");
    let mut two_headers = chunks.clone();
    two_headers.insert(1, chunks[0].clone());
    refused(png_of(&two_headers), "two IHDRs");
    let mut bad_type = png.clone();
    // The IDAT's type (8 signature + 25 IHDR + 4 length).
    bad_type[37] = b'1';
    refused(bad_type, "a type that is not letters");
    let mut overlong = png.clone();
    // The IDAT's length, past the end of the bytes and past what PNG allows.
    overlong[33] = 0x80;
    refused(overlong, "a length past the end");
}

#[test]
fn damaged_or_short_pngs_are_refused_never_a_panic() {
    let mut random = Random(5);
    let pixels = opaque_pixels(&mut random, 24, 12);
    let png = rgba_png(24, 12, &pixels);
    let t = target(12, 6);
    // Every cut is refused: the chunk list must end in IEND, with nothing after.
    for len in 0..png.len() {
        assert_eq!(
            run(&png[..len], 2, &t).map(|_| ()),
            Err(CaptureError::Data),
            "cut at {len} of {}",
            png.len()
        );
    }
    for at in 8..png.len() {
        for flip in [0x01, 0x80, 0xFF] {
            let mut damaged = png.clone();
            damaged[at] ^= flip;
            // Either refused, or (damage to a byte checksums would have caught) some pixels.
            let _ = run(&damaged, 2, &t);
        }
    }
    for _ in 0..200 {
        let len = usize::from(random.byte()) * 4;
        let mut noise = random.bytes(len);
        noise.splice(0..0, png[..33].iter().copied());
        assert!(run(&noise, 2, &t).is_err());
    }
}
