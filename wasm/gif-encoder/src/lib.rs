//! Streaming animated-GIF encoder for `gif_creator` recordings, built to
//! WebAssembly (`wasm32-unknown-unknown`) and run in a Web Worker by the
//! extension's background page (`src/extension/capture/gif-worker.ts`) while
//! the recording runs.
//!
//! The interface is plain `extern "C"` functions over linear memory, one GIF
//! per instance:
//!
//! 1. `enc_new(width, height, speed, max_bytes)`.
//! 2. For each frame, as it is captured, either
//!    - its PNG: write its `len` bytes at `enc_png_ptr(len)` (null: over
//!      [`MAX_PNG_BYTES`], or no memory for it), then
//!      `enc_add_png(len, scale, at_cs)` (its capture time): the capture pass
//!      ([`capture`]) decodes it, takes the mean of each `scale × scale`
//!      block and compares each row with the frame before, in one pass,
//!      skipping the rows it proves unchanged since the capture before. A PNG
//!      it does not take is refused with an `ERR_PNG_*` status, changing
//!      nothing in the GIF, and the caller decodes it another way and adds
//!      its pixels; or
//!    - its pixels: write `width × height` RGBA pixels at `enc_input_ptr()`,
//!      then `enc_add_frame(at_cs)`. The capture pass then keeps no rows
//!      from before (the next capture is decoded whole).
//!
//!    [`ERR_FULL`] refuses a frame that would take the GIF past `max_bytes`
//!    (an unchanged frame included: it lengthens the delay of the frame before).
//! 3. At any point, `enc_finish(end_cs)`: the GIF as it would be if the
//!    recording ended at `end_cs` is `enc_output_len()` bytes at
//!    `enc_output_ptr()`, and it plays for `enc_output_cs()` hundredths of a
//!    second (the sum of its delays), until the next call. Frames may follow.
//!    [`ERR_FULL`] refuses an `end_cs` that would take the GIF past
//!    `max_bytes`; a smaller one may still succeed.
//!
//! `enc_gif_len()`, `enc_folded()`, `enc_local_palettes()`,
//! `enc_carried_palettes()`, `enc_patched_palettes()` and
//! `enc_unchanged_rows()` say how the GIF is growing.
//!
//! Every call that can fail returns a status: [`OK`] or one of the `ERR_*`
//! codes. Memory can grow during any call, so a view of it is taken afresh
//! after each one. The encoding itself is [`stream::GifStream`].
//!
//! No call aborts for want of memory: every buffer it needs is had fallibly
//! ([`memory`]), and a call refused memory changes nothing. Then, when the
//! capture pass's kept rows hold memory, they are let go for the rest of the
//! GIF and the call is made once more (`enc_png_ptr` the same); else it
//! returns [`ERR_MEMORY`] (`enc_new`: [`ERR_SIZE`]).
//!
//! Memory: linear memory only grows, so what an open GIF holds at most is
//! what bounds it: the frame before and the input frame (`width × height`
//! RGBA each, 10 MB each at 2056 × 1238), the largest PNG given so far (at
//! most [`MAX_PNG_BYTES`]), the GIF written so far (at most `max_bytes`) and
//! the pending frame; the capture pass's kept rows, every row of the last
//! capture as stored (its filter type byte and its bytes: 40.7 MB for a 4112
//! × 2476 RGBA capture), made room for at the first capture and again only
//! when a capture's size or pixel format changes (the old room let go
//! first); and while a capture is decoded the inflater's window (256 KiB, or
//! 32 KiB and two input rows for a wider capture), `max(scale, 2)`
//! unfiltered input rows and `scale` RGBA rows (for RGB, or pixels that are
//! not opaque), one flag per GIF row, and the inflater's tables: about 350
//! KiB for a 4112-pixel-wide capture. A new GIF (`enc_new`) lets the old
//! one's memory go before taking its own. No chunk's data is read but the
//! `IHDR`'s and the image data, so an ancillary chunk such as `eXIf` costs no
//! memory whatever its length, and nothing is inflated but the image data,
//! never past its last row.
//!
//! Encoding adds the colour the GIF shows at each pixel (4 bytes a pixel, 10
//! MB at 2056 × 1238), the global palette's cells (1 MiB and 64 KiB, kept for
//! the whole GIF), the carried palette's (the same again, from the first frame
//! written in a local palette on), and while a frame is encoded its
//! changed-pixel map (a bit a pixel), its indices (a byte a pixel, twice while
//! two palettes are matched), its LZW data, the cells of a new palette and of
//! up to two patched ones when they are made (1.1 MB each; a patched
//! palette's are a copy of its base's), and the LZW tables (32 KiB, and up to
//! 8 KiB of run codes an index). The carried palette is not let go when
//! memory is refused, as the kept rows are: it is 1.1 MB against their 40.7
//! MB at a 4112 × 2476 capture, and keeping it keeps a GIF made under a
//! memory ceiling the GIF made without one, byte for byte (letting it go
//! would change the palettes later frames are written in).

mod blocks;
mod capture;
mod cells;
mod changes;
mod lzw;
mod memory;
mod nearest;
mod patch;
mod png_file;
mod rows;
mod stream;
mod unfilter;

use capture::{CaptureError, RowStore, Target};
use memory::OutOfMemory;
use std::cell::RefCell;
use stream::{GifStream, StreamError};

/// The call succeeded.
pub const OK: i32 = 0;
/// The size is zero, over 65,535 on a side, or too large for memory.
pub const ERR_SIZE: i32 = 1;
/// The call came out of order (no `enc_new`), or the pixels are not the size.
pub const ERR_STATE: i32 = 2;
/// The GIF writer failed. Not returned: the GIF is written to memory, which
/// fails only by running out of it ([`ERR_MEMORY`]); the number stays taken
/// because the extension's glue (`gif-wasm.ts`) knows the codes by number.
pub const ERR_ENCODE: i32 = 3;
/// `enc_finish` with no frame added.
pub const ERR_NO_FRAMES: i32 = 4;
/// The frame (`enc_add_frame`), or the ending (`enc_finish`), would take the
/// finished GIF past `max_bytes`; nothing changed.
pub const ERR_FULL: i32 = 5;
/// `enc_add_png`: the PNG is not 8-bit RGB or RGBA, or is interlaced,
/// colour-managed, has `tRNS`, is animated or has an unknown critical chunk.
pub const ERR_PNG_FORMAT: i32 = 6;
/// `enc_add_png`: the PNG is not `scale` times the GIF's size on both sides,
/// or `scale` is not 1, 2 or 3.
pub const ERR_PNG_SIZE: i32 = 7;
/// `enc_add_png`: the PNG is damaged or cut short.
pub const ERR_PNG_DATA: i32 = 8;
/// `enc_add_png`, `enc_add_frame`, `enc_finish`: memory for what the call
/// needs could not be had, even with the capture pass's kept rows let go;
/// nothing in the GIF changed.
pub const ERR_MEMORY: i32 = 9;

/// The largest frame accepted, in bytes of RGBA (three buffers of its size are
/// held: the input, the frame before and the colours shown).
const MAX_FRAME_BYTES: usize = 1 << 29;

/// The largest PNG `enc_png_ptr` makes room for: the most PNG bytes the
/// extension's capture queue holds (`MAX_QUEUED_CAPTURE_BYTES` in
/// `src/extension/capture/gif-stream.ts`; a test checks the two agree).
pub const MAX_PNG_BYTES: usize = 100_000_000;

struct Session {
    stream: GifStream,
    input: Vec<u8>,
    /// The PNG `enc_png_ptr` last made room for.
    png: Vec<u8>,
    width: usize,
    height: usize,
    /// Bytes of the GIF `enc_finish` last wrote; 0 once a frame was added since.
    output_len: usize,
    /// The capture pass's rows, kept from one capture to the next while they
    /// describe the stream's frame before.
    rows: RowStore,
    /// GIF rows of the frames the encoder took that the capture pass skipped
    /// as unchanged since the capture before.
    unchanged_rows: u32,
}

impl Session {
    fn new(
        width: u16,
        height: u16,
        speed: i32,
        max_bytes: usize,
        rows: RowStore,
    ) -> Result<Self, OutOfMemory> {
        let (w, h) = (usize::from(width), usize::from(height));
        memory::cushion()?;
        let input = memory::filled(w * h * 4, 0)?;
        Ok(Session {
            stream: GifStream::new(width, height, speed, max_bytes)?,
            input,
            png: Vec::new(),
            width: w,
            height: h,
            output_len: 0,
            rows,
            unchanged_rows: 0,
        })
    }

    /// Run `call` (which changes nothing when it returns [`ERR_MEMORY`]), the
    /// cushion checked first ([`memory::cushion`]); when memory could not be
    /// had and the capture pass's kept rows hold some, let them go for the
    /// rest of the GIF and run it once more.
    fn retrying(&mut self, call: impl Fn(&mut Self) -> i32) -> i32 {
        let attempt = |session: &mut Self| match memory::cushion() {
            Ok(()) => call(session),
            Err(OutOfMemory) => ERR_MEMORY,
        };
        let status = attempt(self);
        if status != ERR_MEMORY || !self.rows.holds_memory() {
            return status;
        }
        self.rows.release();
        attempt(self)
    }

    /// `enc_add_png` on this session.
    fn add_png(&mut self, len: usize, scale: usize, at_cs: u32) -> i32 {
        self.retrying(|session| session.try_add_png(len, scale, at_cs))
    }

    /// `enc_add_frame` on this session.
    fn add_frame(&mut self, at_cs: u32) -> i32 {
        self.retrying(|session| session.try_add_frame(at_cs))
    }

    /// `enc_finish` on this session.
    fn finish(&mut self, end_cs: u32) -> i32 {
        self.retrying(|session| match session.stream.finish(end_cs) {
            Ok(bytes) => {
                session.output_len = bytes.len();
                OK
            }
            Err(err) => {
                session.output_len = 0;
                status(&err)
            }
        })
    }

    /// `enc_png_ptr` on this session.
    fn png_ptr(&mut self, len: usize) -> *mut u8 {
        let more = len.saturating_sub(self.png.len());
        if memory::reserve_exact(&mut self.png, more).is_err() {
            if !self.rows.holds_memory() {
                return std::ptr::null_mut();
            }
            self.rows.release();
            if memory::reserve_exact(&mut self.png, more).is_err() {
                return std::ptr::null_mut();
            }
        }
        self.png.resize(len, 0);
        self.png.as_mut_ptr()
    }

    /// [`Session::add_png`], once.
    fn try_add_png(&mut self, len: usize, scale: usize, at_cs: u32) -> i32 {
        let Some(png) = self.png.get(..len) else {
            return ERR_STATE;
        };
        let target = Target {
            width: self.width,
            height: self.height,
            previous: self.stream.previous(),
        };
        let changed = match capture::decode(png, scale, &target, &mut self.input, &mut self.rows) {
            Ok(changed) => changed,
            Err(err) => return capture_status(&err),
        };
        self.output_len = 0;
        match self.stream.add_compared_frame(&self.input, at_cs, changed) {
            Ok(()) => {
                let skipped = u32::try_from(self.rows.counts.skipped).unwrap_or(u32::MAX);
                self.unchanged_rows = self.unchanged_rows.saturating_add(skipped);
                OK
            }
            Err(err) => {
                // The frame before is not the capture the rows are of.
                self.rows.forget();
                status(&err)
            }
        }
    }

    /// [`Session::add_frame`], once.
    fn try_add_frame(&mut self, at_cs: u32) -> i32 {
        // Pixels decoded elsewhere: the kept rows describe no frame either way.
        self.rows.forget();
        self.output_len = 0;
        match self.stream.add_frame(&self.input, at_cs) {
            Ok(()) => OK,
            Err(err) => status(&err),
        }
    }
}

thread_local! {
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}

fn status(error: &StreamError) -> i32 {
    match error {
        StreamError::WrongLength => ERR_STATE,
        StreamError::NoFrames => ERR_NO_FRAMES,
        StreamError::Full => ERR_FULL,
        StreamError::Memory => ERR_MEMORY,
    }
}

fn capture_status(error: &CaptureError) -> i32 {
    match error {
        CaptureError::Format => ERR_PNG_FORMAT,
        CaptureError::Size => ERR_PNG_SIZE,
        CaptureError::Data => ERR_PNG_DATA,
        CaptureError::Memory => ERR_MEMORY,
    }
}

/// Run `f` on the open session, or `none` when there is none.
fn with_session<T>(none: T, f: impl FnOnce(&mut Session) -> T) -> T {
    SESSION.with(|cell| cell.borrow_mut().as_mut().map_or(none, f))
}

/// Start a GIF of `width × height`. `speed` is NeuQuant's sampling factor
/// (1 best and slowest … 30 fastest); the finished GIF never passes
/// `max_bytes`.
#[no_mangle]
pub extern "C" fn enc_new(width: u32, height: u32, speed: u32, max_bytes: u32) -> i32 {
    let (Ok(w), Ok(h)) = (u16::try_from(width), u16::try_from(height)) else {
        return ERR_SIZE;
    };
    let bytes = usize::from(w)
        .checked_mul(usize::from(h))
        .and_then(|n| n.checked_mul(4));
    if !bytes.is_some_and(|n| n > 0 && n <= MAX_FRAME_BYTES) {
        return ERR_SIZE;
    }
    let speed = i32::try_from(speed.clamp(1, 30)).unwrap_or(30);
    let max_bytes = usize::try_from(max_bytes).unwrap_or(usize::MAX);
    SESSION.with(|cell| {
        // The session before (its kept rows too) goes first.
        let mut session = cell.borrow_mut();
        *session = None;
        match Session::new(w, h, speed, max_bytes, RowStore::new()) {
            Ok(opened) => {
                *session = Some(opened);
                OK
            }
            Err(OutOfMemory) => ERR_SIZE,
        }
    })
}

/// Where the caller writes a PNG of `len` bytes for `enc_add_png`: null with
/// no open GIF, and when `len` is over [`MAX_PNG_BYTES`] or memory cannot grow
/// to hold it (the room made before is kept). The room is kept for the next
/// PNG.
#[no_mangle]
pub extern "C" fn enc_png_ptr(len: u32) -> *mut u8 {
    with_session(std::ptr::null_mut(), |session| {
        let len = len as usize;
        if len > MAX_PNG_BYTES {
            return std::ptr::null_mut();
        }
        session.png_ptr(len)
    })
}

/// Add the capture whose PNG is the `len` bytes at `enc_png_ptr`, captured at
/// `at_cs`, each GIF pixel the mean of a `scale × scale` block of it (see the
/// module documentation). An `ERR_PNG_*` status refuses it, changing nothing
/// in the GIF (a capture refused once its header was taken leaves no rows
/// kept for the next).
#[no_mangle]
pub extern "C" fn enc_add_png(len: u32, scale: u32, at_cs: u32) -> i32 {
    with_session(ERR_STATE, |session| {
        session.add_png(len as usize, scale as usize, at_cs)
    })
}

/// Where the caller writes the next frame's RGBA pixels (null with no open GIF).
#[no_mangle]
pub extern "C" fn enc_input_ptr() -> *mut u8 {
    with_session(std::ptr::null_mut(), |session| session.input.as_mut_ptr())
}

/// Add the input's pixels as a frame captured at `at_cs` hundredths of a
/// second on the recording's clock.
#[no_mangle]
pub extern "C" fn enc_add_frame(at_cs: u32) -> i32 {
    with_session(ERR_STATE, |session| session.add_frame(at_cs))
}

/// Write the GIF as it would be if the recording ended at `end_cs`; its bytes
/// are then at `enc_output_ptr()` until the next call. Returns [`ERR_FULL`],
/// changing nothing, when that GIF would pass `max_bytes`.
#[no_mangle]
pub extern "C" fn enc_finish(end_cs: u32) -> i32 {
    with_session(ERR_STATE, |session| session.finish(end_cs))
}

/// The finished GIF's first byte (null unless `enc_finish` was the last call).
#[no_mangle]
pub extern "C" fn enc_output_ptr() -> *const u8 {
    with_session(std::ptr::null(), |session| {
        if session.output_len == 0 {
            return std::ptr::null();
        }
        session
            .stream
            .finish_bytes()
            .map_or(std::ptr::null(), <[u8]>::as_ptr)
    })
}

/// The finished GIF's length in bytes (0 unless `enc_finish` was the last call).
#[no_mangle]
pub extern "C" fn enc_output_len() -> u32 {
    with_session(0, |session| {
        u32::try_from(session.output_len).unwrap_or(u32::MAX)
    })
}

/// How long the finished GIF plays: the sum of its delays, in hundredths of a
/// second (0 unless `enc_finish` was the last call).
#[no_mangle]
pub extern "C" fn enc_output_cs() -> u32 {
    with_session(0, |session| {
        if session.output_len == 0 {
            return 0;
        }
        session.stream.finished_delay().unwrap_or(0)
    })
}

/// The size of the GIF finished just after the last frame added (0 before the
/// first).
#[no_mangle]
pub extern "C" fn enc_gif_len() -> u32 {
    with_session(0, |session| {
        u32::try_from(session.stream.finished_len()).unwrap_or(u32::MAX)
    })
}

/// How many frames were identical to the frame before and folded into its
/// delay (not counting a changed frame that changes no colour the GIF shows,
/// which is folded too).
#[no_mangle]
pub extern "C" fn enc_folded() -> u32 {
    with_session(0, |session| session.stream.stats().folded)
}

/// How many frames were written with a colour table of their own.
#[no_mangle]
pub extern "C" fn enc_local_palettes() -> u32 {
    with_session(0, |session| session.stream.stats().local_palettes)
}

/// Of the frames written with a colour table of their own, how many were
/// written in the carried palette (the last local palette a frame was written
/// in).
#[no_mangle]
pub extern "C" fn enc_carried_palettes() -> u32 {
    with_session(0, |session| session.stream.stats().carried_palettes)
}

/// Of the frames written with a colour table of their own, how many were
/// written in a palette patched for them (the global or the carried palette,
/// or the palette learned for the frame, with the colours it lacked put in);
/// the rest of those not carried were written in a new palette made for them.
#[no_mangle]
pub extern "C" fn enc_patched_palettes() -> u32 {
    with_session(0, |session| session.stream.stats().patched_palettes)
}

/// How many GIF rows of the frames the encoder took the capture pass skipped
/// as unchanged since the capture before (not decoded again); a capture the
/// encoder refused ([`ERR_FULL`], [`ERR_MEMORY`]) adds none, though the pass
/// decoded it.
#[no_mangle]
pub extern "C" fn enc_unchanged_rows() -> u32 {
    with_session(0, |session| session.unchanged_rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_input(pixels: &[u8]) {
        let ptr = enc_input_ptr();
        assert!(!ptr.is_null());
        // SAFETY: `enc_new` sized the input to exactly `pixels.len()` bytes.
        unsafe { std::ptr::copy_nonoverlapping(pixels.as_ptr(), ptr, pixels.len()) };
    }

    fn output() -> Vec<u8> {
        let len = enc_output_len() as usize;
        // SAFETY: the output holds `len` bytes until the next call.
        unsafe { std::slice::from_raw_parts(enc_output_ptr(), len) }.to_vec()
    }

    #[test]
    fn rejects_sizes_that_do_not_fit() {
        assert_eq!(enc_new(0, 10, 10, 1_000_000), ERR_SIZE);
        assert_eq!(enc_new(65_536, 1, 10, 1_000_000), ERR_SIZE);
        assert_eq!(enc_new(65_535, 65_535, 10, 1_000_000), ERR_SIZE);
    }

    #[test]
    fn calls_out_of_order_are_refused() {
        assert_eq!(enc_add_frame(10), ERR_STATE);
        assert_eq!(enc_finish(10), ERR_STATE);
        assert!(enc_input_ptr().is_null());
        assert!(enc_output_ptr().is_null());
        assert_eq!(enc_new(2, 2, 10, 1_000_000), OK);
        assert_eq!(enc_finish(10), ERR_NO_FRAMES);
        assert_eq!(enc_output_len(), 0);
        assert_eq!(enc_gif_len(), 0);
    }

    #[test]
    fn encodes_through_the_c_interface_and_keeps_going_after_a_finish() {
        assert_eq!(enc_new(2, 1, 10, 1_000_000), OK);
        write_input(&[255, 0, 0, 255, 0, 0, 255, 255]);
        assert_eq!(enc_add_frame(0), OK);
        assert_eq!(enc_finish(70_000), OK);
        let first = output();
        assert_eq!(&first[..6], b"GIF89a");
        assert_eq!(first.last(), Some(&0x3B));
        write_input(&[0, 255, 0, 255, 0, 0, 255, 255]);
        assert_eq!(enc_add_frame(20), OK);
        assert!(enc_output_ptr().is_null());
        assert_eq!(enc_output_cs(), 0);
        assert_eq!(enc_finish(40), OK);
        let second = output();
        assert_eq!(second.last(), Some(&0x3B));
        assert_eq!(enc_gif_len() as usize, second.len());
        assert_eq!(enc_output_cs(), 40);
        assert_eq!(enc_folded(), 0);
    }

    /// Two colours the global palette lacks come in a palette made for them;
    /// the same two colours swapped come in it again, carried.
    #[test]
    fn counts_the_frames_written_in_the_carried_palette() {
        assert_eq!(enc_new(2, 1, 10, 1_000_000), OK);
        assert_eq!(enc_carried_palettes(), 0);
        let (green, yellow) = ([0, 255, 0, 255], [255, 255, 0, 255]);
        for (k, pixels) in [
            [[255, 0, 0, 255], [0, 0, 255, 255]],
            [green, yellow],
            [yellow, green],
        ]
        .iter()
        .enumerate()
        {
            write_input(pixels.as_flattened());
            assert_eq!(enc_add_frame(10 * k as u32), OK);
        }
        assert_eq!(enc_local_palettes(), 2);
        assert_eq!(enc_carried_palettes(), 1);
        assert_eq!(enc_patched_palettes(), 0);
    }

    /// A page of more colours than a palette holds, then itself a level
    /// redder with a red badge it lacks: written in the global palette patched
    /// with the red, a local palette of the patched kind.
    #[test]
    fn counts_the_frames_written_in_a_patched_palette() {
        let (width, height) = (40u32, 20u32);
        let page: Vec<u8> = (0..width * height)
            .flat_map(|i| {
                let t = ((i % width + i / width) % 160) as u8;
                [40 + t, 40 + t, 60 + t + (i % 7) as u8, 255]
            })
            .collect();
        let mut badge = page.clone();
        for pixel in badge.as_chunks_mut::<4>().0 {
            pixel[0] += 1;
        }
        for y in 2..6 {
            for x in 3..8 {
                let at = ((y * width + x) * 4) as usize;
                badge[at..at + 3].copy_from_slice(&[255, 0, 0]);
            }
        }
        assert_eq!(enc_new(width, height, 10, 1_000_000), OK);
        write_input(&page);
        assert_eq!(enc_add_frame(0), OK);
        write_input(&badge);
        assert_eq!(enc_add_frame(10), OK);
        assert_eq!(enc_local_palettes(), 1);
        assert_eq!(enc_carried_palettes(), 0);
        assert_eq!(enc_patched_palettes(), 1);
    }

    /// An RGBA PNG of `width × height` pixels, all `rgba`.
    fn solid_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        let mut writer = encoder.write_header().expect("a header");
        writer
            .write_image_data(&rgba.repeat((width * height) as usize))
            .expect("the pixels");
        writer.finish().expect("the end");
        bytes
    }

    fn add_png(png: &[u8], scale: u32, at_cs: u32) -> i32 {
        let ptr = enc_png_ptr(png.len() as u32);
        assert!(!ptr.is_null());
        // SAFETY: `enc_png_ptr` made room for exactly `png.len()` bytes.
        unsafe { std::ptr::copy_nonoverlapping(png.as_ptr(), ptr, png.len()) };
        enc_add_png(png.len() as u32, scale, at_cs)
    }

    #[test]
    fn adds_captures_as_pngs_and_refuses_the_ones_it_does_not_take() {
        assert!(enc_png_ptr(10).is_null());
        assert_eq!(enc_add_png(0, 2, 0), ERR_STATE);
        assert_eq!(enc_new(4, 2, 10, 1_000_000), OK);
        let red = solid_png(8, 4, [255, 0, 0, 255]);
        assert_eq!(add_png(&red, 2, 0), OK);
        assert_eq!(enc_finish(30), OK);
        let first = output();
        assert_eq!(
            add_png(&solid_png(6, 4, [255, 0, 0, 255]), 2, 10),
            ERR_PNG_SIZE
        );
        assert_eq!(add_png(&red, 3, 10), ERR_PNG_SIZE);
        assert_eq!(add_png(&red[..40], 2, 10), ERR_PNG_DATA);
        let mut interlaced = red.clone();
        interlaced[28] = 1;
        assert_eq!(add_png(&interlaced, 2, 10), ERR_PNG_FORMAT);
        // Refusals changed nothing: the finished GIF is still there.
        assert_eq!(output(), first);
        assert_eq!(enc_add_png(red.len() as u32 + 1, 2, 10), ERR_STATE);
        // The refusals came before the rows: the same capture again skips
        // both GIF rows.
        assert_eq!(enc_unchanged_rows(), 0);
        assert_eq!(add_png(&red, 2, 20), OK);
        assert_eq!(enc_folded(), 1);
        assert_eq!(enc_unchanged_rows(), 2);
        assert_eq!(add_png(&solid_png(4, 2, [0, 0, 255, 255]), 1, 40), OK);
        assert_eq!(enc_finish(60), OK);
        assert_eq!(enc_output_cs(), 60);
        assert_eq!(enc_folded(), 1);
        assert_eq!(enc_unchanged_rows(), 2);
    }

    #[test]
    fn makes_no_room_for_a_png_over_the_cap_and_goes_on() {
        assert_eq!(enc_new(4, 2, 10, 1_000_000), OK);
        let red = solid_png(8, 4, [255, 0, 0, 255]);
        let over = u32::try_from(MAX_PNG_BYTES + 1).expect("fits");
        for len in [over, 0x8000_0000, u32::MAX] {
            assert!(enc_png_ptr(len).is_null(), "{len}");
        }
        assert_eq!(add_png(&red, 2, 0), OK);
        assert!(enc_png_ptr(over).is_null());
        // The room made before is kept.
        assert_eq!(enc_add_png(red.len() as u32, 2, 10), OK);
        assert_eq!(enc_folded(), 1);
    }

    /// An RGBA PNG of `width × height` pixels whose colours change with
    /// `step` in the bottom left corner.
    fn pattern_png(width: u32, height: u32, step: u8) -> Vec<u8> {
        let pixels: Vec<u8> = (0..width * height)
            .flat_map(|i| {
                let (x, y) = (i % width, i / width);
                let corner = x < width / 3 && y >= height * 2 / 3;
                let shade = if corner { step.wrapping_mul(40) } else { 0 };
                [(x * 9) as u8 ^ shade, (y * 13) as u8, 200, 255]
            })
            .collect();
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        let mut writer = encoder.write_header().expect("a header");
        writer.write_image_data(&pixels).expect("the pixels");
        writer.finish().expect("the end");
        bytes
    }

    /// A session of a 16 × 8 GIF given `png` at 2× at `at_cs`.
    fn give(session: &mut Session, png: &[u8], at_cs: u32) -> i32 {
        session.png = png.to_vec();
        session.add_png(png.len(), 2, at_cs)
    }

    fn session_16_by_8() -> Session {
        Session::new(16, 8, 10, 1_000_000, RowStore::new()).unwrap()
    }

    /// Memory refused at any one check of a capture while the capture pass
    /// keeps rows: the session lets the rows go for the rest of the GIF, tries
    /// once more, and the capture is taken. Refused at every check from one
    /// on: the capture is refused with `ERR_MEMORY` and changes nothing.
    /// Either way the GIF is the GIF of a session never refused.
    #[test]
    fn memory_refused_while_rows_are_kept_lets_them_go_and_tries_again() {
        let pngs = [0, 1, 2].map(|step| pattern_png(32, 16, step));
        let mut never = session_16_by_8();
        for (k, png) in pngs.iter().enumerate() {
            assert_eq!(give(&mut never, png, 10 * k as u32), OK);
        }
        let want = never.stream.finish(40).unwrap().to_vec();
        let mut retried = 0;
        for n in 0.. {
            let mut session = session_16_by_8();
            assert_eq!(give(&mut session, &pngs[0], 0), OK);
            assert!(session.rows.holds_memory());
            memory::fail_after(Some(n));
            let status = give(&mut session, &pngs[1], 10);
            memory::fail_after(None);
            assert_eq!(status, OK, "refused at check {n}");
            assert_eq!(give(&mut session, &pngs[2], 20), OK);
            assert!(
                session.stream.finish(40).unwrap() == want,
                "refused at check {n}"
            );
            if session.rows.keeps_rows() {
                break;
            }
            assert!(!session.rows.holds_memory());
            retried += 1;
        }
        assert!(retried > 5, "{retried}");
        for n in 0..30 {
            let mut session = session_16_by_8();
            assert_eq!(give(&mut session, &pngs[0], 0), OK);
            let before = session.stream.finish(40).unwrap().to_vec();
            memory::fail_from(n);
            let status = give(&mut session, &pngs[1], 10);
            memory::fail_after(None);
            if status == OK {
                continue;
            }
            assert_eq!(status, ERR_MEMORY, "refused from check {n}");
            assert!(
                session.stream.finish(40).unwrap() == before,
                "from check {n}"
            );
            for (k, png) in pngs.iter().enumerate().skip(1) {
                assert_eq!(give(&mut session, png, 10 * k as u32), OK);
            }
            assert!(session.stream.finish(40).unwrap() == want, "from check {n}");
        }
    }

    /// A capture the encoder refuses for the size limit adds no unchanged
    /// rows, though the capture pass skipped some of its rows.
    #[test]
    fn a_capture_refused_for_the_size_limit_adds_no_unchanged_rows() {
        let (a, b) = (pattern_png(32, 16, 0), pattern_png(32, 16, 3));
        let takes_a = |max_bytes: usize| {
            let mut probe = Session::new(16, 8, 10, max_bytes, RowStore::new()).unwrap();
            give(&mut probe, &a, 0) == OK
        };
        let least = (1..100_000).find(|&n| takes_a(n)).expect("room for A");
        let mut session = Session::new(16, 8, 10, least + 1, RowStore::new()).unwrap();
        assert_eq!(give(&mut session, &a, 0), OK);
        assert_eq!(give(&mut session, &b, 10), ERR_FULL);
        assert!(session.rows.counts.skipped > 0);
        assert_eq!(session.unchanged_rows, 0);
    }

    /// Room for a PNG that cannot be had beside the kept rows is had once
    /// they are let go; without kept rows, the PNG is refused room.
    #[test]
    fn room_for_a_png_lets_the_kept_rows_go_when_it_must() {
        let png = pattern_png(32, 16, 0);
        let mut session = session_16_by_8();
        assert_eq!(give(&mut session, &png, 0), OK);
        memory::fail_after(Some(0));
        let room = session.png_ptr(png.len() + 100);
        memory::fail_after(None);
        assert!(!room.is_null());
        assert!(!session.rows.holds_memory());
        memory::fail_after(Some(0));
        let refused = session.png_ptr(png.len() + 200);
        memory::fail_after(None);
        assert!(refused.is_null());
    }

    /// A finish refused for memory changes nothing, and the session goes on.
    #[test]
    fn a_finish_refused_for_memory_changes_nothing() {
        let mut session = session_16_by_8();
        session.rows.release();
        assert_eq!(give(&mut session, &pattern_png(32, 16, 0), 0), OK);
        memory::fail_from(0);
        assert_eq!(session.finish(30), ERR_MEMORY);
        memory::fail_after(None);
        assert_eq!(session.output_len, 0);
        assert_eq!(session.finish(30), OK);
        assert!(session.output_len > 0);
    }

    #[test]
    fn refuses_a_frame_past_the_size_limit() {
        assert_eq!(enc_new(2, 1, 10, 10), OK);
        write_input(&[255, 0, 0, 255, 0, 0, 255, 255]);
        assert_eq!(enc_add_frame(0), ERR_FULL);
        assert_eq!(enc_finish(10), ERR_NO_FRAMES);
    }

    #[test]
    fn refuses_a_finish_past_the_size_limit_and_goes_on() {
        let frame = [255, 0, 0, 255, 0, 0, 255, 255];
        assert_eq!(enc_new(2, 1, 10, u32::MAX), OK);
        write_input(&frame);
        assert_eq!(enc_add_frame(0), OK);
        assert_eq!(enc_finish(196_605), OK);
        let limit = enc_output_len();
        assert_eq!(enc_new(2, 1, 10, limit), OK);
        write_input(&frame);
        assert_eq!(enc_add_frame(0), OK);
        assert_eq!(enc_finish(196_606), ERR_FULL);
        assert_eq!(enc_output_len(), 0);
        assert!(enc_output_ptr().is_null());
        assert_eq!(enc_output_cs(), 0);
        assert_eq!(enc_finish(196_605), OK);
        assert_eq!(enc_output_len(), limit);
        assert_eq!(enc_output_cs(), 196_605);
    }
}
