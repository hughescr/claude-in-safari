//! The encoder core: one animated GIF, built a frame at a time.
//!
//! - **One global palette.** NeuQuant (`color_quant`) learns 255 colours from
//!   the palette sample (pixels taken from frames handed to
//!   [`GifStream::add_sample`] before the first frame), or from the first
//!   frame when no sample was given. Index 255 is the transparent index.
//! - **Only what changed is written.** Every frame after the first is the
//!   bounding rectangle of the pixels that differ from the frame before it
//!   (a sub-frame at that offset, disposal "keep"), and inside it a pixel
//!   that did not change is transparent, so the frame before shows through.
//! - **An unchanged frame adds its delay to the frame before it** instead of
//!   being written.
//! - **A delay past what one GIF frame holds (65,535 hundredths of a second)
//!   continues in more frames.** Each is a 1 × 1 fully transparent pixel at the
//!   top left that carries the rest of the delay, so a still page keeps its
//!   whole duration however long it lasts.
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

/// Why a call was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum StreamError {
    /// The pixels are not `width × height` RGBA.
    WrongLength,
    /// A palette sample after the first frame.
    SampleAfterFrames,
    /// `finish` with no frame added.
    NoFrames,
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

/// The learned palette with a direct-mapped cache in front of NeuQuant's
/// nearest-colour search (a page has few distinct colours, and a screenshot is
/// long runs of one, so most look-ups hit it). The cache never changes the
/// answer. A one-entry "previous pixel" check ahead of it measured no faster.
struct Palette {
    quant: NeuQuant,
    cache: Vec<Option<(u32, u8)>>,
}

impl Palette {
    fn learn(speed: i32, pixels: &[u8]) -> Self {
        Palette {
            quant: NeuQuant::new(speed, PALETTE_COLORS, pixels),
            cache: vec![None; 1 << CACHE_BITS],
        }
    }

    /// The GIF colour table: the learned colours, padded to 256 entries.
    fn color_table(&self) -> Vec<u8> {
        let mut table = self.quant.color_map_rgb();
        table.resize(COLOR_TABLE_BYTES, 0);
        table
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
/// delay one GIF frame holds (hundredths of a second).
fn take_delay(remaining: &mut u32) -> u16 {
    let share = u16::try_from(*remaining).unwrap_or(u16::MAX);
    *remaining -= u32::from(share);
    share
}

/// A frame that changes nothing and only holds the picture on screen: one
/// transparent pixel at the top left.
fn continuation_frame(delay: u16) -> Frame<'static> {
    Frame {
        left: 0,
        top: 0,
        width: 1,
        height: 1,
        buffer: Cow::Owned(vec![TRANSPARENT_INDEX]),
        transparent: Some(TRANSPARENT_INDEX),
        delay,
        dispose: DisposalMethod::Keep,
        ..Frame::default()
    }
}

fn gcd(mut a: usize, mut b: usize) -> usize {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

/// The pixel step a palette sample takes through each of `sample_frames`
/// frames of `width` pixels a row, so the whole sample holds about one frame's
/// pixels: `sample_frames`, raised until it shares no factor with `width` (a
/// step that divides the row length would sample the same columns on every
/// row).
pub fn sample_stride(sample_frames: usize, width: usize) -> usize {
    let mut stride = sample_frames.max(1);
    while stride > 1 && gcd(stride, width) != 1 {
        stride += 1;
    }
    stride
}

/// An animated GIF being encoded. See the module documentation.
pub struct GifStream {
    width: usize,
    height: usize,
    speed: i32,
    sample_stride: usize,
    sample: Vec<u8>,
    palette: Option<Palette>,
    encoder: Option<Encoder<Vec<u8>>>,
    previous: Vec<u8>,
    /// The frame held back for a possible delay extension, and the delay it
    /// is to be shown for in all (hundredths of a second; its own `delay`
    /// field is not used until it is written).
    pending: Option<Frame<'static>>,
    pending_delay: u32,
}

impl GifStream {
    /// A GIF of `width × height` whose palette NeuQuant learns with sampling
    /// factor `speed` (1 best and slowest, 30 fastest), from a sample of
    /// `sample_frames` frames (0: from the first frame).
    pub fn new(width: u16, height: u16, speed: i32, sample_frames: usize) -> Self {
        GifStream {
            width: usize::from(width),
            height: usize::from(height),
            speed: speed.clamp(1, 30),
            sample_stride: sample_stride(sample_frames, usize::from(width)),
            sample: Vec::new(),
            palette: None,
            encoder: None,
            previous: Vec::new(),
            pending: None,
            pending_delay: 0,
        }
    }

    fn frame_bytes(&self) -> usize {
        self.width * self.height * RGBA
    }

    /// Add every `sample_stride`-th pixel of `rgba` to the palette sample.
    pub fn add_sample(&mut self, rgba: &[u8]) -> Result<(), StreamError> {
        if rgba.len() != self.frame_bytes() {
            return Err(StreamError::WrongLength);
        }
        if self.encoder.is_some() {
            return Err(StreamError::SampleAfterFrames);
        }
        let pixels = rgba.as_chunks::<RGBA>().0;
        for pixel in pixels.iter().step_by(self.sample_stride) {
            self.sample.extend_from_slice(pixel);
        }
        Ok(())
    }

    /// Add a frame of RGBA pixels, shown for `delay` hundredths of a second
    /// (any number: past 65,535 the rest continues in more frames).
    pub fn add_frame(&mut self, rgba: &[u8], delay: u32) -> Result<(), StreamError> {
        if rgba.len() != self.frame_bytes() {
            return Err(StreamError::WrongLength);
        }
        if self.encoder.is_none() {
            return self.start(rgba, delay);
        }
        let Some(rect) = changed_rect(rgba, &self.previous, self.width, self.height) else {
            self.pending_delay = self.pending_delay.saturating_add(delay);
            return Ok(());
        };
        self.flush()?;
        let frame = self.sub_frame(rgba, rect);
        for y in rect.top..rect.top + rect.height {
            let span = row_span(self.width, rect, y);
            self.previous[span.clone()].copy_from_slice(&rgba[span]);
        }
        self.pending = Some(frame);
        self.pending_delay = delay;
        Ok(())
    }

    /// The GIF's bytes.
    pub fn finish(mut self) -> Result<Vec<u8>, StreamError> {
        self.flush()?;
        let encoder = self.encoder.take().ok_or(StreamError::NoFrames)?;
        Ok(encoder.into_inner()?)
    }

    /// Learn the palette, write the header and hold the first frame.
    fn start(&mut self, rgba: &[u8], delay: u32) -> Result<(), StreamError> {
        let sample = std::mem::take(&mut self.sample);
        let palette = Palette::learn(self.speed, if sample.is_empty() { rgba } else { &sample });
        let mut encoder = Encoder::new(
            Vec::new(),
            self.width as u16,
            self.height as u16,
            &palette.color_table(),
        )?;
        encoder.set_repeat(Repeat::Infinite)?;
        self.encoder = Some(encoder);
        self.palette = Some(palette);
        let all = Rect {
            left: 0,
            top: 0,
            width: self.width,
            height: self.height,
        };
        self.pending = Some(self.sub_frame(rgba, all));
        self.pending_delay = delay;
        self.previous = rgba.to_vec();
        Ok(())
    }

    /// The pixels of `rect` as palette indices; once there is a frame before
    /// it, a pixel unchanged from that frame is transparent. The delay is set
    /// when the frame is written ([`Self::flush`]).
    fn sub_frame(&mut self, rgba: &[u8], rect: Rect) -> Frame<'static> {
        let first = self.previous.is_empty();
        let palette = self
            .palette
            .as_mut()
            .expect("the palette is learned before any frame");
        let mut indices = Vec::with_capacity(rect.width * rect.height);
        for y in rect.top..rect.top + rect.height {
            let span = row_span(self.width, rect, y);
            let row = rgba[span.clone()].as_chunks::<RGBA>().0;
            if first {
                indices.extend(row.iter().map(|pixel| palette.index_of(pixel)));
                continue;
            }
            let before = self.previous[span].as_chunks::<RGBA>().0;
            indices.extend(row.iter().zip(before).map(|(pixel, old)| {
                if pixel == old {
                    TRANSPARENT_INDEX
                } else {
                    palette.index_of(pixel)
                }
            }));
        }
        Frame {
            left: rect.left as u16,
            top: rect.top as u16,
            width: rect.width as u16,
            height: rect.height as u16,
            buffer: Cow::Owned(indices),
            transparent: if first { None } else { Some(TRANSPARENT_INDEX) },
            dispose: DisposalMethod::Keep,
            ..Frame::default()
        }
    }

    /// Write the frame held back for a possible delay extension, then as many
    /// continuation frames as the rest of its delay needs.
    fn flush(&mut self) -> Result<(), StreamError> {
        let mut remaining = std::mem::take(&mut self.pending_delay);
        if let (Some(mut frame), Some(encoder)) = (self.pending.take(), self.encoder.as_mut()) {
            frame.delay = take_delay(&mut remaining);
            encoder.write_frame(&frame)?;
            while remaining > 0 {
                encoder.write_frame(&continuation_frame(take_delay(&mut remaining)))?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
