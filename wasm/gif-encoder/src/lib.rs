//! Streaming animated-GIF encoder for `gif_creator` recordings, built to
//! WebAssembly (`wasm32-unknown-unknown`) and run in a Web Worker by the
//! extension's background page (`src/extension/capture/gif-worker.ts`) while
//! the recording runs.
//!
//! The interface is plain `extern "C"` functions over linear memory, one GIF
//! per instance:
//!
//! 1. `enc_new(width, height, speed, max_bytes)`.
//! 2. For each frame, as it is captured: write `width × height` RGBA pixels at
//!    `enc_input_ptr()`, then `enc_add_frame(at_cs)` (its capture time).
//!    [`ERR_FULL`] refuses a frame that would take the GIF past `max_bytes`
//!    (an unchanged frame included: it lengthens the delay of the frame before).
//! 3. At any point, `enc_finish(end_cs)`: the GIF as it would be if the
//!    recording ended at `end_cs` is `enc_output_len()` bytes at
//!    `enc_output_ptr()`, and it plays for `enc_output_cs()` hundredths of a
//!    second (the sum of its delays), until the next call. Frames may follow.
//!    [`ERR_FULL`] refuses an `end_cs` that would take the GIF past
//!    `max_bytes`; a smaller one may still succeed.
//!
//! `enc_gif_len()`, `enc_folded()` and `enc_local_palettes()` say how the GIF
//! is growing.
//!
//! Every call that can fail returns a status: [`OK`] or one of the `ERR_*`
//! codes. Memory can grow during any call, so a view of it is taken afresh
//! after each one. The encoding itself is [`stream::GifStream`].

mod stream;

use std::cell::RefCell;
use stream::{GifStream, StreamError};

/// The call succeeded.
pub const OK: i32 = 0;
/// The size is zero, over 65,535 on a side, or too large for memory.
pub const ERR_SIZE: i32 = 1;
/// The call came out of order (no `enc_new`), or the pixels are not the size.
pub const ERR_STATE: i32 = 2;
/// The GIF writer failed.
pub const ERR_ENCODE: i32 = 3;
/// `enc_finish` with no frame added.
pub const ERR_NO_FRAMES: i32 = 4;
/// The frame (`enc_add_frame`), or the ending (`enc_finish`), would take the
/// finished GIF past `max_bytes`; nothing changed.
pub const ERR_FULL: i32 = 5;

/// The largest frame accepted, in bytes of RGBA (two copies of it are held).
const MAX_FRAME_BYTES: usize = 1 << 29;

struct Session {
    stream: GifStream,
    input: Vec<u8>,
    /// Bytes of the GIF `enc_finish` last wrote; 0 once a frame was added since.
    output_len: usize,
}

thread_local! {
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}

fn status(error: &StreamError) -> i32 {
    match error {
        StreamError::WrongLength => ERR_STATE,
        StreamError::NoFrames => ERR_NO_FRAMES,
        StreamError::Full => ERR_FULL,
        StreamError::Encoding => ERR_ENCODE,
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
    let Some(bytes) = bytes.filter(|&n| n > 0 && n <= MAX_FRAME_BYTES) else {
        return ERR_SIZE;
    };
    let speed = i32::try_from(speed.clamp(1, 30)).unwrap_or(30);
    let max_bytes = usize::try_from(max_bytes).unwrap_or(usize::MAX);
    SESSION.with(|cell| {
        *cell.borrow_mut() = Some(Session {
            stream: GifStream::new(w, h, speed, max_bytes),
            input: vec![0; bytes],
            output_len: 0,
        });
    });
    OK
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
    with_session(ERR_STATE, |session| {
        session.output_len = 0;
        match session.stream.add_frame(&session.input, at_cs) {
            Ok(()) => OK,
            Err(err) => status(&err),
        }
    })
}

/// Write the GIF as it would be if the recording ended at `end_cs`; its bytes
/// are then at `enc_output_ptr()` until the next call. Returns [`ERR_FULL`],
/// changing nothing, when that GIF would pass `max_bytes`.
#[no_mangle]
pub extern "C" fn enc_finish(end_cs: u32) -> i32 {
    with_session(ERR_STATE, |session| match session.stream.finish(end_cs) {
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

/// How many frames were identical to the frame before and folded into its delay.
#[no_mangle]
pub extern "C" fn enc_folded() -> u32 {
    with_session(0, |session| session.stream.stats().folded)
}

/// How many frames were written with a colour table of their own.
#[no_mangle]
pub extern "C" fn enc_local_palettes() -> u32 {
    with_session(0, |session| session.stream.stats().local_palettes)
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
