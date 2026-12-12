//! The encoder core: one animated GIF, built a frame at a time while the
//! recording runs.
//!
//! - **Palettes without the future.** NeuQuant (`color_quant`) learns the
//!   global palette, 255 colours, from the first frame. Every later frame that
//!   changed is matched against it, and the fit is measured over the pixels
//!   the frame writes (the mean squared error per channel). When the fit is
//!   worse than [`LOCAL_PALETTE_MSE`], a palette made from those pixels alone
//!   is tried, and the frame carries it as its own (local) colour table if it
//!   fits them better. When they hold at most 255 distinct colours the
//!   palette is exactly those colours, so each is reproduced as it is; with
//!   more, NeuQuant learns it from a bounded sample of them: one pixel from
//!   each run of consecutive changed pixels (a stratum) at an offset that
//!   varies from stratum to stratum, so a periodic pattern cannot hide a
//!   colour behind the sampling step (see [`LOCAL_PALETTE_SAMPLES`]). Index
//!   255 is the transparent index in every table, and each learned palette
//!   has its own colour cache.
//! - **Only what changed is written.** Every frame after the first is the
//!   bounding rectangle of the pixels that differ from the frame before it
//!   (a sub-frame at that offset, disposal "keep"), and inside it a pixel
//!   that did not change is transparent, so the frame before shows through.
//! - **Delays are capture times.** Each frame comes with the time it was
//!   captured (hundredths of a second on the recording's clock). A frame is
//!   shown until the next frame that changed something was captured, so an
//!   unchanged frame adds its time to the frame before it instead of being
//!   written; each frame given counts for at least [`MIN_DELAY_CS`]. The
//!   last frame is held back (it is "pending") until that is known.
//! - **A delay past what one GIF frame holds (65,535 hundredths of a second)
//!   continues in more frames.** Each is a 1 × 1 fully transparent pixel at the
//!   top left that carries the rest of the delay, so a still page keeps its
//!   whole duration however long it lasts. The last of them is never shorter
//!   than [`MIN_DELAY_CS`] (browsers show a shorter delay as 1/10 s): the
//!   frame before it gives it the difference.
//! - **A size limit.** A frame that would take the finished GIF past the
//!   stream's `max_bytes` is refused and changes nothing
//!   ([`StreamError::Full`]); so is an unchanged frame whose time would
//!   lengthen the pending delay, and a [`GifStream::finish`] whose ending
//!   would, past it.
//! - **Finishing leaves the stream open.** [`GifStream::finish`] writes the
//!   GIF as it would be if the recording ended at a given time; the next frame
//!   or finish takes that ending back off first. It also says how long that
//!   GIF plays ([`GifStream::finished_delay`]): the sum of every delay in it,
//!   which is the end time less the first frame's time unless a frame was
//!   given its shortest delay.
//! - The GIF loops forever.

use color_quant::NeuQuant;
use gif::{DisposalMethod, Encoder, Frame, Repeat};
use std::borrow::Cow;

/// Colours NeuQuant learns; the index after the last is the transparent one.
const PALETTE_COLORS: usize = 255;

/// The palette index of a pixel that is unchanged from the frame before.
pub const TRANSPARENT_INDEX: u8 = 255;

/// Bytes of a full 256-entry GIF colour table.
const COLOR_TABLE_BYTES: usize = 256 * 3;

/// log2 of the number of slots in the colour → index cache.
const CACHE_BITS: u32 = 12;

const RGBA: usize = 4;

/// The shortest time a frame given to the stream counts for, in hundredths of
/// a second: browsers show shorter GIF delays as 1/10 s.
pub const MIN_DELAY_CS: u32 = 2;

/// A changed frame whose written pixels the global palette matches with a mean
/// squared error per colour channel above this (an RMS error of 6 levels)
/// tries a palette of its own. Measured on the test page (`pageFrame` in
/// `tests/helpers/gif-wasm.ts`) at 64 × 40, 320 × 200 and 1028 × 619 pixels:
/// a later frame in the page's own colours fits at 0.1 to 30 at quality 1 and
/// 10 (up to 40 at quality 30), and the frame that adds a two-colour panel the
/// first frame lacks at 42 to 2,100 (the panel is diluted by the rest of the
/// changed rectangle on the larger pages).
pub const LOCAL_PALETTE_MSE: f64 = 36.0;

/// The most pixels a local palette learns from (NeuQuant's learning steps,
/// one per pixel it samples): it is given every changed pixel of a smaller
/// change, and a stratified sample of a larger one (one pixel per stratum of
/// consecutive changed pixels, [`stratified_sample`]), so that after its
/// sampling factor it samples at most this many. Learning costs in proportion to the
/// pixels sampled, so the cap keeps the palette of a frame that changed
/// everywhere (a scroll) to 65,536 steps at every quality. Measured on a
/// scrolling page in new colours at 2056 × 1238, quality 10: the GIF's mean
/// error per channel is 3.3 with this cap (a palette sampled over 8 frames of
/// the whole recording: 3.7); a quarter of it gave 4.2, and most of its
/// palettes fitted worse than the global one.
pub const LOCAL_PALETTE_SAMPLES: usize = 1 << 16;

/// The GIF trailer byte.
const TRAILER: u8 = 0x3B;

/// Bytes of a graphic control extension (written before every frame).
const CONTROL_EXTENSION_BYTES: usize = 8;

/// Bytes of an image descriptor.
const IMAGE_DESCRIPTOR_BYTES: usize = 10;

/// How many continuation frames the size check keeps room for beyond the
/// pending frame's present delay. The recorder clamps every frame and end time
/// to its 20-minute duration cap (120,000 hundredths of a second), so a pending
/// frame's delay needs at most one continuation frame; the reserve is two, and
/// a fold or finish that would pass the limit is refused, never written.
const RESERVED_CONTINUATIONS: usize = 2;

/// Why a call was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum StreamError {
    /// The pixels are not `width × height` RGBA.
    WrongLength,
    /// `finish` with no frame added.
    NoFrames,
    /// The frame, or the delay or ending it asks for, would take the finished
    /// GIF past the size limit; nothing changed.
    Full,
    /// The GIF writer failed.
    Encoding,
}

impl From<gif::EncodingError> for StreamError {
    fn from(_: gif::EncodingError) -> Self {
        StreamError::Encoding
    }
}

/// A rectangle of pixels: left, top, width, height.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub left: usize,
    pub top: usize,
    pub width: usize,
    pub height: usize,
}

/// A learned palette with a direct-mapped cache in front of NeuQuant's
/// nearest-colour search (a page has few distinct colours, and a screenshot is
/// long runs of one, so most look-ups hit it). The cache never changes the
/// answer, and belongs to this palette alone. A one-entry "previous pixel"
/// check ahead of it measured no faster.
struct Palette {
    quant: NeuQuant,
    colors: Vec<[u8; 3]>,
    cache: Vec<Option<(u32, u8)>>,
}

/// What a frame's pixels are matched against: a palette and its GIF colour table.
trait Quantize {
    /// The index of `pixel` and the squared error of its colour in this palette.
    fn match_pixel(&mut self, pixel: &[u8; RGBA]) -> (u8, u64);

    /// The GIF colour table: the palette's colours, padded to 256 entries.
    fn color_table(&self) -> Vec<u8>;
}

/// The squared error between the colour of `pixel` and `color`, summed over the
/// three channels.
fn squared_error(pixel: &[u8; RGBA], color: [u8; 3]) -> u64 {
    (0..3)
        .map(|c| u64::from(pixel[c].abs_diff(color[c])).pow(2))
        .sum()
}

impl Quantize for Palette {
    fn match_pixel(&mut self, pixel: &[u8; RGBA]) -> (u8, u64) {
        let index = self.index_of(pixel);
        (index, squared_error(pixel, self.colors[usize::from(index)]))
    }

    fn color_table(&self) -> Vec<u8> {
        let mut table = self.quant.color_map_rgb();
        table.resize(COLOR_TABLE_BYTES, 0);
        table
    }
}

/// log2 of the number of slots in a [`ColourSet`]'s table: at least four times
/// the most colours it holds, so a probe always meets an empty slot.
const SET_BITS: u32 = 10;

/// The distinct colours of some pixels, at most [`PALETTE_COLORS`] of them, in
/// the order first seen, found again by hash.
struct ColourSet {
    /// Open-addressed table of (packed colour, index).
    slots: Vec<Option<(u32, u8)>>,
    colors: Vec<[u8; 3]>,
}

impl ColourSet {
    fn new() -> Self {
        ColourSet {
            slots: vec![None; 1 << SET_BITS],
            colors: Vec::new(),
        }
    }

    /// The slot holding `key`, or the empty slot where it belongs.
    fn slot_of(&self, key: u32) -> usize {
        let mask = self.slots.len() - 1;
        let mut slot = (key.wrapping_mul(0x9E37_79B1) >> (32 - SET_BITS)) as usize;
        while self.slots[slot].is_some_and(|(held, _)| held != key) {
            slot = (slot + 1) & mask;
        }
        slot
    }

    fn key(color: [u8; 3]) -> u32 {
        u32::from_le_bytes([color[0], color[1], color[2], 0])
    }

    /// The index of `color`, if it is in the set.
    fn index_of(&self, color: [u8; 3]) -> Option<u8> {
        let key = Self::key(color);
        self.slots[self.slot_of(key)].map(|(_, index)| index)
    }

    /// The index of `color`, adding it if it is new; `None` when it is new and
    /// the set holds [`PALETTE_COLORS`] already.
    fn insert(&mut self, color: [u8; 3]) -> Option<u8> {
        let key = Self::key(color);
        let slot = self.slot_of(key);
        if let Some((_, index)) = self.slots[slot] {
            return Some(index);
        }
        if self.colors.len() >= PALETTE_COLORS {
            return None;
        }
        let index = u8::try_from(self.colors.len()).ok()?;
        self.slots[slot] = Some((key, index));
        self.colors.push(color);
        Some(index)
    }
}

/// A palette of exactly the colours of a [`ColourSet`]: every pixel written
/// with it has the colour it had, so its error is zero.
struct ExactPalette(ColourSet);

impl Quantize for ExactPalette {
    fn match_pixel(&mut self, pixel: &[u8; RGBA]) -> (u8, u64) {
        let color = [pixel[0], pixel[1], pixel[2]];
        // Every pixel written was added to the set; index 0 is only the answer
        // for one that was not.
        let index = self.0.index_of(color).unwrap_or(0);
        (
            index,
            squared_error(pixel, self.0.colors[usize::from(index)]),
        )
    }

    fn color_table(&self) -> Vec<u8> {
        let mut table: Vec<u8> = self.0.colors.iter().flatten().copied().collect();
        table.resize(COLOR_TABLE_BYTES, 0);
        table
    }
}

impl Palette {
    fn learn(speed: i32, pixels: &[u8]) -> Self {
        let quant = NeuQuant::new(speed, PALETTE_COLORS, pixels);
        let colors = quant.color_map_rgb().as_chunks::<3>().0.to_vec();
        Palette {
            quant,
            colors,
            cache: vec![None; 1 << CACHE_BITS],
        }
    }

    fn index_of(&mut self, pixel: &[u8; RGBA]) -> u8 {
        let key = u32::from_le_bytes(*pixel);
        let slot = (key.wrapping_mul(0x9E37_79B1) >> (32 - CACHE_BITS)) as usize;
        if let Some((cached, index)) = self.cache[slot] {
            if cached == key {
                return index;
            }
        }
        // NeuQuant was built with PALETTE_COLORS (255) entries, so its index fits a u8.
        let index = self.quant.index_of(pixel.as_slice()) as u8;
        self.cache[slot] = Some((key, index));
        index
    }
}

/// The bounding rectangle of the pixels that differ between two RGBA images of
/// `width × height`, or `None` when they are identical.
pub fn changed_rect(current: &[u8], previous: &[u8], width: usize, height: usize) -> Option<Rect> {
    let stride = width * RGBA;
    let same_row =
        |y: usize| current[y * stride..(y + 1) * stride] == previous[y * stride..(y + 1) * stride];
    let top = (0..height).find(|&y| !same_row(y))?;
    let bottom = (top..height).rev().find(|&y| !same_row(y)).unwrap_or(top);
    // Leftmost and rightmost changed columns so far; each row only searches
    // the columns that could widen them.
    let mut left = width;
    let mut right: Option<usize> = None;
    for y in top..=bottom {
        let a = &current[y * stride..(y + 1) * stride];
        let b = &previous[y * stride..(y + 1) * stride];
        if a == b {
            continue;
        }
        let same = |x: usize| a[x * RGBA..(x + 1) * RGBA] == b[x * RGBA..(x + 1) * RGBA];
        if let Some(first) = (0..left).find(|&x| !same(x)) {
            left = first;
        }
        let from = right.map_or(0, |r| r + 1);
        if let Some(last) = (from..width).rev().find(|&x| !same(x)) {
            right = Some(last);
        }
    }
    // `top` differs, so some column of it did: `right` is set.
    let right = right.unwrap_or(left);
    Some(Rect {
        left,
        top,
        width: right - left + 1,
        height: bottom - top + 1,
    })
}

/// The bytes of row `y` of `rect` in an RGBA image `width` pixels wide.
fn row_span(width: usize, rect: Rect, y: usize) -> std::ops::Range<usize> {
    let start = (y * width + rect.left) * RGBA;
    start..start + rect.width * RGBA
}

/// Take the next frame's share off `remaining`: at most `u16::MAX`, the longest
/// delay one GIF frame holds (hundredths of a second), and shortened when what
/// would be left is less than [`MIN_DELAY_CS`] so that the last frame is not.
fn take_delay(remaining: &mut u32) -> u16 {
    let most = u32::from(u16::MAX);
    let mut share = (*remaining).min(most);
    let rest = *remaining - share;
    if (1..MIN_DELAY_CS).contains(&rest) {
        share -= MIN_DELAY_CS - rest;
    }
    *remaining -= share;
    u16::try_from(share).unwrap_or(u16::MAX)
}

/// How many continuation frames a frame shown for `delay` needs after itself:
/// as many as [`write_frame`] writes.
fn continuations(delay: u32) -> usize {
    (delay.saturating_sub(1) / u32::from(u16::MAX)) as usize
}

/// The time between two capture times, as a frame's delay: at least
/// [`MIN_DELAY_CS`].
fn gap(from: u32, to: u32) -> u32 {
    to.saturating_sub(from).max(MIN_DELAY_CS)
}

/// One pixel from each stratum of `stride` consecutive `pixels` (the last
/// stratum may be shorter, and then may give none), as RGBA bytes. The pixel
/// sits at an offset in its stratum that varies from stratum to stratum
/// ([`stratum_offset`]), so a periodic pattern cannot line up with the stride
/// and leave a phase of itself unsampled. `stride` is at least 1.
fn stratified_sample<'a>(pixels: impl Iterator<Item = &'a [u8; RGBA]>, stride: usize) -> Vec<u8> {
    let mut sample = Vec::new();
    let (mut stratum, mut within) = (0, 0);
    let mut target = stratum_offset(stratum, stride);
    for pixel in pixels {
        if within == target {
            sample.extend_from_slice(pixel);
        }
        within += 1;
        if within == stride {
            (stratum, within) = (stratum + 1, 0);
            target = stratum_offset(stratum, stride);
        }
    }
    sample
}

/// Where in stratum number `stratum` of `stride` pixels its sample is taken: a
/// multiplicative hash of the stratum number, below `stride`.
fn stratum_offset(stratum: usize, stride: usize) -> usize {
    let mixed = (stratum as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 32;
    (mixed % stride as u64) as usize
}

/// A frame that changes nothing and only holds the picture on screen: one
/// transparent pixel at the top left, LZW-encoded.
fn continuation_frame(delay: u16) -> Frame<'static> {
    let mut frame = Frame {
        left: 0,
        top: 0,
        width: 1,
        height: 1,
        buffer: Cow::Owned(vec![TRANSPARENT_INDEX]),
        transparent: Some(TRANSPARENT_INDEX),
        delay,
        dispose: DisposalMethod::Keep,
        ..Frame::default()
    };
    frame.make_lzw_pre_encoded();
    frame
}

/// The bytes an LZW-encoded `frame` takes in the GIF: its control extension,
/// image descriptor, local colour table and image data in sub-blocks of at most
/// 255 bytes with a terminator.
pub fn frame_block_len(frame: &Frame<'_>) -> usize {
    let data = frame.buffer.len().saturating_sub(1);
    CONTROL_EXTENSION_BYTES
        + IMAGE_DESCRIPTOR_BYTES
        + frame.palette.as_ref().map_or(0, Vec::len)
        + 1
        + data
        + data.div_ceil(0xFF)
        + 1
}

/// A sub-frame's palette indices, and the squared error of their colours
/// summed over the pixels written (the transparent ones are not).
struct Indexed {
    indices: Vec<u8>,
    error: u64,
    written: usize,
}

impl Indexed {
    /// The mean squared error per colour channel over the pixels written.
    fn mse(&self) -> f64 {
        if self.written == 0 {
            return 0.0;
        }
        self.error as f64 / (self.written * 3) as f64
    }
}

/// What the encoder did with the frames given so far.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    /// Frames identical to the frame before, folded into its delay.
    pub folded: u32,
    /// Frames written with a colour table of their own.
    pub local_palettes: u32,
}

/// An animated GIF being encoded. See the module documentation.
pub struct GifStream {
    width: usize,
    height: usize,
    speed: i32,
    max_bytes: usize,
    global: Option<Palette>,
    encoder: Option<Encoder<Vec<u8>>>,
    /// The picture as the frames given so far leave it (RGBA).
    previous: Vec<u8>,
    /// The last frame that changed something, LZW-encoded, held back until
    /// its delay is known.
    pending: Option<Frame<'static>>,
    /// How long the pending frame has been shown up to `last_at`.
    pending_delay: u32,
    /// The capture time of the last frame given.
    last_at: u32,
    /// The delays of the frames written so far (not counting an ending
    /// [`GifStream::finish`] wrote), summed: how long they play.
    played: u32,
    /// How long the GIF [`GifStream::finish`] last wrote plays.
    finished_delay: u32,
    /// Where the ending [`GifStream::finish`] last wrote begins.
    tail: Option<usize>,
    continuation_len: usize,
    stats: Stats,
}

impl GifStream {
    /// A GIF of `width × height` whose palettes NeuQuant learns with sampling
    /// factor `speed` (1 best and slowest, 30 fastest), and which never grows
    /// past `max_bytes` when finished.
    pub fn new(width: u16, height: u16, speed: i32, max_bytes: usize) -> Self {
        GifStream {
            width: usize::from(width),
            height: usize::from(height),
            speed: speed.clamp(1, 30),
            max_bytes,
            global: None,
            encoder: None,
            previous: Vec::new(),
            pending: None,
            pending_delay: 0,
            last_at: 0,
            played: 0,
            finished_delay: 0,
            tail: None,
            continuation_len: frame_block_len(&continuation_frame(0)),
            stats: Stats::default(),
        }
    }

    fn frame_bytes(&self) -> usize {
        self.width * self.height * RGBA
    }

    /// What the encoder did with the frames given so far.
    pub fn stats(&self) -> Stats {
        self.stats
    }

    /// Add a frame of RGBA pixels captured at `at` (hundredths of a second on
    /// the recording's clock). Refused with [`StreamError::Full`], changing
    /// nothing, when it, or the delay it adds to the pending frame, would take
    /// the finished GIF past the size limit.
    pub fn add_frame(&mut self, rgba: &[u8], at: u32) -> Result<(), StreamError> {
        if rgba.len() != self.frame_bytes() {
            return Err(StreamError::WrongLength);
        }
        self.retract_tail();
        if self.encoder.is_none() {
            return self.start(rgba, at);
        }
        let shown = self.pending_delay.saturating_add(gap(self.last_at, at));
        let Some(rect) = changed_rect(rgba, &self.previous, self.width, self.height) else {
            if self.written() + self.pending_len(shown) + self.reserve() > self.max_bytes {
                return Err(StreamError::Full);
            }
            self.pending_delay = shown;
            self.last_at = at;
            self.stats.folded += 1;
            return Ok(());
        };
        let frame = self.sub_frame(rgba, rect);
        let finished =
            self.written() + self.pending_len(shown) + frame_block_len(&frame) + self.reserve();
        if finished > self.max_bytes {
            return Err(StreamError::Full);
        }
        self.write_pending(shown)?;
        if frame.palette.is_some() {
            self.stats.local_palettes += 1;
        }
        self.pending = Some(frame);
        self.pending_delay = 0;
        self.last_at = at;
        for y in rect.top..rect.top + rect.height {
            let span = row_span(self.width, rect, y);
            self.previous[span.clone()].copy_from_slice(&rgba[span]);
        }
        Ok(())
    }

    /// The GIF as it would be if the recording ended at `end` (the last frame
    /// is shown until then): its bytes, valid until the next call. The stream
    /// stays open. Refused with [`StreamError::Full`], changing nothing, when
    /// that GIF would pass the size limit.
    pub fn finish(&mut self, end: u32) -> Result<&[u8], StreamError> {
        self.retract_tail();
        let shown = self.pending_delay.saturating_add(gap(self.last_at, end));
        if self.encoder.is_some() && self.written() + self.pending_len(shown) + 1 > self.max_bytes {
            return Err(StreamError::Full);
        }
        let Some(encoder) = self.encoder.as_mut() else {
            return Err(StreamError::NoFrames);
        };
        let mark = encoder.get_ref().len();
        let mut delay = self.played;
        if let Some(frame) = self.pending.as_mut() {
            write_frame(encoder, frame, shown)?;
            delay = delay.saturating_add(shown);
        }
        encoder.get_mut().push(TRAILER);
        self.tail = Some(mark);
        self.finished_delay = delay;
        Ok(encoder.get_ref().as_slice())
    }

    /// How long the GIF [`GifStream::finish`] last wrote plays: the sum of its
    /// delays, in hundredths of a second (saturating). `None` unless `finish`
    /// was the last call that changed the stream.
    pub fn finished_delay(&self) -> Option<u32> {
        self.tail.map(|_| self.finished_delay)
    }

    /// The size of the GIF finished just after the last frame given (0 before
    /// the first).
    pub fn finished_len(&self) -> usize {
        if self.encoder.is_none() {
            return 0;
        }
        self.written() + self.pending_len(self.pending_delay + MIN_DELAY_CS) + 1
    }

    /// Learn the global palette, write the header and hold the first frame.
    fn start(&mut self, rgba: &[u8], at: u32) -> Result<(), StreamError> {
        let palette = Palette::learn(self.speed, rgba);
        let mut encoder = Encoder::new(
            Vec::new(),
            self.width as u16,
            self.height as u16,
            &palette.color_table(),
        )?;
        encoder.set_repeat(Repeat::Infinite)?;
        self.global = Some(palette);
        let all = Rect {
            left: 0,
            top: 0,
            width: self.width,
            height: self.height,
        };
        let frame = self.sub_frame(rgba, all);
        let finished = encoder.get_ref().len() + frame_block_len(&frame) + self.reserve();
        if finished > self.max_bytes {
            self.global = None;
            return Err(StreamError::Full);
        }
        self.encoder = Some(encoder);
        self.pending = Some(frame);
        self.pending_delay = 0;
        self.last_at = at;
        self.previous = rgba.to_vec();
        Ok(())
    }

    /// The bytes [`GifStream::finish`] last wrote, until the next call.
    pub fn finish_bytes(&self) -> Option<&[u8]> {
        self.tail?;
        self.encoder.as_ref().map(|e| e.get_ref().as_slice())
    }

    /// Bytes written so far, not counting an ending [`GifStream::finish`] wrote.
    fn written(&self) -> usize {
        self.tail
            .unwrap_or_else(|| self.encoder.as_ref().map_or(0, |e| e.get_ref().len()))
    }

    /// The bytes the pending frame takes when written with `delay`, its
    /// continuation frames included.
    fn pending_len(&self, delay: u32) -> usize {
        self.pending.as_ref().map_or(0, |frame| {
            frame_block_len(frame) + continuations(delay) * self.continuation_len
        })
    }

    /// Room kept for the trailer and the pending frame's continuation frames.
    fn reserve(&self) -> usize {
        1 + RESERVED_CONTINUATIONS * self.continuation_len
    }

    /// Take off the ending [`GifStream::finish`] wrote.
    fn retract_tail(&mut self) {
        if let (Some(mark), Some(encoder)) = (self.tail.take(), self.encoder.as_mut()) {
            encoder.get_mut().truncate(mark);
        }
    }

    /// Index the pixels of `rect` with `palette`; once there is a frame before
    /// it, a pixel unchanged from that frame is transparent.
    fn index_rect(&self, palette: &mut impl Quantize, rgba: &[u8], rect: Rect) -> Indexed {
        let first = self.previous.is_empty();
        let mut out = Indexed {
            indices: Vec::with_capacity(rect.width * rect.height),
            error: 0,
            written: 0,
        };
        for y in rect.top..rect.top + rect.height {
            let span = row_span(self.width, rect, y);
            let row = rgba[span.clone()].as_chunks::<RGBA>().0;
            let before = if first {
                None
            } else {
                Some(self.previous[span].as_chunks::<RGBA>().0)
            };
            for (x, pixel) in row.iter().enumerate() {
                if before.is_some_and(|old| old[x] == *pixel) {
                    out.indices.push(TRANSPARENT_INDEX);
                    continue;
                }
                let (index, error) = palette.match_pixel(pixel);
                out.indices.push(index);
                out.error += error;
                out.written += 1;
            }
        }
        out
    }

    /// The pixels of `rect` that differ from the frame before, in scan order.
    fn changed_pixels<'a>(
        &'a self,
        rgba: &'a [u8],
        rect: Rect,
    ) -> impl Iterator<Item = &'a [u8; RGBA]> {
        (rect.top..rect.top + rect.height).flat_map(move |y| {
            let span = row_span(self.width, rect, y);
            let row = rgba[span.clone()].as_chunks::<RGBA>().0;
            let before = self.previous[span].as_chunks::<RGBA>().0;
            row.iter()
                .zip(before)
                .filter(|(pixel, old)| pixel != old)
                .map(|(pixel, _)| pixel)
        })
    }

    /// The colours of the changed pixels of `rect` when there are at most
    /// [`PALETTE_COLORS`] of them, else `None` (found at the first colour past
    /// that, so the cost is bounded by the changed pixels).
    fn changed_colours(&self, rgba: &[u8], rect: Rect) -> Option<ColourSet> {
        let mut set = ColourSet::new();
        let mut last = None;
        for pixel in self.changed_pixels(rgba, rect) {
            let color = [pixel[0], pixel[1], pixel[2]];
            if last != Some(color) {
                set.insert(color)?;
                last = Some(color);
            }
        }
        Some(set)
    }

    /// `rect` indexed in a palette made from its changed pixels alone, with that
    /// palette's colour table: exactly their colours when they are at most
    /// [`PALETTE_COLORS`], else learned from a stratified sample of at most
    /// [`LOCAL_PALETTE_SAMPLES`] × `speed` of them. `written` is how many there
    /// are.
    fn index_locally(&self, rgba: &[u8], rect: Rect, written: usize) -> (Indexed, Vec<u8>) {
        if let Some(set) = self.changed_colours(rgba, rect) {
            let mut exact = ExactPalette(set);
            return (self.index_rect(&mut exact, rgba, rect), exact.color_table());
        }
        let sampled = LOCAL_PALETTE_SAMPLES * self.speed.unsigned_abs() as usize;
        let stride = written.div_ceil(sampled).max(1);
        let sample = stratified_sample(self.changed_pixels(rgba, rect), stride);
        let mut local = Palette::learn(self.speed, &sample);
        (self.index_rect(&mut local, rgba, rect), local.color_table())
    }

    /// The pixels of `rect` as an LZW-encoded frame: indices in the global
    /// palette, or, for a later frame the global palette fits poorly, in a
    /// palette of its own when that fits better. The delay is set when the
    /// frame is written.
    fn sub_frame(&mut self, rgba: &[u8], rect: Rect) -> Frame<'static> {
        let mut global = self
            .global
            .take()
            .expect("the palette is learned before any frame");
        let mut indexed = self.index_rect(&mut global, rgba, rect);
        self.global = Some(global);
        let first = self.previous.is_empty();
        let mut palette = None;
        if !first && indexed.mse() > LOCAL_PALETTE_MSE {
            let (own, table) = self.index_locally(rgba, rect, indexed.written);
            if own.error < indexed.error {
                indexed = own;
                palette = Some(table);
            }
        }
        let mut frame = Frame {
            left: rect.left as u16,
            top: rect.top as u16,
            width: rect.width as u16,
            height: rect.height as u16,
            buffer: Cow::Owned(indexed.indices),
            palette,
            transparent: if first { None } else { Some(TRANSPARENT_INDEX) },
            dispose: DisposalMethod::Keep,
            ..Frame::default()
        };
        frame.make_lzw_pre_encoded();
        frame
    }

    /// Write the pending frame, shown for `delay`, with its continuation frames.
    fn write_pending(&mut self, delay: u32) -> Result<(), StreamError> {
        if let (Some(mut frame), Some(encoder)) = (self.pending.take(), self.encoder.as_mut()) {
            write_frame(encoder, &mut frame, delay)?;
            self.played = self.played.saturating_add(delay);
        }
        Ok(())
    }
}

/// Write the LZW-encoded `frame` shown for `delay` hundredths of a second, then
/// as many continuation frames as the rest of the delay needs.
fn write_frame(
    encoder: &mut Encoder<Vec<u8>>,
    frame: &mut Frame<'static>,
    delay: u32,
) -> Result<(), StreamError> {
    let mut remaining = delay;
    frame.delay = take_delay(&mut remaining);
    encoder.write_lzw_pre_encoded_frame(frame)?;
    while remaining > 0 {
        encoder.write_lzw_pre_encoded_frame(&continuation_frame(take_delay(&mut remaining)))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
