//! The GIF89a blocks the encoder writes, byte for byte as the `gif` crate
//! writes them: the header (logical screen of a 256-colour global table,
//! then the table) with a `NETSCAPE2.0` extension that loops forever, and per
//! frame a graphic control extension (disposal "keep", the delay, the
//! transparent index when there is one), an image descriptor, a 256-colour
//! local table when the frame has one, and the LZW data in sub-blocks of at
//! most 255 bytes with a terminator.

use crate::memory::{self, OutOfMemory};
use crate::stream::Rect;

/// Bytes of a full 256-entry GIF colour table.
pub const COLOR_TABLE_BYTES: usize = 256 * 3;

/// A colour table's size field for 256 entries (2^(7 + 1)).
const TABLE_SIZE_256: u8 = 7;

/// Where a frame block's delay (little-endian hundredths of a second) is.
const DELAY_AT: usize = 4;

/// The start of a GIF of `width × height` with the global colour table
/// `table`, set to loop forever.
pub fn header(width: u16, height: u16, table: &[u8; COLOR_TABLE_BYTES]) -> Vec<u8> {
    let mut out = Vec::with_capacity(13 + COLOR_TABLE_BYTES + 19);
    out.extend_from_slice(b"GIF89a");
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    // A global table of 256 entries; colour resolution 8 bits.
    out.extend_from_slice(&[0x80 | TABLE_SIZE_256 << 4 | TABLE_SIZE_256, 0, 0]);
    out.extend_from_slice(table);
    out.extend_from_slice(&[0x21, 0xFF, 11]);
    out.extend_from_slice(b"NETSCAPE2.0");
    out.extend_from_slice(&[3, 1, 0, 0, 0]);
    out
}

/// One frame, ready to write but for its delay.
pub struct FrameBlock {
    bytes: Vec<u8>,
}

impl FrameBlock {
    /// The frame at `rect` whose LZW data (minimum code size
    /// `min_code_size`) is `lzw`, with `transparent` as its transparent index
    /// and `table` as its own colour table, if it has them. Refused when memory
    /// for it cannot be had.
    pub fn new(
        rect: Rect,
        transparent: Option<u8>,
        table: Option<&[u8; COLOR_TABLE_BYTES]>,
        min_code_size: u8,
        lzw: &[u8],
    ) -> Result<Self, OutOfMemory> {
        let table_len = table.map_or(0, |t| t.len());
        let mut bytes = Vec::new();
        memory::reserve_exact(
            &mut bytes,
            8 + 10 + table_len + 2 + lzw.len() + lzw.len().div_ceil(0xFF),
        )?;
        // Graphic control extension: disposal "keep" (1 << 2), the
        // transparent flag, the delay (set when written), the index.
        let (flag, index) = transparent.map_or((0, 0), |index| (1, index));
        bytes.extend_from_slice(&[0x21, 0xF9, 4, 1 << 2 | flag, 0, 0, index, 0]);
        bytes.push(0x2C);
        for field in [rect.left, rect.top, rect.width, rect.height] {
            bytes.extend_from_slice(&(field as u16).to_le_bytes());
        }
        match table {
            Some(table) => {
                bytes.push(0x80 | TABLE_SIZE_256);
                bytes.extend_from_slice(table);
            }
            None => bytes.push(0),
        }
        bytes.push(min_code_size);
        for block in lzw.chunks(0xFF) {
            bytes.push(block.len() as u8);
            bytes.extend_from_slice(block);
        }
        bytes.push(0);
        Ok(FrameBlock { bytes })
    }

    /// The bytes the frame takes in the GIF.
    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    /// Append the frame, shown for `delay` hundredths of a second, to `out`.
    pub fn write(&self, delay: u16, out: &mut Vec<u8>) {
        let start = out.len();
        out.extend_from_slice(&self.bytes);
        out[start + DELAY_AT..start + DELAY_AT + 2].copy_from_slice(&delay.to_le_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lzw::{min_code_size, Lzw};
    use gif::{DisposalMethod, Encoder, Frame, Repeat};
    use std::borrow::Cow;

    /// A GIF of the given frames as the `gif` crate writes it.
    fn gif_crate(width: u16, height: u16, table: &[u8], frames: &[Frame<'_>]) -> Vec<u8> {
        let mut encoder = Encoder::new(Vec::new(), width, height, table).expect("a header");
        encoder.set_repeat(Repeat::Infinite).expect("the loop");
        for frame in frames {
            encoder.write_frame(frame).expect("a frame");
        }
        encoder.into_inner().expect("the GIF")
    }

    #[test]
    fn writes_what_the_gif_crate_writes() {
        let table: [u8; COLOR_TABLE_BYTES] = std::array::from_fn(|i| (i * 7) as u8);
        let local: [u8; COLOR_TABLE_BYTES] = std::array::from_fn(|i| (i * 13) as u8);
        let first: Vec<u8> = (0..40 * 30).map(|i| (i % 7) as u8).collect();
        // Long enough for several sub-blocks.
        let second: Vec<u8> = (0..700).map(|i| [255, 3, 3, 9, 255][i % 5]).collect();
        let cases = [
            (rect(0, 0, 40, 30), None, None, 120u16, first),
            (rect(3, 2, 35, 20), Some(255), Some(&local), 7, second),
            (rect(0, 0, 1, 1), Some(255), None, 65_535, vec![255]),
        ];
        let mut ours = header(40, 30, &table);
        let mut frames = Vec::new();
        let mut lzw = Lzw::new();
        for (r, transparent, palette, delay, indices) in cases {
            let min = min_code_size(indices.iter().copied().max().unwrap_or(0));
            let mut data = Vec::new();
            lzw.encode(&indices, min, &mut data).unwrap();
            FrameBlock::new(r, transparent, palette, min, &data)
                .unwrap()
                .write(delay, &mut ours);
            frames.push(Frame {
                left: r.left as u16,
                top: r.top as u16,
                width: r.width as u16,
                height: r.height as u16,
                buffer: Cow::Owned(indices),
                palette: palette.map(|p| p.to_vec()),
                transparent,
                delay,
                dispose: DisposalMethod::Keep,
                ..Frame::default()
            });
        }
        ours.push(0x3B);
        assert!(ours == gif_crate(40, 30, &table, &frames));
    }

    /// Bytes before a frame block's first data sub-block: the graphic control
    /// extension (8), the image descriptor (10) and the minimum code size.
    const DATA_AT: usize = 8 + 10 + 1;

    /// The block's length is the bytes written, and its data are sub-blocks
    /// read by their own length bytes: each 1 to 255 (all 255 but the last),
    /// holding the data in order, then one zero terminator, then the next
    /// block.
    #[test]
    fn the_length_is_the_bytes_written_and_the_data_are_whole_sub_blocks() {
        for data_len in [0usize, 1, 254, 255, 256, 510, 511, 765, 10_000] {
            let data: Vec<u8> = (0..data_len).map(|i| (i * 31 + 7) as u8).collect();
            let block = FrameBlock::new(rect(0, 0, 2, 2), Some(255), None, 8, &data).unwrap();
            // One byte before the block, the trailer after it.
            let start = 1;
            let mut out = vec![9];
            block.write(300, &mut out);
            out.push(0x3B);
            assert_eq!(out.len() - 2, block.len(), "{data_len}");
            let delay = start + DELAY_AT;
            assert_eq!(&out[delay..delay + 2], &300u16.to_le_bytes());
            let mut at = start + DATA_AT;
            assert_eq!(out[at - 1], 8, "{data_len}: the minimum code size");
            let mut read = Vec::new();
            let mut lengths = Vec::new();
            loop {
                let length = usize::from(out[at]);
                at += 1;
                if length == 0 {
                    break;
                }
                lengths.push(length);
                read.extend_from_slice(&out[at..at + length]);
                at += length;
            }
            assert!(read == data, "{data_len}: the data, in order");
            let (last, whole) = lengths
                .split_last()
                .map_or((None, &[][..]), |(l, w)| (Some(l), w));
            assert!(whole.iter().all(|&l| l == 255), "{data_len}: {lengths:?}");
            assert!(last.is_none_or(|&l| (1..=255).contains(&l)), "{data_len}");
            assert_eq!(lengths.len(), data_len.div_ceil(255), "{data_len}");
            assert_eq!(
                out[at], 0x3B,
                "{data_len}: the next block follows the terminator"
            );
            assert_eq!(at, out.len() - 1, "{data_len}");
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
}
