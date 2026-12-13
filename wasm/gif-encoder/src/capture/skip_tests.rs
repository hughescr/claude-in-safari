//! The capture pass keeping rows from one capture to the next, against the
//! same pass keeping none ([`RowStore::without_keeping`]): for every sequence
//! of captures, the same statuses, the same frame before after each step and
//! the same GIF bytes; and rows skipped where they are proven unchanged.

use super::png_tests::{raw_png, stored, Random};
use super::*;
use crate::{Session, ERR_FULL, ERR_PNG_DATA, ERR_PNG_SIZE, OK};

/// The GIF's size in these tests.
const W: usize = 24;
const H: usize = 10;

/// Pixels like a page's: runs of a few colours, rows alike in places, some
/// random pixels; `alpha` puts some pixels that are not opaque among them.
fn page(random: &mut Random, width: usize, height: usize, alpha: bool) -> Vec<u8> {
    let colours = [[250, 250, 248, 255], [33, 37, 41, 255], [13, 110, 253, 255]];
    let mut pixels = Vec::with_capacity(width * height * RGBA);
    for y in 0..height {
        for x in 0..width {
            let mut pixel = colours[(x / 5 + y / 4) % 3];
            if (x * 7 + y * 3) % 11 == 0 {
                pixel = [random.byte(), random.byte(), random.byte(), 255];
            }
            if alpha && (x + y) % 9 == 0 {
                pixel[3] = random.byte();
            }
            pixels.extend_from_slice(&pixel);
        }
    }
    pixels
}

/// The PNG of `pixels` (RGBA, `width` wide) as `channels`-byte pixels (RGB
/// drops alpha), row `y` stored with filter type `filters(y)`.
fn png_of(
    pixels: &[u8],
    width: usize,
    channels: usize,
    filters: impl FnMut(usize) -> u8,
) -> Vec<u8> {
    let height = pixels.len() / RGBA / width;
    let narrowed: Vec<u8> = pixels
        .as_chunks::<RGBA>()
        .0
        .iter()
        .flat_map(|pixel| pixel[..channels].to_vec())
        .collect();
    raw_png(
        width,
        height,
        channels,
        &stored(&narrowed, width, channels, filters),
    )
}

/// Filter types cycling through all five.
fn every_filter(y: usize) -> u8 {
    (y % 5) as u8
}

/// The same captures given to a session that keeps rows and one that keeps
/// none.
struct Pair {
    keeping: Session,
    plain: Session,
    at: u32,
}

impl Pair {
    fn new(max_bytes: usize) -> Self {
        let session = |rows| Session::new(W as u16, H as u16, 10, max_bytes, rows).unwrap();
        Pair {
            keeping: session(RowStore::new()),
            plain: session(RowStore::without_keeping()),
            at: 0,
        }
    }

    /// Give both sessions the capture `png` at `scale`; their statuses, frames
    /// before and finished GIFs must agree, and the keeping session never
    /// unfilters more rows than the other. Returns the status and what the
    /// keeping session did with the rows.
    fn png(&mut self, png: &[u8], scale: usize) -> (i32, Counts) {
        self.at += 10;
        let at = self.at;
        let statuses = [&mut self.keeping, &mut self.plain].map(|session| {
            session.png = png.to_vec();
            session.add_png(png.len(), scale, at)
        });
        self.agree(statuses);
        let counts = self.keeping.rows.counts;
        if statuses[0] != ERR_PNG_DATA && statuses[0] != ERR_PNG_SIZE {
            assert!(counts.unfiltered <= self.plain.rows.counts.unfiltered);
            assert_eq!(self.plain.rows.counts.unfiltered, H * scale);
        }
        (statuses[0], counts)
    }

    /// Give both sessions the pixels `rgba` (decoded elsewhere).
    fn frame(&mut self, rgba: &[u8]) -> i32 {
        self.at += 10;
        let at = self.at;
        let statuses = [&mut self.keeping, &mut self.plain].map(|session| {
            session.input.copy_from_slice(rgba);
            session.add_frame(at)
        });
        self.agree(statuses);
        statuses[0]
    }

    fn agree(&mut self, statuses: [i32; 2]) {
        assert_eq!(statuses[0], statuses[1], "statuses");
        assert_eq!(
            self.keeping.stream.previous(),
            self.plain.stream.previous(),
            "frames before"
        );
        let end = self.at + 5;
        let finished = [&mut self.keeping, &mut self.plain]
            .map(|session| session.stream.finish(end).map(<[u8]>::to_vec));
        assert_eq!(finished[0], finished[1], "GIFs");
    }
}

/// Every scale and pixel format.
fn layouts() -> impl Iterator<Item = (usize, usize)> {
    (1..=MAX_SCALE).flat_map(|scale| [3, RGBA].map(|channels| (scale, channels)))
}

/// A capture at `scale` decoded whole: every row unfiltered, none skipped.
fn whole(scale: usize) -> Counts {
    Counts {
        unfiltered: H * scale,
        skipped: 0,
    }
}

/// A capture skipped whole: no row unfiltered, every output row skipped.
const SKIPPED: Counts = Counts {
    unfiltered: 0,
    skipped: H,
};

#[test]
fn an_identical_capture_skips_every_row() {
    for (scale, channels) in layouts() {
        let mut random = Random(41);
        let pixels = page(&mut random, W * scale, H * scale, false);
        let png = png_of(&pixels, W * scale, channels, every_filter);
        let mut pair = Pair::new(usize::MAX);
        assert_eq!(pair.png(&png, scale), (OK, whole(scale)));
        for _ in 0..2 {
            assert_eq!(pair.png(&png, scale), (OK, SKIPPED));
        }
    }
}

/// `pixels` (`width` wide) with input row `y`'s first pixel changed.
fn edited(pixels: &[u8], width: usize, y: usize) -> Vec<u8> {
    let mut edited = pixels.to_vec();
    edited[y * width * RGBA] ^= 0x5A;
    edited
}

#[test]
fn an_edit_at_the_top_middle_or_bottom_or_in_one_row_of_a_band_computes_what_it_must() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let pixels = page(&mut Random(42), width, height, false);
        for y in [0, 1, height / 2 - 1, height / 2, height - 2, height - 1] {
            let mut pair = Pair::new(usize::MAX);
            for filters in [every_filter, |_| 1, |_| 4] {
                let before = png_of(&pixels, width, channels, filters);
                let after = png_of(&edited(&pixels, width, y), width, channels, filters);
                assert_eq!(pair.png(&before, scale).0, OK);
                let (status, counts) = pair.png(&after, scale);
                assert_eq!(status, OK);
                // The bands above the edit's are proven unchanged; the edited
                // one is not.
                assert!(counts.skipped >= y / scale, "row {y}: {counts:?}");
                assert!(counts.skipped < H, "row {y}: {counts:?}");
                assert_eq!(pair.png(&after, scale), (OK, SKIPPED));
            }
        }
    }
}

#[test]
fn a_band_after_skipped_ones_unfilters_the_rows_above_it_back_to_one_that_reads_none() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let pixels = page(&mut Random(55), width, height, false);
        // Sub every seventh row, Paeth, Up and Average between.
        let filters = |y: usize| [1, 4, 2, 3, 4, 2, 4][y % 7];
        let edit = height - 1;
        let mut pair = Pair::new(usize::MAX);
        pair.png(&png_of(&pixels, width, channels, filters), scale);
        let after = png_of(&edited(&pixels, width, edit), width, channels, filters);
        let (status, counts) = pair.png(&after, scale);
        assert_eq!(status, OK);
        // The last band, and the rows above it back to the last Sub row.
        let first = (H - 1) * scale;
        let from = (0..first).rev().find(|&y| y % 7 == 0).expect("a Sub row");
        let back = if filters(first) == 1 { 0 } else { first - from };
        assert_eq!(
            counts,
            Counts {
                unfiltered: back + scale,
                skipped: H - 1
            }
        );
    }
}

/// A band whose first row reads a row above that was skipped walks back only
/// to the row after the last one unfiltered, which is still held: GIF 17 × 3
/// at 2×, rows stored Up, None, Up, Up, Up, None, rows 0 and 4 edited. Band 0
/// is unfiltered (rows 0 and 1), band 1 skipped, and band 2 unfilters rows 2
/// to 5: six rows for six, never row 1 again.
#[test]
fn a_walk_back_stops_at_the_row_after_the_last_one_unfiltered() {
    let (width, height, scale) = (17, 3, 2);
    let filters = [2, 0, 2, 2, 2, 0];
    let white = vec![255; width * scale * height * scale * RGBA];
    let mut edited = white.clone();
    for y in [0, 4] {
        edited[y * width * scale * RGBA] = 0;
    }
    let mut session =
        Session::new(width as u16, height as u16, 10, usize::MAX, RowStore::new()).unwrap();
    for (at, pixels) in [(0, &white), (10, &edited)] {
        session.png = png_of(pixels, width * scale, RGBA, |y| filters[y]);
        assert_eq!(session.add_png(session.png.len(), scale, at), OK);
    }
    assert_eq!(
        session.rows.counts,
        Counts {
            unfiltered: 6,
            skipped: 1
        }
    );
}

/// Every layout of None and Up rows of a GIF 17 × 3 at 2× (six input rows),
/// with every two rows edited: wherever bands are skipped and a later band
/// walks back, the rows unfiltered never pass the rows the capture has, and
/// the GIF is the GIF of a pass that keeps nothing.
#[test]
fn every_none_and_up_layout_with_two_rows_edited_unfilters_no_row_twice() {
    let (width, height, scale) = (17, 3, 2);
    let rows = height * scale;
    let white = vec![255; width * scale * rows * RGBA];
    let session = |store| Session::new(width as u16, height as u16, 10, usize::MAX, store).unwrap();
    for layout in 0..1u32 << rows {
        let filters: Vec<u8> = (0..rows).map(|y| (layout >> y & 1) as u8 * 2).collect();
        for a in 0..rows {
            for b in a + 1..rows {
                let next = edited(&edited(&white, width * scale, a), width * scale, b);
                let mut sessions = [
                    session(RowStore::new()),
                    session(RowStore::without_keeping()),
                ];
                for (at, pixels) in [(0, &white), (10, &next)] {
                    let png = png_of(pixels, width * scale, RGBA, |y| filters[y]);
                    for session in &mut sessions {
                        session.png = png.clone();
                        assert_eq!(session.add_png(png.len(), scale, at), OK);
                    }
                }
                let counts = sessions[0].rows.counts;
                assert!(
                    counts.unfiltered <= rows,
                    "{filters:?}, rows {a} and {b}: {counts:?}"
                );
                let [keeping, plain] =
                    sessions.map(|mut s| s.stream.finish(20).map(<[u8]>::to_vec));
                assert_eq!(keeping, plain, "{filters:?}, rows {a} and {b}");
            }
        }
    }
}

#[test]
fn with_sub_or_none_rows_only_the_edited_band_is_computed() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let pixels = page(&mut Random(43), width, height, false);
        let filters = |y: usize| (y % 2) as u8;
        let mut pair = Pair::new(usize::MAX);
        pair.png(&png_of(&pixels, width, channels, filters), scale);
        let (_, skipped) = pair.png(
            &png_of(
                &edited(&pixels, width, height / 2),
                width,
                channels,
                filters,
            ),
            scale,
        );
        assert_eq!(
            skipped,
            Counts {
                unfiltered: scale,
                skipped: H - 1
            }
        );
    }
}

#[test]
fn a_row_stored_as_before_under_a_changed_row_is_unfiltered_again() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let stride = width * channels + 1;
        let mut random = Random(53);
        // Every row below the first reads the row above: Up, Average, Paeth.
        for filter in [2, 3, 4] {
            let mut raw = random.bytes(stride * height);
            for (y, row) in raw.chunks_exact_mut(stride).enumerate() {
                row[0] = if y == 0 { 0 } else { filter };
            }
            let mut pair = Pair::new(usize::MAX);
            pair.png(&raw_png(width, height, channels, &raw), scale);
            // Only the first row's bytes change; every row below is stored
            // byte for byte as before, and unfilters to other pixels.
            raw[1] ^= 0x40;
            let changed = raw_png(width, height, channels, &raw);
            assert_eq!(pair.png(&changed, scale), (OK, whole(scale)));
            assert_eq!(pair.png(&changed, scale), (OK, SKIPPED));
        }
    }
}

#[test]
fn rows_proven_unchanged_inside_the_changed_rectangle_come_from_the_frame_before() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let pixels = page(&mut Random(54), width, height, false);
        let filters = |y: usize| (y % 2) as u8;
        let mut pair = Pair::new(usize::MAX);
        pair.png(&png_of(&pixels, width, channels, filters), scale);
        // The input buffer written over (a caller may write it and not add
        // it); an edit in the first and last rows, every row between them
        // proven unchanged.
        pair.keeping.input.fill(0x33);
        let edited = edited(&edited(&pixels, width, 0), width, height - 1);
        let (status, counts) = pair.png(&png_of(&edited, width, channels, filters), scale);
        assert_eq!(status, OK);
        assert_eq!(counts.skipped, H - 2);
    }
}

#[test]
fn the_same_pixels_stored_with_other_filter_types_are_computed_and_unchanged() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let pixels = page(&mut Random(44), width, height, true);
        let mut pair = Pair::new(usize::MAX);
        let mut random = Random(45);
        for filters in [every_filter, |_| 4, |_| 0, |y| ((y * 3 + 1) % 5) as u8] {
            pair.png(&png_of(&pixels, width, channels, filters), scale);
            let png = png_of(&pixels, width, channels, |_| random.byte() % 5);
            pair.png(&png, scale);
        }
        assert_eq!(pair.keeping.stream.stats().folded, 7);
    }
}

#[test]
fn a_scroll_and_captures_alternating_compute_what_changed() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let mut random = Random(46);
        let a = page(&mut random, width, height + 3 * scale, true);
        let b = page(&mut random, width, height, false);
        let row = width * RGBA;
        let top = &a[..height * row];
        let mut pair = Pair::new(usize::MAX);
        for pixels in [
            top,
            &a[scale * row..(height + scale) * row],
            &a[3 * scale * row..],
        ] {
            pair.png(&png_of(pixels, width, channels, every_filter), scale);
        }
        for pixels in [top, &b[..], top, &b[..], &b[..], top] {
            pair.png(&png_of(pixels, width, channels, every_filter), scale);
        }
    }
}

#[test]
fn a_switch_between_rgb_and_rgba_or_of_scale_starts_the_kept_rows_again() {
    let mut random = Random(47);
    let mut pair = Pair::new(usize::MAX);
    let at = |scale: usize, random: &mut Random| page(random, W * scale, H * scale, false);
    let one = at(1, &mut random);
    let two = at(2, &mut random);
    for (pixels, scale, channels) in [
        (&two, 2, 3),
        (&two, 2, 3),
        (&two, 2, RGBA),
        (&one, 1, RGBA),
        (&one, 1, RGBA),
        (&two, 2, RGBA),
        (&two, 2, 3),
    ] {
        let png = png_of(pixels, W * scale, channels, every_filter);
        let before = pair.keeping.rows.kept;
        let (status, counts) = pair.png(&png, scale);
        assert_eq!(status, OK);
        let now = pair.keeping.rows.kept.expect("rows kept");
        let expected = if before == Some(now) {
            SKIPPED
        } else {
            whole(scale)
        };
        assert_eq!(counts, expected, "{before:?} to {now:?}");
    }
}

/// `png` with the filter type byte of its last input row made unknown: a
/// capture refused once its other rows were read.
fn refused_late(pixels: &[u8], width: usize, channels: usize) -> Vec<u8> {
    let height = pixels.len() / RGBA / width;
    let narrowed: Vec<u8> = pixels
        .as_chunks::<RGBA>()
        .0
        .iter()
        .flat_map(|pixel| pixel[..channels].to_vec())
        .collect();
    let mut raw = stored(&narrowed, width, channels, every_filter);
    raw[(height - 1) * (width * channels + 1)] = 9;
    raw_png(width, height, channels, &raw)
}

#[test]
fn a_capture_refused_part_way_leaves_no_rows_trusted() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let mut random = Random(48);
        let a = page(&mut random, width, height, false);
        let b = page(&mut random, width, height, false);
        let mut pair = Pair::new(usize::MAX);
        pair.png(&png_of(&a, width, channels, every_filter), scale);
        assert!(pair.keeping.rows.describes_a_frame());
        // B's rows but its last are kept before it is refused: were they
        // trusted, B would seem unchanged from the frame before, A.
        let (status, _) = pair.png(&refused_late(&b, width, channels), scale);
        assert_eq!(status, ERR_PNG_DATA);
        assert!(!pair.keeping.rows.describes_a_frame());
        let b = png_of(&b, width, channels, every_filter);
        assert_eq!(pair.png(&b, scale), (OK, whole(scale)));
        assert_eq!(pair.keeping.stream.stats().folded, 0);
    }
}

#[test]
fn a_capture_refused_before_its_rows_leaves_the_kept_rows_trusted() {
    let mut random = Random(49);
    let pixels = page(&mut random, 2 * W, 2 * H, false);
    let png = png_of(&pixels, 2 * W, RGBA, every_filter);
    let mut pair = Pair::new(usize::MAX);
    pair.png(&png, 2);
    for (bad, scale) in [
        (&png, 3),
        (&png_of(&pixels[..], 2 * W, RGBA, every_filter), 1),
    ] {
        assert_eq!(pair.png(bad, scale).0, ERR_PNG_SIZE);
        assert!(pair.keeping.rows.describes_a_frame());
    }
    assert_eq!(pair.png(&png, 2), (OK, SKIPPED));
}

#[test]
fn a_frame_decoded_elsewhere_leaves_no_rows_trusted() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        let mut random = Random(50);
        let a = png_of(
            &page(&mut random, width, height, false),
            width,
            channels,
            every_filter,
        );
        let mut pair = Pair::new(usize::MAX);
        pair.png(&a, scale);
        // Another frame, then the very frame before again: were A's rows
        // still trusted, A would seem unchanged from the pixels.
        let other = page(&mut random, W, H, false);
        let same = pair.keeping.stream.previous().to_vec();
        for pixels in [&other, &same] {
            assert_eq!(pair.frame(pixels), OK);
            assert!(!pair.keeping.rows.describes_a_frame());
            assert_eq!(pair.png(&a, scale), (OK, whole(scale)));
            assert!(pair.keeping.rows.describes_a_frame());
        }
    }
}

#[test]
fn a_frame_the_encoder_refuses_leaves_no_rows_trusted() {
    let mut random = Random(51);
    let (a, b) = (
        page(&mut random, 2 * W, 2 * H, false),
        page(&mut random, 2 * W, 2 * H, true),
    );
    let (a, b) = (
        png_of(&a, 2 * W, RGBA, every_filter),
        png_of(&b, 2 * W, RGBA, every_filter),
    );
    // The least room A takes as the first frame, and a little more for its
    // delays: not enough for B.
    let takes_a = |max_bytes: usize| {
        let mut probe = Session::new(W as u16, H as u16, 10, max_bytes, RowStore::new()).unwrap();
        probe.png = a.clone();
        probe.add_png(a.len(), 2, 0) == OK
    };
    let least = (1..100_000)
        .find(|&max_bytes| takes_a(max_bytes))
        .expect("room for A");
    let mut pair = Pair::new(least + 16);
    assert_eq!(pair.png(&a, 2).0, OK);
    // B is refused; B again must be refused too, not folded as if it were
    // the frame before.
    for _ in 0..2 {
        assert_eq!(pair.png(&b, 2).0, ERR_FULL);
        assert!(!pair.keeping.rows.describes_a_frame());
    }
    assert_eq!(pair.png(&a, 2), (OK, whole(2)));
    assert_eq!(pair.png(&a, 2), (OK, SKIPPED));
}

/// Each GIF pixel of `pixels` (opaque RGBA, `W × scale` wide) as the capture
/// pass computes it: the mean of its `scale × scale` block, rounded half up.
fn box_average(pixels: &[u8], scale: usize) -> Vec<[u8; 3]> {
    let n = (scale * scale) as u32;
    let mut out = Vec::with_capacity(W * H);
    for y in 0..H {
        for x in 0..W {
            let mut sum = [0u32; 3];
            for dy in 0..scale {
                for dx in 0..scale {
                    let at = ((y * scale + dy) * W * scale + x * scale + dx) * RGBA;
                    for (c, total) in sum.iter_mut().enumerate() {
                        *total += u32::from(pixels[at + c]);
                    }
                }
            }
            out.push(sum.map(|total| ((total * 2 + n) / (2 * n)) as u8));
        }
    }
    out
}

/// The index of `palette`'s colour nearest `pixel` (least squared RGB error,
/// the lowest index among equals), never the transparent index.
fn nearest(palette: &[u8], pixel: [u8; 3]) -> usize {
    let error = |i: usize| -> u32 {
        (0..3)
            .map(|c| u32::from(palette[i * 3 + c].abs_diff(pixel[c])).pow(2))
            .sum()
    };
    (0..usize::from(crate::stream::TRANSPARENT_INDEX))
        .min_by_key(|&i| (error(i), i))
        .unwrap_or(0)
}

/// The pictures the frames of `gif` leave, composited.
fn pictures(gif: &[u8]) -> Vec<Vec<[u8; 3]>> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::Indexed);
    let mut decoder = options.read_info(gif).expect("a GIF");
    let global = decoder.global_palette().expect("a global palette").to_vec();
    let mut canvas = vec![[0u8; 3]; W * H];
    let mut out = Vec::new();
    while let Some(frame) = decoder.read_next_frame().expect("a frame") {
        let palette = frame.palette.clone().unwrap_or_else(|| global.clone());
        let (left, top) = (usize::from(frame.left), usize::from(frame.top));
        for (i, &index) in frame.buffer.iter().enumerate() {
            if Some(index) != frame.transparent {
                let (x, y) = (i % usize::from(frame.width), i / usize::from(frame.width));
                let at = usize::from(index) * 3;
                canvas[(top + y) * W + left + x] = [palette[at], palette[at + 1], palette[at + 2]];
            }
        }
        out.push(canvas.clone());
    }
    out
}

/// The palette of the last frame of `gif`: its own, else the global one.
fn last_palette(gif: &[u8]) -> Vec<u8> {
    let mut decoder = gif::DecodeOptions::new().read_info(gif).expect("a GIF");
    let global = decoder.global_palette().expect("a global palette").to_vec();
    let mut palette = global.clone();
    while let Some(frame) = decoder.read_next_frame().expect("a frame") {
        palette = frame.palette.clone().unwrap_or_else(|| global.clone());
    }
    palette
}

/// A capture whose changes the GIF cannot show (every changed pixel keeps the
/// colour the GIF shows there) writes no frame, yet the encoder's frame before
/// becomes that capture, so the rows kept from it still describe the frame
/// before: the next capture skips the rows it did not change, and its frame
/// is the same GIF whether rows were kept or not, its picture each changed
/// pixel's nearest colour over the picture before.
#[test]
fn a_capture_the_gif_cannot_show_still_leaves_its_rows_trusted() {
    for (scale, channels) in layouts() {
        let (width, height) = (W * scale, H * scale);
        // A: a page of three colours.
        let colours = [[250, 250, 248, 255], [33, 37, 41, 255], [13, 110, 253, 255]];
        let a: Vec<u8> = (0..width * height)
            .flat_map(|i| colours[((i % width) / (5 * scale) + (i / width) / (4 * scale)) % 3])
            .collect();
        let none = |_| 0;
        let mut pair = Pair::new(usize::MAX);
        assert_eq!(
            pair.png(&png_of(&a, width, channels, none), scale),
            (OK, whole(scale))
        );
        let first_gif = pair.keeping.stream.finish(pair.at + 5).unwrap().to_vec();
        let after_a = pictures(&first_gif).pop().unwrap();
        let palette = last_palette(&first_gif);
        for (got, &pixel) in after_a.iter().zip(&box_average(&a, scale)) {
            assert_eq!(palette[nearest(&palette, pixel) * 3..][..3], got[..]);
        }
        // B: each colour of A one level off in a channel where the palette
        // still writes it as the same colour (the blocks are of one colour);
        // C: B with one input row edited.
        let shifts = colours.map(|colour| {
            let rgb = [colour[0], colour[1], colour[2]];
            (0..6)
                .map(|k| {
                    let mut moved = rgb;
                    moved[k / 2] = if k % 2 == 0 {
                        moved[k / 2].saturating_add(1)
                    } else {
                        moved[k / 2].saturating_sub(1)
                    };
                    moved
                })
                .find(|&moved| moved != rgb && nearest(&palette, moved) == nearest(&palette, rgb))
        });
        assert!(shifts.iter().any(Option::is_some), "a colour to move");
        let mut b = a.clone();
        for pixel in b.as_chunks_mut::<RGBA>().0 {
            let k = colours.iter().position(|c| c == pixel).unwrap();
            if let Some(moved) = shifts[k] {
                pixel[..3].copy_from_slice(&moved);
            }
        }
        let c = edited(&b, width, 3 * scale);

        let (status, counts) = pair.png(&png_of(&b, width, channels, none), scale);
        assert_eq!((status, counts.skipped), (OK, 0));
        let gif = pair.keeping.stream.finish(pair.at + 5).unwrap().to_vec();
        assert_eq!(pictures(&gif).len(), 1, "B writes no frame");
        assert_eq!(pair.keeping.stream.stats().folded, 0, "B is not identical");
        assert!(pair.keeping.rows.describes_a_frame());

        let (status, counts) = pair.png(&png_of(&c, width, channels, none), scale);
        assert_eq!((status, counts.skipped), (OK, H - 1));
        let gif = pair.keeping.stream.finish(pair.at + 5).unwrap().to_vec();
        let all = pictures(&gif);
        assert_eq!(all.len(), 2, "C writes a frame");
        let palette = last_palette(&gif);
        let (gif_b, gif_c) = (box_average(&b, scale), box_average(&c, scale));
        for (at, got) in all[1].iter().enumerate() {
            let want = if gif_c[at] == gif_b[at] {
                after_a[at]
            } else {
                let i = nearest(&palette, gif_c[at]) * 3;
                [palette[i], palette[i + 1], palette[i + 2]]
            };
            assert_eq!(*got, want, "scale {scale}, {channels} channels, pixel {at}");
        }
    }
}

#[test]
fn rows_are_not_kept_when_memory_for_them_cannot_be_had() {
    let mut store = RowStore::new();
    let layout = Layout {
        width: 1,
        height: 2,
        channels: RGBA,
    };
    // Room for 2 rows of 5 bytes, kept from one capture to the next.
    assert_eq!(store.prepare(layout, 5, true), (true, false));
    store.stored.extend_from_slice(&[0; 10]);
    store.kept = Some(layout);
    assert_eq!(store.prepare(layout, 5, true), (true, true));
    // Two rows past what memory can hold: nothing kept, the room before let go.
    let huge = Layout {
        width: u32::MAX,
        ..layout
    };
    assert_eq!(
        store.prepare(huge, isize::MAX as usize, true),
        (false, false)
    );
    assert_eq!((store.stored.capacity(), store.reserved), (0, 0));
    assert!(!store.describes_a_frame());
}

#[test]
fn a_store_that_keeps_nothing_never_describes_a_frame() {
    let pixels = page(&mut Random(52), W, H, false);
    let png = png_of(&pixels, W, RGBA, every_filter);
    let mut pair = Pair::new(usize::MAX);
    for _ in 0..3 {
        pair.png(&png, 1);
        assert!(!pair.plain.rows.describes_a_frame());
        assert!(pair.plain.rows.stored.is_empty());
    }
}

/// A step of a random sequence, from `choice`.
fn random_step(pair: &mut Pair, random: &mut Random, last: &mut (Vec<u8>, usize, usize)) {
    let (pixels, scale, channels) = last.clone();
    let width = W * scale;
    let row = width * RGBA;
    let choice = random.byte() % 10;
    let mut next = pixels.clone();
    match choice {
        0 => {}
        1 | 2 => {
            for _ in 0..=usize::from(random.byte() % 3) {
                let at = usize::from(random.byte()) * 97 % next.len();
                next[at] ^= random.byte() | 1;
            }
        }
        3 => next.rotate_left(row * (1 + usize::from(random.byte()) % 3)),
        4 => {
            let alpha = random.byte().is_multiple_of(2);
            next = page(random, width, H * scale, alpha);
        }
        5 => {
            let refused = refused_late(&next, width, channels);
            assert_eq!(pair.png(&refused, scale).0, ERR_PNG_DATA);
            return;
        }
        6 => {
            let other = page(random, W, H, false);
            assert_eq!(pair.frame(&other), OK);
            return;
        }
        9 => {
            // A change the palette may not show: every red one level up or
            // down, so the frame may be written in part or not at all.
            let up = random.byte().is_multiple_of(2);
            for pixel in next.as_chunks_mut::<RGBA>().0 {
                pixel[0] = if up {
                    pixel[0].saturating_add(1)
                } else {
                    pixel[0].saturating_sub(1)
                };
            }
        }
        7 => {
            let scale = 1 + usize::from(random.byte()) % MAX_SCALE;
            *last = (page(random, W * scale, H * scale, true), scale, channels);
            return random_step(pair, random, last);
        }
        _ => last.2 = if channels == 3 { RGBA } else { 3 },
    }
    let png = png_of(&next, width, last.2, |_| random.byte() % 5);
    assert_eq!(pair.png(&png, scale).0, OK);
    *last = (next, scale, last.2);
}

#[test]
fn random_sequences_of_captures_give_the_same_gif_with_rows_kept_or_not() {
    for seed in 60..72 {
        let mut random = Random(seed);
        let scale = 1 + usize::from(random.byte()) % MAX_SCALE;
        let channels = if random.byte().is_multiple_of(2) {
            3
        } else {
            RGBA
        };
        let mut last = (
            page(&mut random, W * scale, H * scale, true),
            scale,
            channels,
        );
        let mut pair = Pair::new(usize::MAX);
        let png = png_of(&last.0, W * scale, channels, every_filter);
        assert_eq!(pair.png(&png, scale).0, OK);
        for _ in 0..30 {
            random_step(&mut pair, &mut random, &mut last);
        }
    }
}
