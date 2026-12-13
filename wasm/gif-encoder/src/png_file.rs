//! The PNG container as the capture pass ([`crate::capture`]) reads it: the
//! chunk list, the header, and the image data inflated into rows.
//!
//! - **The chunk list first.** [`read`] walks the chunk headers (length and
//!   type) and decides by presence: the list must be whole (signature, `IHDR`
//!   first, every chunk inside the bytes, consecutive `IDAT`s, a zero-length
//!   `IEND` last with nothing after it; else [`CaptureError::Data`]), and it
//!   must not hold a chunk the pass does not take ([`CaptureError::Format`]).
//!   The only chunk data read are the `IHDR`'s 13 bytes (a header the format
//!   does not allow, or whose rows could not be addressed, is
//!   [`CaptureError::Data`]); a `PLTE` is checked by its length and place
//!   (one at most, before the image data, 1 to 256 entries of 3 bytes; else
//!   [`CaptureError::Data`], though colour types 2 and 6 never use it), and
//!   every other chunk (`eXIf`, text, any ancillary chunk) by its type alone.
//!   Checksums (chunk CRCs and the zlib Adler-32) are not verified: the
//!   capture comes from the browser in the same process a moment before.
//! - **Rows as they are inflated.** [`Rows`] feeds the `IDAT` chunks' data to
//!   `fdeflate`'s inflater, which writes into a window of [`WINDOW_BYTES`]
//!   (or more for a very wide image) that slides when less than a row of it
//!   is left, keeping the last [`LOOKBACK`] bytes a back-reference may reach.
//!   Each row is handed out where the inflater wrote it, its filter type byte
//!   first; nothing else of the image is held. A stream that ends, or image
//!   data that run out, before the last row, and a damaged deflate stream,
//!   are [`CaptureError::Data`].
//! - **After the last row.** The inflater is never given room past the
//!   image's last byte, so no output is produced beyond the last row (surplus
//!   rows or zlib output are not inflated) and the stream need not finish
//!   (what follows, the Adler-32 included, is not checked). A malformed block
//!   that the inflater examines while filling the last row's output, which
//!   depends on where the `IDAT` boundaries fall, can still refuse the
//!   capture.

use crate::capture::CaptureError;
use crate::memory::{self, OutOfMemory};
use fdeflate::Decompressor;

/// The PNG signature.
pub const SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// The longest chunk the PNG format allows.
const MAX_CHUNK_LEN: usize = 0x7FFF_FFFF;

/// The bytes of a chunk around its data: length and type before, CRC after.
const CHUNK_FRAME: usize = 12;

/// How far back a deflate back-reference reaches, and so how much of what was
/// inflated the window keeps when it slides. Never less: `fdeflate` resumes a
/// copy that the window's end cut off from the bytes before where it resumes,
/// unchecked, and panics when they are not there.
pub const LOOKBACK: usize = 32 * 1024;

/// The inflater's window. Measured in JavaScriptCore on 4112 × 2476 captures,
/// 128 KiB to 1 MiB inflate alike; 64 KiB, which slides at every row, takes
/// about 1 ms more a frame.
pub const WINDOW_BYTES: usize = 256 * 1024;

/// Where the `IDAT` chunks are, as the chunk list is walked.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ImageData {
    NotYet,
    In,
    Over,
}

/// What the walk of the chunk list has seen so far.
struct ChunkList {
    chunks: usize,
    image_data: ImageData,
    palettes: usize,
    srgb: bool,
    gamma_or_chromaticities: bool,
    /// An `IHDR` that is not 13 bytes, or a `PLTE` that is a second one,
    /// comes after the image data or is not 1 to 256 entries of 3 bytes:
    /// refused once the list is otherwise taken.
    damaged: bool,
}

impl ChunkList {
    /// Take the next chunk, of type `kind` and `len` bytes of data.
    fn take(&mut self, kind: &[u8; 4], len: usize) -> Result<(), CaptureError> {
        if !kind.iter().all(u8::is_ascii_alphabetic) || (self.chunks == 0) != (kind == b"IHDR") {
            return Err(CaptureError::Data);
        }
        self.chunks += 1;
        self.image_data = match (self.image_data, kind == b"IDAT") {
            (ImageData::Over, true) => return Err(CaptureError::Data),
            (_, true) => ImageData::In,
            (ImageData::In, false) => ImageData::Over,
            (state, false) => state,
        };
        match kind {
            b"iCCP" | b"cICP" | b"tRNS" | b"acTL" | b"fcTL" | b"fdAT" => {
                return Err(CaptureError::Format)
            }
            b"sRGB" => self.srgb = true,
            b"gAMA" | b"cHRM" => self.gamma_or_chromaticities = true,
            b"IHDR" => self.damaged |= len != 13,
            b"PLTE" => {
                self.palettes += 1;
                self.damaged |= self.palettes > 1
                    || self.image_data != ImageData::NotYet
                    || !(3..=768).contains(&len)
                    || !len.is_multiple_of(3);
            }
            b"IDAT" | b"IEND" => {}
            _ if kind[0].is_ascii_uppercase() => return Err(CaptureError::Format),
            _ => {}
        }
        Ok(())
    }

    /// The list ended with an `IEND` of `len` bytes, `rest` bytes after it.
    fn end(&self, len: usize, rest: usize) -> Result<(), CaptureError> {
        if len != 0 || rest != 0 || self.image_data == ImageData::NotYet {
            return Err(CaptureError::Data);
        }
        if self.gamma_or_chromaticities && !self.srgb {
            return Err(CaptureError::Format);
        }
        if self.damaged {
            return Err(CaptureError::Data);
        }
        Ok(())
    }
}

/// What a PNG's `IHDR` says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub width: u32,
    pub height: u32,
    pub bit_depth: u8,
    pub colour_type: u8,
    pub interlaced: bool,
}

impl Header {
    /// The header in `data` (the `IHDR`'s 13 bytes), when it is one the PNG
    /// format allows and its image's bytes (without filter type bytes) fit in
    /// an `isize`; else [`CaptureError::Data`].
    fn parse(data: [u8; 13]) -> Result<Self, CaptureError> {
        let [w0, w1, w2, w3, h0, h1, h2, h3, bit_depth, colour_type, compression, filter, interlace] =
            data;
        let width = u32::from_be_bytes([w0, w1, w2, w3]);
        let height = u32::from_be_bytes([h0, h1, h2, h3]);
        let (depths, samples): (&[u8], u64) = match colour_type {
            0 => (&[1, 2, 4, 8, 16], 1),
            3 => (&[1, 2, 4, 8], 1),
            2 => (&[8, 16], 3),
            4 => (&[8, 16], 2),
            6 => (&[8, 16], 4),
            _ => (&[], 0),
        };
        let row_bytes = (u64::from(width) * samples * u64::from(bit_depth)).div_ceil(8);
        let fits = usize::try_from(row_bytes + 1).is_ok()
            && row_bytes
                .checked_mul(u64::from(height))
                .and_then(|bytes| usize::try_from(bytes).ok())
                .is_some_and(|bytes| isize::try_from(bytes).is_ok());
        if width == 0
            || height == 0
            || !depths.contains(&bit_depth)
            || compression != 0
            || filter != 0
            || interlace > 1
            || !fits
        {
            return Err(CaptureError::Data);
        }
        Ok(Self {
            width,
            height,
            bit_depth,
            colour_type,
            interlaced: interlace == 1,
        })
    }
}

/// A PNG whose chunk list [`read`] took.
pub struct Png<'a> {
    pub header: Header,
    /// The `IDAT` chunks, whole (from the first one's length to the last
    /// one's CRC).
    image_data: &'a [u8],
}

/// The PNG in `png`, when its chunk list is whole and holds only chunks the
/// capture pass takes, and its header is valid (see the module
/// documentation). Reads 8 bytes per chunk and the `IHDR`'s data.
pub fn read(png: &[u8]) -> Result<Png<'_>, CaptureError> {
    let body = png.strip_prefix(&SIGNATURE).ok_or(CaptureError::Data)?;
    let mut list = ChunkList {
        chunks: 0,
        image_data: ImageData::NotYet,
        palettes: 0,
        srgb: false,
        gamma_or_chromaticities: false,
        damaged: false,
    };
    let mut header = None;
    let (mut data_start, mut data_end) = (0, 0);
    let mut at = 0;
    loop {
        let (len, kind) = body
            .get(at..)
            .and_then(chunk_head)
            .ok_or(CaptureError::Data)?;
        // The chunk's data and its CRC.
        let next = (len <= MAX_CHUNK_LEN)
            .then(|| at.checked_add(CHUNK_FRAME + len))
            .flatten()
            .filter(|&next| next <= body.len())
            .ok_or(CaptureError::Data)?;
        let was = list.image_data;
        list.take(&kind, len)?;
        match (was, list.image_data) {
            (ImageData::NotYet, ImageData::In) => data_start = at,
            (ImageData::In, ImageData::Over) => data_end = at,
            _ => {}
        }
        if &kind == b"IHDR" {
            header = body
                .get(at + 8..next - 4)
                .and_then(|data| <[u8; 13]>::try_from(data).ok());
        }
        if &kind == b"IEND" {
            list.end(len, body.len() - next)?;
            break;
        }
        at = next;
    }
    // The list checked there is one IHDR, of 13 bytes.
    let header = Header::parse(header.ok_or(CaptureError::Data)?)?;
    Ok(Png {
        header,
        image_data: body.get(data_start..data_end).ok_or(CaptureError::Data)?,
    })
}

/// The length and type of the chunk `bytes` start with.
fn chunk_head(bytes: &[u8]) -> Option<(usize, [u8; 4])> {
    let (head, _) = bytes.split_first_chunk::<8>()?;
    let [l0, l1, l2, l3, k0, k1, k2, k3] = *head;
    Some((
        u32::from_be_bytes([l0, l1, l2, l3]) as usize,
        [k0, k1, k2, k3],
    ))
}

/// The data of the `IDAT` chunks, one chunk at a time.
struct ImageDataChunks<'a>(&'a [u8]);

impl<'a> Iterator for ImageDataChunks<'a> {
    type Item = &'a [u8];

    fn next(&mut self) -> Option<&'a [u8]> {
        // [`read`] checked every chunk is inside the bytes.
        let (len, _) = chunk_head(self.0)?;
        let data = self.0.get(8..8 + len)?;
        self.0 = self.0.get(CHUNK_FRAME + len..)?;
        Some(data)
    }
}

/// The rows of a PNG's image data as they are inflated (see the module
/// documentation).
pub struct Rows<'a> {
    chunks: ImageDataChunks<'a>,
    /// What is left of the chunk being inflated.
    input: &'a [u8],
    inflater: Box<Decompressor>,
    window: Vec<u8>,
    /// Where the next row starts in the window.
    start: usize,
    /// Where what was inflated ends in the window.
    filled: usize,
    /// Bytes of a row: its filter type byte and its pixels.
    stride: usize,
    /// Bytes of the image still to inflate.
    left: usize,
}

impl<'a> Rows<'a> {
    /// The `height` rows of `stride` bytes (the filter type byte included) of
    /// `png`'s image data; refused when memory for the window cannot be had.
    pub fn new(png: &Png<'a>, stride: usize, height: usize) -> Result<Self, OutOfMemory> {
        let window = memory::filled(WINDOW_BYTES.max(LOOKBACK + 2 * stride), 0)?;
        let mut inflater = Box::new(Decompressor::new());
        inflater.ignore_adler32();
        let mut chunks = ImageDataChunks(png.image_data);
        let input = chunks.next().unwrap_or_default();
        Ok(Self {
            chunks,
            input,
            inflater,
            window,
            start: 0,
            filled: 0,
            stride,
            left: stride.saturating_mul(height),
        })
    }

    /// The next row as stored: its filter type byte, then its bytes.
    pub fn next_row(&mut self) -> Result<&[u8], CaptureError> {
        while self.filled - self.start < self.stride {
            self.inflate()?;
        }
        let row = self
            .window
            .get(self.start..self.start + self.stride)
            .ok_or(CaptureError::Data)?;
        self.start += self.stride;
        Ok(row)
    }

    /// Inflate more of the image into the window, sliding it first when what
    /// is left of it is less than a row.
    fn inflate(&mut self) -> Result<(), CaptureError> {
        if self.left == 0 || self.inflater.is_done() {
            return Err(CaptureError::Data);
        }
        if self.window.len() - self.filled < self.stride {
            // Keep the unread part of a row and what a back-reference may
            // reach. The window holds a lookback and two rows, so `filled` is
            // past the lookback here, and what is kept leaves room for a row.
            let keep = self.start.min(self.filled - LOOKBACK);
            self.window.copy_within(keep..self.filled, 0);
            self.start -= keep;
            self.filled -= keep;
        }
        // No room past the image's last byte: nothing beyond the last row is
        // inflated, though the inflater may examine input past it while
        // filling the last row (see the module documentation).
        let end = self.window.len().min(self.filled.saturating_add(self.left));
        let (used, made) = self
            .inflater
            .read(self.input, &mut self.window[..end], self.filled, false)
            .map_err(|_| CaptureError::Data)?;
        self.input = &self.input[used..];
        self.filled += made;
        self.left -= made;
        if self.input.is_empty() {
            if let Some(chunk) = self.chunks.next() {
                self.input = chunk;
                return Ok(());
            }
        }
        // Nothing more can come of the image data.
        if used == 0 && made == 0 {
            return Err(CaptureError::Data);
        }
        Ok(())
    }
}
