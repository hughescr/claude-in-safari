//! The capture pass: a capture's PNG decoded, scaled to the GIF's size and
//! compared with the frame before, in one pass over its rows.
//!
//! - **The PNG is read here, not by a PNG library** ([`crate::png_file`]):
//!   the chunk list is walked first and decides by which chunks are present,
//!   then the image data are inflated (`fdeflate`, the one library step) into
//!   a sliding window and handed out a row at a time. A capture whose bytes
//!   are damaged but still inflate gives wrong pixels in that frame
//!   (checksums are not verified); any other damage (a bad deflate stream or
//!   filter type, missing rows) is [`CaptureError::Data`].
//! - **Rows unchanged since the capture before are skipped.** The
//!   [`RowStore`] keeps every row of the last capture as stored (its filter
//!   type byte first), for as long as they describe the frame the encoder
//!   holds. Each row as it arrives is compared with the kept one, and kept in
//!   its place. A row stored byte for byte as before unfilters to the pixels
//!   it had when its filter type does not read the row above (None, Sub),
//!   when it is the first row, or when the row above was proven unchanged the
//!   same way: by induction from the first row, never by comparing pixels.
//!   An output row whose `k` input rows all are proven so is the frame
//!   before's: they are not unfiltered, its average and diff are not
//!   computed, and its pixels are copied from the frame before only where
//!   the changed rectangle covers it.
//! - **Other rows are unfiltered** ([`crate::unfilter`]) from the kept rows,
//!   which by then are this capture's, into one of `max(k, 2)` row buffers
//!   (the row above is the buffer written before); when the row above was
//!   skipped and the row's filter type reads it, the rows above it are
//!   unfiltered first, from the nearest one whose filter type does not read
//!   the row above (or the first row), or from the row after the last one
//!   unfiltered (still held in its buffer), whichever is lower down. No row
//!   is unfiltered twice, so a capture never takes more unfiltering than with
//!   nothing kept. Each output row is made as soon as its `k` input rows are
//!   in, straight from those buffers.
//! - **When the kept rows describe no frame.** They stop describing a frame
//!   when a capture is refused once its header was taken, when the encoder
//!   refuses the frame ([`RowStore::forget`]) or is given pixels decoded
//!   elsewhere; the capture after that, the first, and one of another size
//!   or pixel format are compared with nothing and kept whole.
//! - **Memory.** The buffers the pass needs (the inflater's window, the
//!   unfiltered and converted rows, a flag per output row) are had first,
//!   fallibly ([`crate::memory`]; refused: [`CaptureError::Memory`]); the kept
//!   rows, which the pass can do without, after them. When memory for those
//!   cannot be had, each row is unfiltered straight from the inflater's window
//!   and nothing is kept or skipped. When the encoder cannot have what it
//!   needs beside them, the session lets them go for the rest of the GIF
//!   ([`RowStore::release`]) and tries the capture again without them.
//! - **What it takes.** 8-bit RGB or RGBA, not interlaced, with no colour
//!   management (`iCCP`, `cICP`, or `gAMA` or `cHRM` without `sRGB`), no
//!   `tRNS`, no animation (`acTL`, `fcTL`, `fdAT`) and no critical chunk but
//!   `IHDR`, `PLTE`, `IDAT` and `IEND`; and a size exactly `k` times the GIF's
//!   on both sides, `k` 1, 2 or 3. Anything else is refused ([`CaptureError`])
//!   and the caller decodes the capture another way
//!   (`src/extension/capture/gif-worker.ts`). A capture refused part-way (a
//!   bad filter type in a late row) has had its first rows decoded here.
//! - **Scaling.** Each output pixel is the mean of the `k × k` block of input
//!   pixels under it, per channel, rounded half up ([`rows::box_value`]). A
//!   pixel that is not fully opaque is put over black first
//!   ([`rows::over_black`]), as the other path draws the capture on a black
//!   canvas; every output pixel is opaque. The average reads the rows where
//!   they were unfiltered and tells whether every pixel under it is opaque
//!   (the usual case): from the same loads in the SIMD 1× and 2× kernels;
//!   the 3× band, and the tail of a 1× or 2× row that does not fill a vector
//!   (for 2×, the odd last output pixel), take the scalar box, then the
//!   scalar opacity check ([`rows::box_row`]). When one is not, the band's
//!   rows that are not are copied, put over black and averaged again. An RGB
//!   row is expanded to RGBA first.
//! - **The diff.** Each finished output row is compared with the same row of
//!   the frame before, so the changed rectangle is known when the last row is
//!   ([`ChangedArea`]).

use crate::memory::{self, OutOfMemory};
use crate::png_file::{self, Header, Rows};
use crate::rows;
use crate::stream::{ChangedArea, Rect};
use crate::unfilter::unfilter;

const RGBA: usize = 4;

/// The largest scale factor taken.
pub const MAX_SCALE: usize = 3;

/// The last PNG filter type (Paeth).
const PAETH: u8 = 4;

/// Whether a row of filter type `filter` is unfiltered without the row
/// above (None, Sub).
fn reads_no_row_above(filter: u8) -> bool {
    filter <= 1
}

/// Why a capture was refused; nothing was changed but the output buffer and
/// the [`RowStore`] (which then describes no frame, once the header was
/// taken).
#[derive(Debug, PartialEq, Eq)]
pub enum CaptureError {
    /// Not 8-bit RGB or RGBA, or interlaced, colour-managed, with `tRNS`,
    /// animated, or with an unknown critical chunk.
    Format,
    /// Not exactly `scale` times the GIF's size (or a scale other than 1 to 3).
    Size,
    /// The PNG is damaged or cut short.
    Data,
    /// Memory for a buffer the pass needs could not be had.
    Memory,
}

impl From<OutOfMemory> for CaptureError {
    fn from(_: OutOfMemory) -> Self {
        CaptureError::Memory
    }
}

/// The GIF's size and the frame before, which a capture is decoded against.
pub struct Target<'a> {
    pub width: usize,
    pub height: usize,
    /// The frame before (RGBA, `width × height`), or empty for the first frame.
    pub previous: &'a [u8],
}

/// The PNG a [`RowStore`]'s rows are of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Layout {
    width: u32,
    height: u32,
    channels: usize,
}

/// What the capture pass did with the last capture's rows.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Counts {
    /// Input rows unfiltered.
    pub unfiltered: usize,
    /// Output rows skipped (the frame before's).
    pub skipped: usize,
}

/// The last capture's rows as stored, kept for the next (see the module
/// documentation).
pub struct RowStore {
    /// The PNG the kept rows are of while they describe the frame the encoder
    /// holds; `None` when they describe no frame.
    kept: Option<Layout>,
    /// Every row of the last capture as stored (filter type byte first); the
    /// rows of the capture being decoded replace them as they arrive.
    stored: Vec<u8>,
    /// The bytes `stored` was made room for (0: none).
    reserved: usize,
    /// Whether each output row of the capture being decoded was skipped.
    skipped: Vec<bool>,
    /// Whether rows are kept between captures (tests turn it off).
    keeping: bool,
    /// What was done with the last capture's rows (once it reached them).
    pub counts: Counts,
}

impl RowStore {
    pub fn new() -> Self {
        Self {
            kept: None,
            stored: Vec::new(),
            reserved: 0,
            skipped: Vec::new(),
            keeping: true,
            counts: Counts::default(),
        }
    }

    /// A store that never keeps rows, as when memory for them cannot be had.
    #[cfg(test)]
    pub fn without_keeping() -> Self {
        Self {
            keeping: false,
            ..Self::new()
        }
    }

    /// The kept rows describe no frame: the encoder's frame before changed
    /// without them, or did not take the capture they are of.
    pub fn forget(&mut self) {
        self.kept = None;
    }

    /// Whether the kept rows describe a frame.
    #[cfg(test)]
    pub fn describes_a_frame(&self) -> bool {
        self.kept.is_some()
    }

    /// Make ready for a capture of `layout`, `stride` bytes a row as stored,
    /// and stop describing a frame. Returns whether its rows are kept (memory
    /// for them was had), and whether they are compared with the kept ones
    /// (those describe the frame before, which exists, and are of `layout`).
    fn prepare(&mut self, layout: Layout, stride: usize, has_previous: bool) -> (bool, bool) {
        let len = layout.height as usize * stride;
        let trusted =
            self.keeping && has_previous && self.kept == Some(layout) && self.stored.len() == len;
        self.kept = None;
        self.counts = Counts::default();
        if trusted {
            return (true, true);
        }
        self.stored.clear();
        if self.reserved != len {
            // Of another size, or none: the old rows go before the new room.
            self.stored = Vec::new();
            self.reserved = 0;
            if !self.keeping || memory::reserve_exact(&mut self.stored, len).is_err() {
                self.stored = Vec::new();
                return (false, false);
            }
            self.reserved = len;
        }
        (true, false)
    }

    /// Let the kept rows' memory go, and keep none for the rest of the GIF:
    /// memory for what the encoder needs could not be had beside them.
    pub fn release(&mut self) {
        self.kept = None;
        self.stored = Vec::new();
        self.reserved = 0;
        self.keeping = false;
    }

    /// Whether the kept rows hold memory that [`RowStore::release`] would let
    /// go.
    pub fn holds_memory(&self) -> bool {
        self.stored.capacity() > 0
    }

    /// Whether rows are kept between captures (not once released).
    #[cfg(test)]
    pub fn keeps_rows(&self) -> bool {
        self.keeping
    }
}

/// Decode the PNG `png` into `out` (RGBA, the target's size), each pixel the
/// mean of the `scale × scale` block under it, and return the bounding
/// rectangle of the pixels that differ from the frame before (`None`: none
/// do, or there is no frame before). An output row skipped as the frame
/// before's is written to `out` only inside that rectangle; `store` keeps the
/// capture's rows (see the module documentation).
pub fn decode(
    png: &[u8],
    scale: usize,
    target: &Target<'_>,
    out: &mut [u8],
    store: &mut RowStore,
) -> Result<Option<Rect>, CaptureError> {
    if !(1..=MAX_SCALE).contains(&scale) || out.len() != target.width * target.height * RGBA {
        return Err(CaptureError::Size);
    }
    let file = png_file::read(png)?;
    let channels = check_header(&file.header, scale, target)?;
    let layout = Layout {
        width: file.header.width,
        height: file.header.height,
        channels,
    };
    let row_bytes = target.width * scale * channels;
    // The buffers the pass needs come first; the rows kept, which it can do
    // without, after them.
    let mut rows = Rows::new(&file, row_bytes + 1, target.height * scale)?;
    let buffers = BandBuffers::new(scale, target.width * scale, channels)?;
    store.skipped.clear();
    memory::resize(&mut store.skipped, target.height, false)?;
    let (keeps, trusted) = store.prepare(layout, row_bytes + 1, !target.previous.is_empty());
    let mut band = Band::new(scale, buffers, store, trusted);
    let mut changed = ChangedArea::default();
    for (y, out_row) in out.chunks_exact_mut(target.width * RGBA).enumerate() {
        let mut proven = true;
        for _ in 0..scale {
            let row = rows.next_row()?;
            proven &= if keeps {
                band.keep(row)?
            } else {
                band.take(row)?
            };
        }
        if proven {
            band.store.skipped[y] = true;
            band.store.counts.skipped += 1;
            continue;
        }
        if keeps {
            band.unfilter_kept()?;
        }
        band.average(out_row);
        if !target.previous.is_empty() {
            let before = &target.previous[y * out_row.len()..(y + 1) * out_row.len()];
            changed.add_row(y, rows::changed_span(out_row, before));
        }
    }
    band.store.counts.unfiltered = band.unfiltered.count;
    let rect = changed.rect();
    if let Some(rect) = rect {
        fill_skipped(out, target, rect, &store.skipped);
    }
    if keeps {
        store.kept = Some(layout);
    }
    Ok(rect)
}

/// Copy into `out` the pixels of the frame before for the output rows
/// `skipped` says were, where `rect` covers them.
fn fill_skipped(out: &mut [u8], target: &Target<'_>, rect: Rect, skipped: &[bool]) {
    let rows = skipped.iter().enumerate().skip(rect.top).take(rect.height);
    for (y, _) in rows.filter(|&(_, &skipped)| skipped) {
        let start = (y * target.width + rect.left) * RGBA;
        let span = start..start + rect.width * RGBA;
        out[span.clone()].copy_from_slice(&target.previous[span]);
    }
}

/// The channels of a PNG whose header is `header`, when it is one the pass
/// takes at `scale` times the target's size (its chunks were checked by
/// [`png_file::read`]).
fn check_header(header: &Header, scale: usize, target: &Target<'_>) -> Result<usize, CaptureError> {
    let channels = match (header.colour_type, header.bit_depth) {
        (2, 8) => 3,
        (6, 8) => RGBA,
        _ => return Err(CaptureError::Format),
    };
    if header.interlaced {
        return Err(CaptureError::Format);
    }
    let size = |side: usize| u32::try_from(side * scale).ok();
    if size(target.width) != Some(header.width) || size(target.height) != Some(header.height) {
        return Err(CaptureError::Size);
    }
    Ok(channels)
}

/// Unfiltered input rows: `max(k, 2)` of them, input row `r` in slot
/// `r % slots`, unfiltered in order.
struct Unfiltered {
    channels: usize,
    /// Bytes of an input row (without its filter type byte).
    row_bytes: usize,
    buffer: Vec<u8>,
    slots: usize,
    /// The row above the first: all zero.
    zero: Vec<u8>,
    /// The last input row unfiltered.
    last: Option<usize>,
    /// How many rows were unfiltered.
    count: usize,
}

impl Unfiltered {
    fn new(scale: usize, row_bytes: usize, channels: usize) -> Result<Self, OutOfMemory> {
        let slots = scale.max(2);
        Ok(Self {
            channels,
            row_bytes,
            buffer: memory::filled(row_bytes * slots, 0)?,
            slots,
            zero: memory::filled(row_bytes, 0)?,
            last: None,
            count: 0,
        })
    }

    /// Unfilter input row `r`, `row` as stored (its filter type byte first),
    /// into its slot; the row above is the slot before (all zero for the
    /// first row).
    fn row_from(&mut self, r: usize, row: &[u8]) -> Result<(), CaptureError> {
        let (&filter, src) = row.split_first().ok_or(CaptureError::Data)?;
        let slot = r % self.slots;
        let (dst, prev) = if r == 0 {
            (&mut self.buffer[..self.row_bytes], self.zero.as_slice())
        } else {
            let above = (r - 1) % self.slots;
            slots_mut(&mut self.buffer, self.row_bytes, slot, above)
        };
        unfilter(filter, self.channels, src, prev, dst).map_err(|_| CaptureError::Data)?;
        self.last = Some(r);
        self.count += 1;
        Ok(())
    }

    /// Unfiltered input row `r`, while its slot holds it.
    fn row(&self, r: usize) -> &[u8] {
        let slot = r % self.slots;
        &self.buffer[slot * self.row_bytes..(slot + 1) * self.row_bytes]
    }
}

/// The input rows of a capture as they are taken, and the band of `k` of
/// them under each output row.
struct Band<'s> {
    /// `k`, the input rows per output row.
    scale: usize,
    store: &'s mut RowStore,
    /// Whether the rows are compared with the kept ones.
    trusted: bool,
    unfiltered: Unfiltered,
    /// Input rows taken.
    taken: usize,
    /// Whether the last row taken was proven unchanged.
    above_proven: bool,
    /// Opaque RGBA copies of the band's rows that are not (RGB, or not all
    /// opaque, once [`Band::put_over_black`] made them), one per row of the
    /// band; whether each row has one.
    converted: Vec<u8>,
    is_converted: [bool; MAX_SCALE],
}

/// The buffers a capture's band needs, had before the rows kept (which are
/// optional): the unfiltered rows and the converted rows.
struct BandBuffers {
    unfiltered: Unfiltered,
    converted: Vec<u8>,
}

impl BandBuffers {
    /// For `scale` input rows of `width` pixels of `channels` bytes a band.
    fn new(scale: usize, width: usize, channels: usize) -> Result<Self, OutOfMemory> {
        Ok(Self {
            unfiltered: Unfiltered::new(scale, width * channels, channels)?,
            converted: memory::filled(width * RGBA * scale, 0)?,
        })
    }
}

impl<'s> Band<'s> {
    fn new(scale: usize, buffers: BandBuffers, store: &'s mut RowStore, trusted: bool) -> Self {
        Self {
            scale,
            store,
            trusted,
            unfiltered: buffers.unfiltered,
            taken: 0,
            above_proven: false,
            converted: buffers.converted,
            is_converted: [false; MAX_SCALE],
        }
    }

    /// Bytes of an input row as stored (with its filter type byte).
    fn stride(&self) -> usize {
        self.unfiltered.row_bytes + 1
    }

    /// Take the next input row as stored (its filter type byte first) and
    /// unfilter it, nothing kept; never proven unchanged.
    fn take(&mut self, row: &[u8]) -> Result<bool, CaptureError> {
        self.unfiltered.row_from(self.taken, row)?;
        self.taken += 1;
        Ok(false)
    }

    /// Take the next input row as stored and keep it in place of the kept
    /// one; returns whether it is proven unchanged since the capture before.
    fn keep(&mut self, row: &[u8]) -> Result<bool, CaptureError> {
        let r = self.taken;
        let filter = *row.first().ok_or(CaptureError::Data)?;
        if filter > PAETH {
            return Err(CaptureError::Data);
        }
        let stride = self.stride();
        let same = if self.trusted {
            rows::keep(row, &mut self.store.stored[r * stride..(r + 1) * stride])
        } else {
            self.store.stored.extend_from_slice(row);
            false
        };
        let proven = same && (reads_no_row_above(filter) || r == 0 || self.above_proven);
        self.above_proven = proven;
        self.taken += 1;
        Ok(proven)
    }

    /// Unfilter the band's kept rows; when the row above the band was skipped
    /// and the band's first row reads it, first the rows above back to the
    /// nearest one that does not read the row above (or the first row), or to
    /// the row after the last one unfiltered, which is still held: the rows
    /// between were skipped, and none is unfiltered twice.
    fn unfilter_kept(&mut self) -> Result<(), CaptureError> {
        let stride = self.stride();
        let stored = &self.store.stored;
        let first = self.taken - self.scale;
        let mut from = first;
        if first > 0
            && !reads_no_row_above(stored[first * stride])
            && self.unfiltered.last != Some(first - 1)
        {
            from = first - 1;
            let held = self.unfiltered.last.map_or(0, |last| last + 1);
            while from > held && !reads_no_row_above(stored[from * stride]) {
                from -= 1;
            }
        }
        for r in from..self.taken {
            self.unfiltered
                .row_from(r, &stored[r * stride..(r + 1) * stride])?;
        }
        Ok(())
    }

    /// The unfiltered row `i` of the band.
    fn row(&self, i: usize) -> &[u8] {
        self.unfiltered.row(self.taken - self.scale + i)
    }

    /// Bytes of a row of the band as opaque RGBA.
    fn line_bytes(&self) -> usize {
        self.unfiltered.row_bytes / self.unfiltered.channels * RGBA
    }

    /// Write `out_row`, the band's output row: the box average of its rows,
    /// put over black first when not all opaque.
    fn average(&mut self, out_row: &mut [u8]) {
        self.is_converted = [false; MAX_SCALE];
        if self.unfiltered.channels != RGBA {
            let line_bytes = self.line_bytes();
            for i in 0..self.scale {
                let row = self.unfiltered.row(self.taken - self.scale + i);
                rows::expand_rgb(
                    row,
                    &mut self.converted[i * line_bytes..(i + 1) * line_bytes],
                );
                self.is_converted[i] = true;
            }
        }
        if !rows::box_row(&self.lines()[..self.scale], out_row) {
            self.put_over_black();
            rows::box_row(&self.lines()[..self.scale], out_row);
        }
    }

    /// Copy the band's RGBA rows that are not all opaque and put their
    /// pixels over black.
    fn put_over_black(&mut self) {
        let line_bytes = self.line_bytes();
        for i in 0..self.scale {
            if self.is_converted[i] || rows::opaque(self.row(i)) {
                continue;
            }
            let row = self.unfiltered.row(self.taken - self.scale + i);
            let line = &mut self.converted[i * line_bytes..(i + 1) * line_bytes];
            line.copy_from_slice(row);
            rows::row_over_black(line);
            self.is_converted[i] = true;
        }
    }

    /// The band's `k` rows, opaque RGBA, once all are taken (the rest of the
    /// array is empty).
    fn lines(&self) -> [&[u8]; MAX_SCALE] {
        let line_bytes = self.line_bytes();
        let mut lines: [&[u8]; MAX_SCALE] = [&[]; MAX_SCALE];
        for (i, line) in lines.iter_mut().enumerate().take(self.scale) {
            *line = if self.is_converted[i] {
                &self.converted[i * line_bytes..(i + 1) * line_bytes]
            } else {
                self.row(i)
            };
        }
        lines
    }
}

/// Slot `write` (mutable) and slot `read` of `buffer`, slots of `len` bytes;
/// `write` and `read` differ.
fn slots_mut(buffer: &mut [u8], len: usize, write: usize, read: usize) -> (&mut [u8], &[u8]) {
    let (low, high) = buffer.split_at_mut(write.max(read) * len);
    let (low, high) = (&mut low[write.min(read) * len..][..len], &mut high[..len]);
    if write < read {
        (low, high)
    } else {
        (high, low)
    }
}

#[cfg(test)]
mod png_tests;
#[cfg(test)]
mod skip_tests;
#[cfg(test)]
mod tests;
