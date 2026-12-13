//! Memory for the buffers a call needs, had or refused: never an abort.
//!
//! WebAssembly memory has a ceiling (the browser's, or a module limit), and an
//! allocation the allocator cannot satisfy aborts the module unless it is made
//! fallibly. Every buffer whose size follows the frame, the capture or the GIF
//! is made room for here ([`reserve`], [`reserve_exact`], [`filled`]), and a
//! refusal is [`OutOfMemory`], which the caller turns into a status.
//!
//! The small allocations of a fixed size made without a check (NeuQuant's
//! network, the inflater's tables, a palette's search blocks, a colour set:
//! well under 100 KiB together in one call) come out of a cushion: before a
//! buffer of `n` bytes is had, `n` + [`CUSHION`] bytes must be had (allocated
//! and let go at once, so the allocator keeps them free and the buffer comes
//! out of them), else the buffer counts as refused; so [`CUSHION`] bytes are
//! still free after it, and memory grows once for both, never once for the
//! buffer and again for the cushion. Each call into the module checks the
//! cushion first ([`cushion`]).
//!
//! The tests can make the `n`th check from now fail ([`fail_after`]), so every
//! path that can be refused is exercised on the host, where memory never runs
//! out.

/// Memory could not be had for a buffer the call needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutOfMemory;

/// Bytes that must still be had after every buffer: room for the small
/// allocations made without a check.
pub const CUSHION: usize = 256 * 1024;

#[cfg(test)]
thread_local! {
    /// Checks left before one fails, and whether every one after it fails
    /// too (`None`: none fails).
    static FAIL_IN: std::cell::Cell<Option<(usize, bool)>> = const { std::cell::Cell::new(None) };
}

/// Make the check `n` checks from now (0: the next) fail, and every one after
/// it pass; `None`: none fails.
#[cfg(test)]
pub fn fail_after(n: Option<usize>) {
    FAIL_IN.with(|cell| cell.set(n.map(|n| (n, false))));
}

/// Make the check `n` checks from now (0: the next) and every one after it
/// fail.
#[cfg(test)]
pub fn fail_from(n: usize) {
    FAIL_IN.with(|cell| cell.set(Some((n, true))));
}

/// Whether a test made this check fail.
fn injected_failure() -> bool {
    #[cfg(test)]
    {
        FAIL_IN.with(|cell| match cell.get() {
            Some((0, sticky)) => {
                if !sticky {
                    cell.set(None);
                }
                true
            }
            Some((n, sticky)) => {
                cell.set(Some((n - 1, sticky)));
                false
            }
            None => false,
        })
    }
    #[cfg(not(test))]
    {
        false
    }
}

/// Whether [`CUSHION`] bytes can still be had.
pub fn cushion() -> Result<(), OutOfMemory> {
    can_have(0)
}

/// Whether `bytes` + [`CUSHION`] bytes can be had: allocated and let go.
fn can_have(bytes: usize) -> Result<(), OutOfMemory> {
    if injected_failure() {
        return Err(OutOfMemory);
    }
    let total = bytes.checked_add(CUSHION).ok_or(OutOfMemory)?;
    let mut probe: Vec<u8> = Vec::new();
    probe.try_reserve_exact(total).map_err(|_| OutOfMemory)
}

/// Make `vec`'s capacity `capacity` (more than it holds), with the cushion
/// still free after.
fn grow<T>(vec: &mut Vec<T>, capacity: usize) -> Result<(), OutOfMemory> {
    let bytes = capacity
        .checked_mul(std::mem::size_of::<T>())
        .ok_or(OutOfMemory)?;
    can_have(bytes)?;
    vec.try_reserve_exact(capacity - vec.len())
        .map_err(|_| OutOfMemory)
}

/// Make room in `vec` for `additional` more elements, growing it as a push
/// would (to twice its capacity) or, when that cannot be had, by exactly that
/// much, with the cushion still free after.
pub fn reserve<T>(vec: &mut Vec<T>, additional: usize) -> Result<(), OutOfMemory> {
    if additional <= vec.capacity() - vec.len() {
        return Ok(());
    }
    let needed = vec.len().checked_add(additional).ok_or(OutOfMemory)?;
    let doubled = needed.max(vec.capacity().saturating_mul(2));
    grow(vec, doubled).or_else(|_| grow(vec, needed))
}

/// Make room in `vec` for exactly `additional` more elements, with the cushion
/// still free after.
pub fn reserve_exact<T>(vec: &mut Vec<T>, additional: usize) -> Result<(), OutOfMemory> {
    if additional <= vec.capacity() - vec.len() {
        return Ok(());
    }
    let needed = vec.len().checked_add(additional).ok_or(OutOfMemory)?;
    grow(vec, needed)
}

/// `len` copies of `value`.
pub fn filled<T: Clone>(len: usize, value: T) -> Result<Vec<T>, OutOfMemory> {
    let mut vec = Vec::new();
    reserve_exact(&mut vec, len)?;
    vec.resize(len, value);
    Ok(vec)
}

/// `vec` resized to `len`, new places `value`, with room had first.
pub fn resize<T: Clone>(vec: &mut Vec<T>, len: usize, value: T) -> Result<(), OutOfMemory> {
    reserve_exact(vec, len.saturating_sub(vec.len()))?;
    vec.resize(len, value);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_is_injected_once_at_the_check_asked_for() {
        fail_after(Some(2));
        let mut vec: Vec<u8> = Vec::new();
        assert_eq!(reserve(&mut vec, 4), Ok(()));
        assert_eq!(filled(3, 7u8), Ok(vec![7, 7, 7]));
        assert_eq!(cushion(), Err(OutOfMemory));
        assert_eq!(resize(&mut vec, 2, 1), Ok(()));
        assert_eq!(vec, vec![1, 1]);
        fail_from(1);
        assert_eq!(cushion(), Ok(()));
        assert_eq!(cushion(), Err(OutOfMemory));
        assert_eq!(filled(1, 0u8), Err(OutOfMemory));
        fail_after(None);
        assert_eq!(cushion(), Ok(()));
    }

    #[test]
    fn more_than_memory_holds_is_refused() {
        let mut vec: Vec<u64> = Vec::new();
        assert_eq!(reserve_exact(&mut vec, usize::MAX / 4), Err(OutOfMemory));
        assert_eq!(filled(usize::MAX / 2, 0u32), Err(OutOfMemory));
    }
}
