//! Streaming animated-GIF encoder for the `gif_creator` export, built to
//! WebAssembly (`wasm32-unknown-unknown`) and run in a Web Worker by the
//! extension's background page (`src/extension/capture/gif-worker.ts`).
//!
//! The interface is plain `extern "C"` functions over linear memory, one
//! encoding per instance:
//!
//! 1. `enc_new(width, height, speed, sample_frames)`.
//! 2. For each palette-sample frame: write `width × height` RGBA pixels at
//!    `enc_input_ptr()`, then `enc_add_sample()`.
//! 3. For each frame: write its pixels at `enc_input_ptr()`, then
//!    `enc_add_frame(delay_cs)`.
//! 4. `enc_finish()`; the GIF is `enc_output_len()` bytes at
//!    `enc_output_ptr()`.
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
/// The call came out of order (no `enc_new`, a sample after a frame, or a
/// call after `enc_finish`).
pub const ERR_STATE: i32 = 2;
/// The GIF writer failed.
pub const ERR_ENCODE: i32 = 3;
/// `enc_finish` with no frame added.
pub const ERR_NO_FRAMES: i32 = 4;

/// The largest frame accepted, in bytes of RGBA (two copies of it are held).
const MAX_FRAME_BYTES: usize = 1 << 29;

struct Session {
    stream: Option<GifStream>,
    input: Vec<u8>,
    output: Vec<u8>,
}

thread_local! {
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}

fn status(result: Result<(), StreamError>) -> i32 {
    match result {
        Ok(()) => OK,
        Err(StreamError::WrongLength | StreamError::SampleAfterFrames) => ERR_STATE,
        Err(StreamError::NoFrames) => ERR_NO_FRAMES,
        Err(StreamError::Encoding) => ERR_ENCODE,
    }
}

/// Run `f` on the open stream and its input, or [`ERR_STATE`] when there is none.
fn with_stream(f: impl FnOnce(&mut GifStream, &[u8]) -> Result<(), StreamError>) -> i32 {
    SESSION.with(|cell| match cell.borrow_mut().as_mut() {
        Some(Session {
            stream: Some(stream),
            input,
            ..
        }) => status(f(stream, input)),
        _ => ERR_STATE,
    })
}

/// Start a GIF of `width × height`. `speed` is NeuQuant's sampling factor
/// (1 best and slowest … 30 fastest); `sample_frames` is how many palette
/// sample frames will follow (0: the palette is learned from the first frame).
#[no_mangle]
pub extern "C" fn enc_new(width: u32, height: u32, speed: u32, sample_frames: u32) -> i32 {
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
    let samples = usize::try_from(sample_frames).unwrap_or(usize::MAX);
    SESSION.with(|cell| {
        *cell.borrow_mut() = Some(Session {
            stream: Some(GifStream::new(w, h, speed, samples)),
            input: vec![0; bytes],
            output: Vec::new(),
        });
    });
    OK
}

/// Where the caller writes the next frame's RGBA pixels (null with no open GIF).
#[no_mangle]
pub extern "C" fn enc_input_ptr() -> *mut u8 {
    SESSION.with(|cell| match cell.borrow_mut().as_mut() {
        Some(session) if session.stream.is_some() => session.input.as_mut_ptr(),
        _ => std::ptr::null_mut(),
    })
}

/// Add the input's pixels to the palette sample.
#[no_mangle]
pub extern "C" fn enc_add_sample() -> i32 {
    with_stream(|stream, input| stream.add_sample(input))
}

/// Add the input's pixels as a frame shown for `delay_cs` hundredths of a
/// second. A delay past 65,535 (what one GIF frame holds) continues in
/// transparent frames of its own, so the whole delay is kept.
#[no_mangle]
pub extern "C" fn enc_add_frame(delay_cs: u32) -> i32 {
    with_stream(|stream, input| stream.add_frame(input, delay_cs))
}

/// Finish the GIF; its bytes are then at `enc_output_ptr()`.
#[no_mangle]
pub extern "C" fn enc_finish() -> i32 {
    SESSION.with(|cell| {
        let mut borrowed = cell.borrow_mut();
        let Some(session) = borrowed.as_mut() else {
            return ERR_STATE;
        };
        let Some(stream) = session.stream.take() else {
            return ERR_STATE;
        };
        session.input = Vec::new();
        match stream.finish() {
            Ok(bytes) => {
                session.output = bytes;
                OK
            }
            Err(err) => status(Err(err)),
        }
    })
}

/// The finished GIF's first byte (null before `enc_finish`).
#[no_mangle]
pub extern "C" fn enc_output_ptr() -> *const u8 {
    SESSION.with(|cell| match cell.borrow().as_ref() {
        Some(session) if !session.output.is_empty() => session.output.as_ptr(),
        _ => std::ptr::null(),
    })
}

/// The finished GIF's length in bytes (0 before `enc_finish`).
#[no_mangle]
pub extern "C" fn enc_output_len() -> u32 {
    SESSION.with(|cell| {
        cell.borrow().as_ref().map_or(0, |session| {
            u32::try_from(session.output.len()).unwrap_or(u32::MAX)
        })
    })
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

    #[test]
    fn rejects_sizes_that_do_not_fit() {
        assert_eq!(enc_new(0, 10, 10, 0), ERR_SIZE);
        assert_eq!(enc_new(65_536, 1, 10, 0), ERR_SIZE);
        assert_eq!(enc_new(65_535, 65_535, 10, 0), ERR_SIZE);
    }

    #[test]
    fn calls_out_of_order_are_refused() {
        assert_eq!(enc_add_frame(10), ERR_STATE);
        assert_eq!(enc_finish(), ERR_STATE);
        assert!(enc_input_ptr().is_null());
        assert_eq!(enc_new(2, 2, 10, 0), OK);
        assert_eq!(enc_finish(), ERR_NO_FRAMES);
        assert_eq!(enc_add_frame(10), ERR_STATE);
    }

    #[test]
    fn encodes_through_the_c_interface() {
        assert_eq!(enc_new(2, 1, 10, 1), OK);
        write_input(&[255, 0, 0, 255, 0, 0, 255, 255]);
        assert_eq!(enc_add_sample(), OK);
        assert_eq!(enc_add_frame(70_000), OK);
        assert_eq!(enc_add_sample(), ERR_STATE);
        assert_eq!(enc_finish(), OK);
        let len = enc_output_len() as usize;
        // SAFETY: the output buffer holds `len` bytes until the next `enc_new`.
        let gif = unsafe { std::slice::from_raw_parts(enc_output_ptr(), len) };
        assert_eq!(&gif[..6], b"GIF89a");
        assert_eq!(gif[len - 1], 0x3B);
    }
}
