//! The capture pass's PNG reading checked against a reference that decodes
//! with the `png` crate. For every PNG these tests build (images of every
//! filter type, width and scale, chunk lists, deflate streams built by hand,
//! and every single-byte damage of one capture), the two give the same pixels
//! or the same refusal, but for these differences, each tested on its own:
//!
//! - rows over 64 MiB, which the crate's memory limit refuses as damaged: the
//!   pass refuses them as not the GIF's size (8-bit RGB or RGBA,
//!   [`rows_over_64_mib_are_not_the_gifs_size_where_the_crate_finds_them_too_large`])
//!   or as a format it does not take (any other,
//!   [`a_format_it_does_not_take_with_rows_over_64_mib_is_refused_as_a_format`]);
//! - an ancillary chunk over 64 MiB, which the crate's memory limit refuses:
//!   the pass never reads it and takes the PNG
//!   ([`an_ancillary_chunk_over_64_mib_is_taken_where_the_crate_refuses_it`]);
//! - a `PLTE` of 3 to 768 bytes that is not a whole number of 3-byte entries,
//!   one after the image data, or a second one there: the crate takes the
//!   PNG, the pass refuses it as damaged
//!   ([`a_palette_must_be_one_whole_palette_before_the_image_data`]).

use super::*;
use crate::png_file::{LOOKBACK, SIGNATURE, WINDOW_BYTES};
use crate::unfilter::paeth;
use png::{BitDepth, ColorType, Decoder, Transformations};
use std::io::Cursor;

/// A deterministic generator (xorshift), so random inputs repeat.
pub(super) struct Random(pub(super) u64);

impl Random {
    pub(super) fn byte(&mut self) -> u8 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 24) as u8
    }

    pub(super) fn bytes(&mut self, len: usize) -> Vec<u8> {
        (0..len).map(|_| self.byte()).collect()
    }
}

/// The reference's chunk walk: by type and length alone, no chunk's data
/// read (the `IHDR` and `PLTE` rules of [`png_file::read`] are the crate's,
/// so the reference leaves them to it).
fn reference_walk(png: &[u8]) -> Result<(), CaptureError> {
    let mut rest = png.strip_prefix(&SIGNATURE).ok_or(CaptureError::Data)?;
    let (mut chunks, mut data, mut srgb, mut gamma) = (0, 0, false, false);
    loop {
        let (head, body) = rest.split_first_chunk::<8>().ok_or(CaptureError::Data)?;
        let len = u32::from_be_bytes(head[..4].try_into().expect("4 bytes")) as usize;
        let kind: [u8; 4] = head[4..].try_into().expect("4 bytes");
        let after = (len <= 0x7FFF_FFFF)
            .then(|| body.get(len + 4..))
            .flatten()
            .ok_or(CaptureError::Data)?;
        if !kind.iter().all(u8::is_ascii_alphabetic) || (chunks == 0) != (&kind == b"IHDR") {
            return Err(CaptureError::Data);
        }
        chunks += 1;
        // 0: no IDAT yet, 1: in the IDATs, 2: past them.
        data = match (data, &kind == b"IDAT") {
            (2, true) => return Err(CaptureError::Data),
            (_, true) => 1,
            (1, false) => 2,
            (state, false) => state,
        };
        match &kind {
            b"iCCP" | b"cICP" | b"tRNS" | b"acTL" | b"fcTL" | b"fdAT" => {
                return Err(CaptureError::Format)
            }
            b"sRGB" => srgb = true,
            b"gAMA" | b"cHRM" => gamma = true,
            b"IHDR" | b"PLTE" | b"IDAT" | b"IEND" => {}
            _ if kind[0].is_ascii_uppercase() => return Err(CaptureError::Format),
            _ => {}
        }
        if &kind == b"IEND" {
            if len != 0 || !after.is_empty() || data == 0 {
                return Err(CaptureError::Data);
            }
            return if gamma && !srgb {
                Err(CaptureError::Format)
            } else {
                Ok(())
            };
        }
        rest = after;
    }
}

/// The reference: its chunk walk, the `png` crate's rows, each pixel over
/// black, the box average.
fn crate_decode(
    png: &[u8],
    scale: usize,
    width: usize,
    height: usize,
) -> Result<Vec<u8>, CaptureError> {
    reference_walk(png)?;
    let mut decoder = Decoder::new(Cursor::new(png));
    decoder.ignore_checksums(true);
    decoder.set_ignore_text_chunk(true);
    decoder.set_transformations(Transformations::IDENTITY);
    let mut reader = decoder.read_info().map_err(|_| CaptureError::Data)?;
    let info = reader.info();
    let channels = match (info.color_type, info.bit_depth) {
        (ColorType::Rgb, BitDepth::Eight) => 3,
        (ColorType::Rgba, BitDepth::Eight) => RGBA,
        _ => return Err(CaptureError::Format),
    };
    if info.interlaced {
        return Err(CaptureError::Format);
    }
    if (info.width as usize, info.height as usize) != (width * scale, height * scale) {
        return Err(CaptureError::Size);
    }
    let mut out = vec![0; width * height * RGBA];
    let in_row = width * scale * RGBA;
    let mut block = vec![0u8; in_row * scale];
    for out_row in out.chunks_exact_mut(width * RGBA) {
        for line in block.chunks_exact_mut(in_row) {
            let row = reader
                .next_row()
                .map_err(|_| CaptureError::Data)?
                .ok_or(CaptureError::Data)?;
            if channels == RGBA {
                line.copy_from_slice(row.data());
            } else {
                rows::scalar::expand_rgb(row.data(), line);
            }
            rows::row_over_black(line);
        }
        let lines: Vec<&[u8]> = block.chunks_exact(in_row).collect();
        rows::scalar::box_row(&lines, out_row);
    }
    Ok(out)
}

/// The capture pass's pixels for `png`.
fn pass_decode(
    png: &[u8],
    scale: usize,
    width: usize,
    height: usize,
) -> Result<Vec<u8>, CaptureError> {
    let mut out = vec![0; width * height * RGBA];
    let target = Target {
        width,
        height,
        previous: &[],
    };
    decode(png, scale, &target, &mut out, &mut RowStore::new()).map(|_| out)
}

/// Both decoders give the same answer for `png`; returns it.
fn same(
    png: &[u8],
    scale: usize,
    width: usize,
    height: usize,
    what: &str,
) -> Result<Vec<u8>, CaptureError> {
    let pass = pass_decode(png, scale, width, height);
    assert_eq!(pass, crate_decode(png, scale, width, height), "{what}");
    pass
}

/// The data of a chunk of type `kind` as a PNG holds it (no CRC: none is read).
fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = u32::try_from(data.len())
        .expect("a length")
        .to_be_bytes()
        .to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    out.extend_from_slice(&[0; 4]);
    out
}

/// An `IHDR`'s data.
fn header(width: usize, height: usize, bit_depth: u8, colour_type: u8) -> Vec<u8> {
    let mut data = u32::try_from(width)
        .expect("a width")
        .to_be_bytes()
        .to_vec();
    data.extend_from_slice(&u32::try_from(height).expect("a height").to_be_bytes());
    data.extend_from_slice(&[bit_depth, colour_type, 0, 0, 0]);
    data
}

/// A PNG: `IHDR`, `extra` chunks, `zlib` cut into `IDAT`s of `idat` bytes, `IEND`.
fn png_with(ihdr: &[u8], extra: &[Vec<u8>], zlib: &[u8], idat: usize) -> Vec<u8> {
    let mut png = SIGNATURE.to_vec();
    png.extend(chunk(b"IHDR", ihdr));
    for extra in extra {
        png.extend_from_slice(extra);
    }
    for part in zlib.chunks(idat.max(1)) {
        png.extend(chunk(b"IDAT", part));
    }
    png.extend(chunk(b"IEND", &[]));
    png
}

/// 8-bit RGB or RGBA (`channels`) PNG of `width × height` pixels whose
/// image data, as stored (filter type bytes and residuals), are `raw`.
pub(super) fn raw_png(width: usize, height: usize, channels: usize, raw: &[u8]) -> Vec<u8> {
    let colour_type = if channels == RGBA { 6 } else { 2 };
    png_with(
        &header(width, height, 8, colour_type),
        &[],
        &fdeflate::compress_to_vec(raw),
        16_384,
    )
}

/// One row filtered with filter type `filter`, `bpp` bytes a pixel, the row
/// above being `prior`.
fn filter_row(filter: u8, row: &[u8], prior: &[u8], bpp: usize) -> Vec<u8> {
    (0..row.len())
        .map(|i| {
            let a = if i >= bpp { row[i - bpp] } else { 0 };
            let b = prior[i];
            let c = if i >= bpp { prior[i - bpp] } else { 0 };
            let predicted = match filter {
                0 => 0,
                1 => a,
                2 => b,
                3 => ((u16::from(a) + u16::from(b)) / 2) as u8,
                _ => paeth(a, b, c),
            };
            row[i].wrapping_sub(predicted)
        })
        .collect()
}

/// `pixels` (`width` wide, `channels` a pixel) stored with filter type
/// `filters(y)` for row `y`.
pub(super) fn stored(
    pixels: &[u8],
    width: usize,
    channels: usize,
    mut filters: impl FnMut(usize) -> u8,
) -> Vec<u8> {
    let stride = width * channels;
    let mut prior = vec![0; stride];
    let mut raw = Vec::new();
    for (y, row) in pixels.chunks_exact(stride).enumerate() {
        let filter = filters(y);
        raw.push(filter);
        raw.extend(filter_row(filter, row, &prior, channels));
        prior = row.to_vec();
    }
    raw
}

/// Pixels of several kinds: random; runs of one colour with random pixels
/// between (rows alike in places, so the row above is flat); and random,
/// one in eight pixels not fully opaque.
fn kinds_of_pixels(
    random: &mut Random,
    width: usize,
    height: usize,
    channels: usize,
) -> Vec<Vec<u8>> {
    let len = width * height * channels;
    let mut runs = random.bytes(len);
    let colours = [[250, 250, 248, 255], [33, 37, 41, 255], [13, 110, 253, 255]];
    for (i, byte) in runs.iter_mut().enumerate() {
        let (pixel, row) = (i / channels % width, i / channels / width);
        if (pixel / 3 + row / 2) % 4 != 0 {
            *byte = colours[(pixel / 7 + row / 3) % 3][i % channels];
        }
    }
    let mut random_pixels = random.bytes(len);
    if channels == RGBA {
        for (i, alpha) in random_pixels.iter_mut().skip(3).step_by(RGBA).enumerate() {
            if i % 8 != 0 {
                *alpha = 255;
            }
        }
    }
    vec![random_pixels, runs]
}

/// The filter type of each row, by its index.
type FilterTypes = fn(usize) -> u8;

#[test]
fn every_filter_at_every_width_and_scale_gives_the_png_crates_pixels() {
    let mut random = Random(21);
    let sequences: [(&str, FilterTypes); 8] = [
        ("none", |_| 0),
        ("sub", |_| 1),
        ("up", |_| 2),
        ("average", |_| 3),
        ("paeth", |_| 4),
        ("each in turn", |y| (y % 5) as u8),
        ("paeth after average", |y| if y % 2 == 0 { 3 } else { 4 }),
        ("scrambled", |y| ((y * 7 + 3) % 5) as u8),
    ];
    for channels in [3, RGBA] {
        for scale in 1..=MAX_SCALE {
            for width in [1, 2, 3, 4, 5, 7, 8, 15, 16, 17, 33, 64, 65] {
                for bands in [1, 3] {
                    let (w, h) = (width * scale, bands * scale);
                    for pixels in kinds_of_pixels(&mut random, w, h, channels) {
                        for (name, filters) in sequences {
                            let png =
                                raw_png(w, h, channels, &stored(&pixels, w, channels, filters));
                            let what = format!(
                                "{name}, {channels} channels, k {scale}, {width} × {bands}"
                            );
                            assert!(same(&png, scale, width, bands, &what).is_ok(), "{what}");
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn random_stored_rows_with_random_filter_types_give_the_png_crates_pixels() {
    let mut random = Random(22);
    for channels in [3, RGBA] {
        for scale in 1..=MAX_SCALE {
            for width in [1, 3, 6, 17, 40] {
                let (w, h) = (width * scale, 4 * scale);
                let mut raw = random.bytes((w * channels + 1) * h);
                for y in 0..h {
                    raw[y * (w * channels + 1)] %= 5;
                }
                let what = format!("{channels} channels, k {scale}, width {width}");
                assert!(same(&raw_png(w, h, channels, &raw), scale, width, 4, &what).is_ok());
            }
        }
    }
}

#[test]
fn a_page_encoded_with_adaptive_filters_gives_the_png_crates_pixels() {
    let (w, h) = (320, 200);
    let mut pixels = vec![0u8; w * h * RGBA];
    for (i, pixel) in pixels.as_chunks_mut::<RGBA>().0.iter_mut().enumerate() {
        let (x, y) = (i % w, i / w);
        *pixel = match (x, y) {
            (_, 0..20) => [33, 37, 41, 255],
            (20..120, 40..80) => [13, 110, 253, 255],
            (200.., 120..) => [(x * 3) as u8, (y * 5) as u8, ((x + y) * 2) as u8, 255],
            _ if (y / 6) % 3 == 0 && (x / 3) % 4 != 0 && x < 280 => [40, 40, 40, 255],
            _ => [250, 250, 248, 255],
        };
    }
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, w as u32, h as u32);
    encoder.set_color(ColorType::Rgba);
    let mut writer = encoder.write_header().expect("a header");
    writer.write_image_data(&pixels).expect("the pixels");
    writer.finish().expect("the end");
    for scale in 1..=2 {
        assert!(same(&png, scale, w / scale, h / scale, "page").is_ok());
    }
}

/// A 4 × 2 RGBA image as stored (filter type Up), and its zlib stream.
fn small() -> (Vec<u8>, Vec<u8>) {
    let mut raw = Vec::new();
    for y in 0..2u8 {
        raw.push(2);
        raw.extend((0..16).map(|i| if i % 4 == 3 { 255 - 255 * y } else { i * 9 + y }));
    }
    let zlib = fdeflate::compress_to_vec(&raw);
    (raw, zlib)
}

#[test]
fn image_data_in_chunks_of_any_size_decode_alike() {
    let (_, zlib) = small();
    let whole = same(
        &png_with(&header(4, 2, 8, 6), &[], &zlib, zlib.len()),
        1,
        4,
        2,
        "one IDAT",
    );
    assert!(whole.is_ok());
    for idat in [1, 2, 3, 7] {
        let png = png_with(&header(4, 2, 8, 6), &[], &zlib, idat);
        assert_eq!(
            same(&png, 1, 4, 2, "small IDATs"),
            whole,
            "IDATs of {idat} bytes"
        );
    }
    // Empty IDATs between and around.
    let mut png = SIGNATURE.to_vec();
    png.extend(chunk(b"IHDR", &header(4, 2, 8, 6)));
    png.extend(chunk(b"IDAT", &[]));
    for part in zlib.chunks(5) {
        png.extend(chunk(b"IDAT", part));
        png.extend(chunk(b"IDAT", &[]));
    }
    png.extend(chunk(b"IEND", &[]));
    assert_eq!(same(&png, 1, 4, 2, "empty IDATs"), whole);
}

#[test]
fn what_follows_the_last_row_is_not_read() {
    let (raw, zlib) = small();
    let expected = same(
        &png_with(&header(4, 2, 8, 6), &[], &zlib, 16_384),
        1,
        4,
        2,
        "plain",
    );
    // Surplus rows, and bytes past the zlib stream.
    let mut surplus = raw.clone();
    surplus.extend_from_slice(&raw);
    let surplus = fdeflate::compress_to_vec(&surplus);
    let mut trailing = zlib.clone();
    trailing.extend_from_slice(b"not zlib at all");
    // No Adler-32, and a wrong one.
    let unchecked = &zlib[..zlib.len() - 4];
    let mut wrong = zlib.clone();
    *wrong.last_mut().expect("a byte") ^= 0xFF;
    for (what, data) in [
        ("surplus rows", surplus.as_slice()),
        ("trailing bytes", &trailing),
        ("no Adler-32", unchecked),
        ("a wrong Adler-32", &wrong),
    ] {
        let png = png_with(&header(4, 2, 8, 6), &[], data, 16_384);
        assert_eq!(same(&png, 1, 4, 2, what), expected, "{what}");
    }
}

#[test]
fn a_stream_that_ends_short_or_is_damaged_is_refused() {
    let (raw, zlib) = small();
    let refused = |data: &[u8], what: &str| {
        let png = png_with(&header(4, 2, 8, 6), &[], data, 16_384);
        assert_eq!(same(&png, 1, 4, 2, what), Err(CaptureError::Data), "{what}");
    };
    refused(
        &fdeflate::compress_to_vec(&raw[..raw.len() - 1]),
        "a byte short",
    );
    refused(&fdeflate::compress_to_vec(&raw[..17]), "a row short");
    refused(&fdeflate::compress_to_vec(&[]), "no rows");
    for cut in [0, 1, 2, 5, zlib.len() / 2] {
        refused(&zlib[..cut], "cut short");
    }
    // A bad zlib header; a block of the reserved type 3.
    refused(&[0x78, 0x02, 0, 0], "a bad zlib header");
    refused(&[0x78, 0x01, 0b111], "a reserved block type");
    for filter in [5, 6, 128, 255] {
        for row in 0..2 {
            let mut bad = raw.clone();
            bad[row * 17] = filter;
            refused(&fdeflate::compress_to_vec(&bad), "an unknown filter type");
        }
    }
}

#[test]
fn a_header_the_format_does_not_allow_is_refused_as_damaged() {
    let (_, zlib) = small();
    let refused = |ihdr: Vec<u8>, what: &str| {
        let png = png_with(&ihdr, &[], &zlib, 16_384);
        assert_eq!(same(&png, 1, 4, 2, what), Err(CaptureError::Data), "{what}");
    };
    refused(header(0, 2, 8, 6), "no width");
    refused(header(4, 0, 8, 6), "no height");
    refused(header(4, 2, 7, 6), "a bit depth of 7");
    refused(header(4, 2, 4, 6), "4-bit RGBA");
    refused(header(4, 2, 16, 3), "16-bit palette");
    refused(header(4, 2, 8, 5), "colour type 5");
    let mut long = header(4, 2, 8, 6);
    long.push(0);
    refused(long, "an IHDR of 14 bytes");
    refused(header(4, 2, 8, 6)[..12].to_vec(), "an IHDR of 12 bytes");
    for (at, what) in [
        (10, "compression"),
        (11, "filter method"),
        (12, "interlace"),
    ] {
        let mut bad = header(4, 2, 8, 6);
        bad[at] = 2;
        refused(bad, what);
    }
    // Rows past what memory can address: the crate refuses them as damaged too.
    let huge = header(u32::MAX as usize, u32::MAX as usize, 16, 6);
    assert_eq!(
        pass_decode(&png_with(&huge, &[], &zlib, 16_384), 1, 4, 2),
        Err(CaptureError::Data)
    );
}

/// `png` with `extra` put just before its `IEND`.
fn before_the_end(mut png: Vec<u8>, extra: &[u8]) -> Vec<u8> {
    let iend = png.len() - CHUNK_HEAD_AND_CRC;
    png.splice(iend..iend, extra.iter().copied());
    png
}

/// The bytes of a chunk with no data: length, type and CRC.
const CHUNK_HEAD_AND_CRC: usize = 12;

#[test]
fn a_palette_must_be_one_whole_palette_before_the_image_data() {
    let (_, zlib) = small();
    let with = |extra: &[Vec<u8>]| png_with(&header(4, 2, 8, 6), extra, &zlib, 16_384);
    for len in [3, 6, 765, 768] {
        let what = format!("{len} bytes");
        assert!(same(&with(&[chunk(b"PLTE", &vec![0; len])]), 1, 4, 2, &what).is_ok());
    }
    // Refused by the crate too.
    for (extra, what) in [
        (vec![chunk(b"PLTE", &[])], "no bytes"),
        (vec![chunk(b"PLTE", &[0; 2])], "2 bytes"),
        (vec![chunk(b"PLTE", &[0; 769])], "769 bytes"),
        (vec![chunk(b"PLTE", &[0; 771])], "771 bytes"),
        (
            vec![chunk(b"PLTE", &[0; 3]), chunk(b"PLTE", &[0; 3])],
            "two",
        ),
    ] {
        assert_eq!(same(&with(&extra), 1, 4, 2, what), Err(CaptureError::Data));
    }
    // Taken by the crate, which ignores a palette for RGBA (or never gets to
    // one after the image data); refused as damaged here.
    let palette = chunk(b"PLTE", &[0; 3]);
    for (png, what) in [
        (with(&[chunk(b"PLTE", &[0; 4])]), "4 bytes"),
        (with(&[chunk(b"PLTE", &[0; 767])]), "767 bytes"),
        (before_the_end(with(&[]), &palette), "after the image data"),
        (
            before_the_end(with(std::slice::from_ref(&palette)), &palette),
            "a second one after the image data",
        ),
    ] {
        assert_eq!(
            pass_decode(&png, 1, 4, 2),
            Err(CaptureError::Data),
            "{what}"
        );
        assert!(crate_decode(&png, 1, 4, 2).is_ok(), "{what}");
    }
}

#[test]
fn a_chunk_the_pass_does_not_take_is_refused_before_the_header_is_judged() {
    let (_, zlib) = small();
    let mut long = header(4, 2, 8, 6);
    long.push(0);
    let png = png_with(&long, &[chunk(b"iCCP", &[1, 2, 3])], &zlib, 16_384);
    assert_eq!(same(&png, 1, 4, 2, "both"), Err(CaptureError::Format));
}

/// The `png` crate's default memory limit.
const CRATE_LIMIT: u64 = 64 * 1024 * 1024;

/// Whether the `IHDR` of `png` (its data at byte 16) has rows of more than
/// the crate's memory limit.
fn rows_over_the_crates_limit(png: &[u8]) -> bool {
    let width = u64::from(u32::from_be_bytes(png[16..20].try_into().expect("4 bytes")));
    let samples = match png[25] {
        2 => 3,
        4 => 2,
        6 => 4,
        _ => 1,
    };
    (width * samples * u64::from(png[24])).div_ceil(8) > CRATE_LIMIT
}

/// Whether the pass's answer `pass` and the reference's `reference` for `png`
/// are the difference of rows over 64 MiB: the crate refuses them as damaged,
/// the pass as not the GIF's size or as a format it does not take.
fn the_row_limit_difference(
    png: &[u8],
    pass: &Result<Vec<u8>, CaptureError>,
    reference: &Result<Vec<u8>, CaptureError>,
) -> bool {
    matches!(pass, Err(CaptureError::Size | CaptureError::Format))
        && reference == &Err(CaptureError::Data)
        && rows_over_the_crates_limit(png)
}

#[test]
fn rows_over_64_mib_are_not_the_gifs_size_where_the_crate_finds_them_too_large() {
    let (_, zlib) = small();
    for (width, colour_type) in [(16_777_217, 6), (22_369_622, 2)] {
        let png = png_with(&header(width, 1, 8, colour_type), &[], &zlib, 16_384);
        let (pass, reference) = (pass_decode(&png, 1, 4, 2), crate_decode(&png, 1, 4, 2));
        assert_eq!(pass, Err(CaptureError::Size), "{width}");
        assert_eq!(reference, Err(CaptureError::Data), "{width}");
        assert!(the_row_limit_difference(&png, &pass, &reference));
    }
}

#[test]
fn a_format_it_does_not_take_with_rows_over_64_mib_is_refused_as_a_format() {
    let (_, zlib) = small();
    // 16-bit RGBA and 8-bit indexed.
    for (width, bit_depth, colour_type) in [(8_388_609, 16, 6), (70_000_000, 8, 3)] {
        let png = png_with(
            &header(width, 1, bit_depth, colour_type),
            &[],
            &zlib,
            16_384,
        );
        let (pass, reference) = (pass_decode(&png, 1, 4, 2), crate_decode(&png, 1, 4, 2));
        assert_eq!(pass, Err(CaptureError::Format), "{width}");
        assert_eq!(reference, Err(CaptureError::Data), "{width}");
        assert!(the_row_limit_difference(&png, &pass, &reference));
    }
}

#[test]
fn an_ancillary_chunk_over_64_mib_is_taken_where_the_crate_refuses_it() {
    let (_, zlib) = small();
    let limit = usize::try_from(CRATE_LIMIT).expect("fits");
    let at_limit = png_with(
        &header(4, 2, 8, 6),
        &[chunk(b"eXIf", &vec![0; limit])],
        &zlib,
        16_384,
    );
    assert!(same(&at_limit, 1, 4, 2, "64 MiB").is_ok());
    let over = png_with(
        &header(4, 2, 8, 6),
        &[chunk(b"eXIf", &vec![0; limit + 1])],
        &zlib,
        16_384,
    );
    assert_eq!(pass_decode(&over, 1, 4, 2), pass_decode(&at_limit, 1, 4, 2));
    assert_eq!(crate_decode(&over, 1, 4, 2), Err(CaptureError::Data));
}

#[test]
fn a_damaged_byte_anywhere_gives_the_png_crates_answer() {
    let mut random = Random(23);
    let pixels = kinds_of_pixels(&mut random, 24, 12, RGBA).remove(1);
    let raw = stored(&pixels, 24, RGBA, |y| (y % 5) as u8);
    let png = png_with(
        &header(24, 12, 8, 6),
        &[
            chunk(b"sRGB", &[0]),
            chunk(b"eXIf", b"MM\0*\0\0\0\x08\0\0\0\0\0\0"),
        ],
        &fdeflate::compress_to_vec(&raw),
        50,
    );
    let mut differ = Vec::new();
    for at in 8..png.len() {
        for flip in [0x01, 0x10, 0x80, 0xFF] {
            let mut damaged = png.clone();
            damaged[at] ^= flip;
            let pass = pass_decode(&damaged, 2, 12, 6);
            let reference = crate_decode(&damaged, 2, 12, 6);
            if pass != reference && !the_row_limit_difference(&damaged, &pass, &reference) {
                differ.push(format!("byte {at} ^ {flip:#x}: {pass:?} vs {reference:?}"));
            }
        }
    }
    assert!(differ.is_empty(), "{differ:#?}");
}

#[test]
fn ancillary_chunks_are_judged_by_type_alone() {
    let (_, zlib) = small();
    // Contents the crate finds wrong (an sRGB of 2 bytes, a pHYs of 1, an
    // eXIf that is not TIFF) and ignores too.
    let extra = [
        chunk(b"sRGB", &[0, 0]),
        chunk(b"pHYs", &[1]),
        chunk(b"eXIf", b"not a TIFF header"),
        chunk(b"tIME", &[]),
    ];
    assert!(same(
        &png_with(&header(4, 2, 8, 6), &extra, &zlib, 16_384),
        1,
        4,
        2,
        "odd chunks"
    )
    .is_ok());
}

#[test]
fn a_malformed_block_past_the_last_row_refuses_only_when_read_while_filling_it() {
    // 1 × 1 RGB: a fixed-Huffman block holding the row (filter type None,
    // then 1, 2, 3), then the header of a block of the reserved type 3. With
    // the whole stream in one IDAT the inflater reads that header while
    // filling the row; with the IDAT split after its 8th byte it has the row
    // first.
    let zlib = [
        0x78, 0x01, 0x62, 0x60, 0x64, 0x62, 0x06, 0x1C, 0x00, 0x00, 0x00,
    ];
    let one = png_with(&header(1, 1, 8, 2), &[], &zlib, zlib.len());
    assert_eq!(pass_decode(&one, 1, 1, 1), Err(CaptureError::Data));
    let split = png_with(&header(1, 1, 8, 2), &[], &zlib, 8);
    assert_eq!(chunk_count(&split, b"IDAT"), 2);
    assert_eq!(pass_decode(&split, 1, 1, 1), Ok(vec![1, 2, 3, 255]));
}

/// How many chunks of type `kind` the well-formed PNG `png` holds.
fn chunk_count(png: &[u8], kind: &[u8; 4]) -> usize {
    let mut at = SIGNATURE.len();
    let mut count = 0;
    while at < png.len() {
        let len = u32::from_be_bytes(png[at..at + 4].try_into().expect("4 bytes")) as usize;
        count += usize::from(&png[at + 4..at + 8] == kind);
        at += CHUNK_HEAD_AND_CRC + len;
    }
    count
}

/// A deflate stream written by hand, a bit at a time.
#[derive(Default)]
struct Bits {
    bytes: Vec<u8>,
    bit: usize,
}

impl Bits {
    /// The low `count` bits of `value`, least significant first (header
    /// fields and extra bits).
    fn put(&mut self, value: u32, count: usize) {
        for i in 0..count {
            if self.bit.is_multiple_of(8) {
                self.bytes.push(0);
            }
            let last = self.bytes.last_mut().expect("a byte");
            *last |= u8::from((value >> i) & 1 == 1) << (self.bit % 8);
            self.bit += 1;
        }
    }

    /// A Huffman code of `count` bits, most significant first.
    fn code(&mut self, code: u32, count: usize) {
        for i in (0..count).rev() {
            self.put(code >> i, 1);
        }
    }

    /// Whole bytes, from the next byte boundary.
    fn aligned(&mut self, data: &[u8]) {
        self.bytes.extend_from_slice(data);
        self.bit = self.bytes.len() * 8;
    }

    /// `data` as stored blocks (at most 65,535 bytes each); the last is the
    /// stream's last block when `last`.
    fn stored(&mut self, data: &[u8], last: bool) {
        let blocks = data.chunks(65_535).count();
        for (i, block) in data.chunks(65_535).enumerate() {
            self.put(u32::from(last && i + 1 == blocks), 1);
            self.put(0b00, 2);
            let len = u16::try_from(block.len()).expect("a stored block's length");
            self.aligned(&len.to_le_bytes());
            self.aligned(&(!len).to_le_bytes());
            self.aligned(block);
        }
    }

    /// The deflate stream as a zlib stream of `raw`, whose Adler-32 it ends with.
    fn zlib(self, raw: &[u8]) -> Vec<u8> {
        let (mut a, mut b) = (1u32, 0u32);
        for &byte in raw {
            a = (a + u32::from(byte)) % 65_521;
            b = (b + a) % 65_521;
        }
        let mut zlib = vec![0x78, 0x01];
        zlib.extend(self.bytes);
        zlib.extend(((b << 16) | a).to_be_bytes());
        zlib
    }
}

/// `random` residuals for `rows` rows of `stride` bytes, each with a filter
/// type byte of 0 to 4.
fn random_rows(random: &mut Random, stride: usize, rows: usize) -> Vec<u8> {
    let mut raw = random.bytes(stride * rows);
    for row in raw.chunks_exact_mut(stride) {
        row[0] %= 5;
    }
    raw
}

/// The furthest a back-reference reaches.
const DISTANCE: usize = 32_768;

/// The image data of a 5 × 20,624 RGB image (16-byte rows) and a zlib stream
/// of them whose back-references all reach exactly [`DISTANCE`] back: the
/// first 32,768 bytes stored, then a fixed-Huffman block of 1,152 copies of
/// 258 bytes from 32,768 back, so the data repeat every 32,768 bytes.
fn furthest_copies(random: &mut Random) -> (Vec<u8>, Vec<u8>) {
    const LONGEST: usize = 258;
    let first = random_rows(random, 16, DISTANCE / 16);
    let raw: Vec<u8> = first.iter().copied().cycle().take(16 * 20_624).collect();
    assert_eq!((raw.len() - DISTANCE) % LONGEST, 0);
    let mut bits = Bits::default();
    bits.stored(&first, false);
    // The last block, fixed Huffman codes (BTYPE 01).
    bits.put(1, 1);
    bits.put(0b01, 2);
    for _ in 0..(raw.len() - DISTANCE) / LONGEST {
        // Length code 285 (258 bytes): 8 bits, 1100_0101.
        bits.code(0b1100_0101, 8);
        // Distance code 29 (24,577 to 32,768): 5 bits, then 13 extra bits.
        bits.code(29, 5);
        bits.put((DISTANCE - 24_577) as u32, 13);
    }
    // End of block: code 256, 7 bits of 0.
    bits.code(0, 7);
    (bits.zlib(&raw), raw)
}

/// `zlib`, which inflates to `raw`, decodes alike in the pass and the
/// reference as one `IDAT` and in `IDAT`s of 1, 7 and 16,384 bytes.
fn split_alike(ihdr: &[u8], zlib: &[u8], raw: &[u8], width: usize, height: usize) {
    assert_eq!(
        miniz_oxide::inflate::decompress_to_vec_zlib(zlib).expect("a zlib stream"),
        raw
    );
    let what = format!("{width} × {height}");
    let whole = same(
        &png_with(ihdr, &[], zlib, zlib.len()),
        1,
        width,
        height,
        &what,
    );
    assert!(whole.is_ok(), "{what}");
    for idat in [1, 7, 16_384] {
        let png = png_with(ihdr, &[], zlib, idat);
        assert_eq!(
            same(&png, 1, width, height, &what),
            whole,
            "IDATs of {idat}"
        );
    }
}

#[test]
fn a_back_reference_from_the_furthest_distance_is_copied_across_the_window_slide() {
    let (zlib, raw) = furthest_copies(&mut Random(24));
    // The window slides with the data past it still to come from copies that
    // reach the furthest back, one of them in flight as the window fills.
    assert!(raw.len() > WINDOW_BYTES);
    assert_ne!((WINDOW_BYTES - DISTANCE) % 258, 0);
    split_alike(&header(5, 20_624, 8, 2), &zlib, &raw, 5, 20_624);
}

#[test]
fn stored_blocks_across_the_window_slide_keep_the_row_in_progress() {
    let mut random = Random(25);
    // RGB 7 wide: 22-byte rows, which do not fill the window exactly, so a
    // row is in progress when it slides. RGBA 17,500 wide: 70,001-byte rows,
    // so the part of a row not yet handed out is longer than the lookback.
    for (width, height, channels, colour_type) in [(7, 13_000, 3, 2), (17_500, 6, RGBA, 6)] {
        let stride = width * channels + 1;
        assert!(stride * height > WINDOW_BYTES);
        assert_ne!(WINDOW_BYTES % stride, 0);
        let raw = random_rows(&mut random, stride, height);
        let mut bits = Bits::default();
        bits.stored(&raw, true);
        let zlib = bits.zlib(&raw);
        split_alike(
            &header(width, height, 8, colour_type),
            &zlib,
            &raw,
            width,
            height,
        );
    }
    const { assert!(WINDOW_BYTES % 70_001 > LOOKBACK) };
}
