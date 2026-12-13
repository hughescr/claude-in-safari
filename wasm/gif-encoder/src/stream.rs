//! The encoder core: one animated GIF, built a frame at a time while the
//! recording runs.
//!
//! - **Palettes without the future.** NeuQuant (`color_quant`) learns the
//!   global palette, 255 colours, from the first frame. A later frame that
//!   changed may be written in one of six palettes, which the rule takes in
//!   this order ([`Choice`]; the one tried first is a sample's prediction,
//!   and the order decides which is written: "A sample predicts" and "The
//!   guarantee" below): the global palette; the carried palette, the last
//!   local palette a frame was written in (none until then); the exact palette,
//!   when the changed pixels hold at most 255 distinct colours: exactly those
//!   colours, so every pixel is reproduced as it is; the patched palette, the
//!   global or the carried palette with the colours of the frame it is far
//!   from put in ([`patch`]); the learned palette, when the changed pixels
//!   hold more colours: NeuQuant learns it from a stratified sample of at
//!   most [`LOCAL_PALETTE_SAMPLES`] × `speed` of them; and the learned palette
//!   patched the same way (learning from a sample can miss a small feature).
//! - **Good enough.** A palette is good enough for a frame when its mean
//!   squared error per channel over every pixel the frame changes (its true
//!   error) is at most [`LOCAL_PALETTE_MSE`], and it leaves at most
//!   [`FAR_PIXELS`] (16) of those pixels far: a squared RGB error, summed
//!   over the channels, above [`FAR_ERROR`] (3 × 64², a distance of about
//!   111) from the colour they are written as. A mean alone hides a small
//!   feature in a large change; the far pixels do not, and the exact palette
//!   (no error at all) is always good enough. Every full pass counts the far
//!   pixels as it sums the true error ([`Tally`]: each cache entry keeps its
//!   colour's error, so it is one compare a pixel, counted in locals).
//! - **Patching instead of learning.** The patched palette starts from
//!   whichever of the global and the carried palette has the least true error
//!   of those a patch could make good enough: not good enough, the squared
//!   error of the pixels that are not far, summed, within the mean rule's
//!   limit for all of the frame's changed pixels, and the far ones in at most
//!   [`patch::FAR_GROUPS`] cells of RGB space (the cells' own 32 × 32 × 32),
//!   found, with how many of each cell's far pixels each entry of the palette
//!   is the nearest colour of and how many changed pixels each entry is the
//!   nearest colour of, in one pass over the frame ([`GifStream::survey`]).
//!   Each group of far pixels, in order of their squared error, is given its
//!   mean colour in a free entry, or in the entry the cheapest merge of two
//!   others frees, by Ward's criterion over the changed pixels each entry
//!   serves (at first those it is the nearest colour of; each group's far
//!   pixels then leave the entries that were their nearest for the colour
//!   that takes them, and a merged entry serves the pixels of both), while it
//!   pays for it; more than [`patch::MAX_PATCHES`] (16) colours to add is a
//!   new scene, and a palette is learned instead. The patched palette's cache
//!   and cells are copies of its base's, with every answer a changed entry
//!   could alter found again ([`Palette::patched`], [`Cells::patched`]), so it
//!   is warm at once. The patched learned palette is made the same way from
//!   the learned palette. A frame written in any but the global palette
//!   carries it as its own (local) colour table, and a frame written in an
//!   exact, a patched or a learned palette makes it the carried palette once
//!   the frame is taken (a frame refused, or left with nothing to write,
//!   changes nothing), so a repeated patch builds on the last; the mean rule
//!   bounds what merges blur (a palette blurred past it is not good enough,
//!   and is learned again).
//!   Index 255 is the transparent index in every table, and a table's unused
//!   entries repeat its first colour, so every entry is one of the palette's
//!   colours. A pixel is written as the palette's colour nearest to it (the
//!   least squared RGB error, the lowest index among equals), looked up in
//!   the palette's colour cache, then its cells ([`Cells`]), then searched
//!   for ([`Nearest`]); the global and the carried palette keep their cache
//!   and cells while they are kept, so a scroll, whose frames suit the same
//!   palette, learns a palette once and is written in it frame after frame.
//! - **A sample predicts, the full pass decides.** Which palette is tried
//!   first is predicted from a sample of the changed pixels: one pixel from
//!   each run of consecutive changed pixels (a stratum), at most
//!   [`DECISION_SAMPLES`] of them (every changed pixel of a smaller change),
//!   at an offset in its stratum given by a hash of the stratum's number, so
//!   a periodic pattern cannot hide a colour behind the sampling step
//!   ([`stratified_sample`]): the global or else the carried palette when it
//!   looks good enough on the sample (its far pixels scaled up by the
//!   sampling stride); else the exact palette when there is one; else, of
//!   those two, the one a patch looks able to make good enough (its full pass
//!   finds the far pixels the patch needs, and no palette is learned); else
//!   the learned palette when it looks good enough, or the one of least error
//!   on the sample. The palette tried is matched against every changed pixel
//!   once, and that pass also tallies the true error and the far pixels.
//!   When it is good enough, the frame is written in it. Else each other
//!   palette, in the order, is tried: the exact palette and a patched one,
//!   once made, are matched at once; any other has its tally summed only
//!   until it shows the palette is not good enough, has no less true error
//!   than the best so far and (the global, the carried or the learned
//!   palette) cannot be patched (it notes the cells its far pixels fall in,
//!   a bit each, [`FarCells`], to see when they are too scattered), and is
//!   matched when it is good enough or has less true error (a tie keeps the
//!   palette matched already, sparing a pass). One good enough is written at once; when none is, the frame is
//!   written in the palette of least true error. Measured at 2056 × 1238
//!   (quality 10, interleaved runs): every frame of text and wiki scrolls,
//!   video, photos and pages is written as before, in the same time within
//!   the spread between runs (2 ms a frame); a real scroll whose carried
//!   palette lacked a colour scrolled into view has that frame patched (1,598
//!   far pixels before, none after), and a small pure green square in a
//!   scrolled photo, lost before, is exact.
//! - **The guarantee.** A later frame is written in a palette that is good
//!   enough whenever one of the six palettes (those of them there are for
//!   the frame) is; when none is, in the one of least true error. So a frame
//!   meets the mean rule with at most 16 changed pixels farther than 111 from
//!   the colour they show, unless no palette tried can: a change of at most
//!   255 colours is written exactly unless the global or the carried palette
//!   is good enough already, and in one of more a feature of more than 16 far
//!   pixels is drawn in a wrong colour only when neither a patch (its far
//!   colours in too many cells, more than 16 of them to add, or not paying for
//!   an entry in a palette whose entries all serve many pixels) nor learning
//!   makes a palette that keeps it (one of 16 or fewer may be). A palette later
//!   in the order may be written, good enough, where one before it was good
//!   enough too (the sample's prediction). A second full pass, the cost of
//!   deciding on every pixel, is taken only when the sample predicted wrong;
//!   a patch costs its full passes and the copy of its base's cells.
//! - **Only what changes the picture is written.** Every frame after the
//!   first covers the bounding rectangle of the pixels that differ from the
//!   frame before it (a sub-frame at that offset, disposal "keep"), and inside
//!   it a pixel that did not change is transparent, so the frame before shows
//!   through. The capture pass (`capture.rs`) finds that rectangle as it
//!   decodes ([`GifStream::add_compared_frame`]); for pixels it is found here
//!   ([`changed_rect`]); which pixels inside it changed is mapped once, a bit
//!   per pixel ([`ChangeMap`]). The stream also keeps the colour the GIF shows
//!   at every pixel. When more than [`SHOWN_SHARE`] of the decision sample's
//!   pixels would be written as the colour already shown there (a video's
//!   still parts, a colour the palette gives a pixel before and after a small
//!   change), every such pixel of the frame is written transparent as well,
//!   and the rectangle shrinks to the pixels left: the picture is the same,
//!   pixel for pixel, since the colours are compared, not the indices, across
//!   any change of palette (so the sample's guess there costs only bytes,
//!   never a change). A frame left with no pixel to write in the palette
//!   finally chosen (every changed pixel shows the colour already shown) is
//!   folded into the frame before, as an unchanged frame is.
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
//!   would, past it. A frame is encoded whole before it is measured, and the
//!   picture the stream keeps changes only once the frame is taken.
//! - **Memory.** Every buffer a frame needs (the change map, the sample, the
//!   indices, a new or patched palette's tables, the LZW data, the frame
//!   block, room for the GIF to grow) is had fallibly ([`crate::memory`])
//!   before anything the stream keeps changes, so a frame or finish refused
//!   for memory ([`StreamError::Memory`]) changes nothing either: the carried
//!   palette is replaced only when a frame written in an exact, patched or
//!   learned palette is taken.
//! - **Finishing leaves the stream open.** [`GifStream::finish`] writes the
//!   GIF as it would be if the recording ended at a given time; the next frame
//!   or finish takes that ending back off first. It also says how long that
//!   GIF plays ([`GifStream::finished_delay`]): the sum of every delay in it,
//!   which is the end time less the first frame's time unless a frame was
//!   given its shortest delay.
//! - The GIF loops forever. Its blocks are written by [`blocks`], its image
//!   data by [`Lzw`].

use crate::blocks::{self, FrameBlock, COLOR_TABLE_BYTES};
use crate::cells::Cells;
use crate::changes::{ChangeMap, WORD};
use crate::lzw::{self, Lzw};
use crate::memory::{self, OutOfMemory};
use crate::nearest::Nearest;
use crate::patch::{self, FarCells, FarGroups, Patch, Tally, FAR_ERROR, FAR_PIXELS};
use crate::rows;
use color_quant::NeuQuant;

/// Colours NeuQuant learns; the index after the last is the transparent one.
const PALETTE_COLORS: usize = 255;

/// The palette index of a pixel that is unchanged from the frame before.
pub const TRANSPARENT_INDEX: u8 = 255;

/// log2 of the number of slots in the colour → index cache.
const CACHE_BITS: u32 = 12;

const RGBA: usize = 4;

/// The shortest time a frame given to the stream counts for, in hundredths of
/// a second: browsers show shorter GIF delays as 1/10 s.
pub const MIN_DELAY_CS: u32 = 2;

/// A palette that matches a changed frame's changed pixels with a mean squared
/// error per colour channel of at most this (an RMS error of 6 levels), over
/// every changed pixel, and leaves few of them far ([`FAR_PIXELS`]), is good
/// enough for the frame: past it, a frame the global palette does not fit
/// tries the other palettes (see the module documentation). Measured on the test
/// page (`pageFrame` in `tests/helpers/gif-wasm.ts`) at 64 × 40,
/// 320 × 200 and 1028 × 619 pixels: a later frame in the page's own colours
/// fits at 0.1 to 30 at quality 1 and 10 (up to 40 at quality 30), and the
/// frame that adds a two-colour panel the first frame lacks at 42 to 2,100
/// (the panel is diluted by the rest of the changed rectangle on the larger
/// pages).
pub const LOCAL_PALETTE_MSE: u64 = 36;

/// The most changed pixels the prediction of which palette to try first is
/// made on: a larger change is sampled, one pixel per stratum of consecutive
/// changed pixels ([`stratified_sample`]), and every palette is measured on
/// the same pixels. A wrong prediction costs a second
/// matching pass, never a worse frame (see the module documentation).
/// Measured at 2056 × 1238 on pages, scrolls, photos and video at quality 1,
/// 10 and 30: the sample's mean squared error is within 3 % of the whole
/// change's where that is over 5, and within 25 % below it; every frame
/// predicted as decided on all its pixels.
pub const DECISION_SAMPLES: usize = 1 << 14;

/// The most pixels a new palette learns from (NeuQuant's learning steps,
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

/// The share (numerator, denominator) of the decision sample's pixels that
/// must be written as the colour the GIF already shows there for every such
/// pixel of the frame to be written transparent. Below it the transparent
/// pixels break the frame's runs more than they save. Measured at 2056 × 1238:
/// on video 45 to 50 % of the changed pixels keep their colour, and writing
/// them transparent makes the frame 24 to 27 % smaller; on a scrolled photo
/// page 2 % do, and it makes the frame 1.8 % larger; on text pages 0.1 to
/// 1.2 % do, and it saves under 0.2 %. Any share from 5 to 40 % parts them
/// alike.
pub const SHOWN_SHARE: (usize, usize) = (1, 5);

/// The GIF trailer byte.
const TRAILER: u8 = 0x3B;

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
    /// Memory for a buffer the call needs could not be had; nothing changed.
    Memory,
}

impl From<OutOfMemory> for StreamError {
    fn from(_: OutOfMemory) -> Self {
        StreamError::Memory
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

/// A colour as the stream compares colours: `[r, g, b, 0]` read as a
/// little-endian `u32`.
fn packed(color: [u8; 3]) -> u32 {
    u32::from_le_bytes([color[0], color[1], color[2], 0])
}

/// The squared error between the colour of `pixel` and `color`, summed over
/// the three channels (at most 3 × 255², under 2^18): the error a palette's
/// match reports, which the tests compute from the definition with this.
#[cfg(test)]
fn squared_error(pixel: &[u8; RGBA], color: [u8; 3]) -> u32 {
    (0..3)
        .map(|c| u32::from(pixel[c].abs_diff(color[c])).pow(2))
        .sum()
}

/// A palette, and in front of its nearest-colour search ([`Nearest`]:
/// the least squared RGB error, which NeuQuant's own search only
/// approximates) its cells ([`Cells`]) and a direct-mapped cache. A page has
/// few distinct colours, and a screenshot is long runs of one, so most
/// look-ups hit the cache; most of the rest find their cell filled. Neither
/// ever changes the answer, and both belong to this palette alone. A one-entry
/// "previous pixel" check ahead of the cache measured no faster.
struct Palette {
    colors: Vec<[u8; 3]>,
    nearest: Nearest,
    cells: Cells,
    /// Per slot: a pixel (RGBA as a little-endian `u32`) and its answer,
    /// squared error << 8 | index, as the cells give it
    /// ([`Cells::find_key`]). Every slot starts as the pixel 0 (transparent
    /// black) with its own answer, so every slot holds a true answer and a
    /// hit needs no other check.
    cache: Vec<(u32, u32)>,
}

impl Palette {
    /// The palette NeuQuant learns from `pixels` (RGBA) with sampling factor
    /// `speed`: [`PALETTE_COLORS`] colours.
    fn learn(speed: i32, pixels: &[u8]) -> Result<Self, OutOfMemory> {
        let colors = NeuQuant::new(speed, PALETTE_COLORS, pixels)
            .color_map_rgb()
            .as_chunks::<3>()
            .0
            .to_vec();
        Self::of(colors)
    }

    /// The palette of `colors` (1 to [`PALETTE_COLORS`] of them), by index.
    fn of(colors: Vec<[u8; 3]>) -> Result<Self, OutOfMemory> {
        let nearest = Nearest::new(&colors);
        let mut cells = Cells::new(&colors)?;
        let black = cells.find_key([0, 0, 0], &nearest);
        Ok(Palette {
            nearest,
            cells,
            colors,
            cache: memory::filled(1 << CACHE_BITS, (0, black))?,
        })
    }

    /// The index of the colour `pixel` is written as, and that colour's
    /// squared error from it, summed over the three channels.
    fn match_pixel(&mut self, pixel: &[u8; RGBA]) -> (u8, u32) {
        let key = u32::from_le_bytes(*pixel);
        let slot = (key.wrapping_mul(0x9E37_79B1) >> (32 - CACHE_BITS)) as usize;
        let (cached, answer) = self.cache[slot];
        if cached == key {
            return (answer as u8, answer >> 8);
        }
        let found = self
            .cells
            .find_key([pixel[0], pixel[1], pixel[2]], &self.nearest);
        self.cache[slot] = (key, found);
        (found as u8, found >> 8)
    }

    /// The index of the colour `pixel` is written as.
    #[cfg(test)]
    fn index_of(&mut self, pixel: &[u8; RGBA]) -> u8 {
        self.match_pixel(pixel).0
    }

    /// The palette of `colors`, which is this one with the entries `changed`
    /// says changed or added: its cells a copy of these with the cells a
    /// changed entry may answer in unfilled again ([`Cells::patched`]), and
    /// its cache a copy of this one with each answer made the new palette's
    /// (an answer that was a changed entry found again; any other is the
    /// least of itself and the changed entries, since every entry that did not
    /// change has the error it had), so what is warm stays warm.
    fn patched(&self, colors: Vec<[u8; 3]>, changed: &[bool; 256]) -> Result<Self, OutOfMemory> {
        let cells = self.cells.patched(&colors, changed)?;
        let mut cache = Vec::new();
        memory::reserve_exact(&mut cache, self.cache.len())?;
        cache.extend_from_slice(&self.cache);
        let mut palette = Palette {
            nearest: Nearest::new(&colors),
            cells,
            colors,
            cache,
        };
        let fresh: Vec<usize> = (0..palette.colors.len()).filter(|&i| changed[i]).collect();
        for slot in &mut palette.cache {
            let pixel = slot.0.to_le_bytes();
            let rgb = [pixel[0], pixel[1], pixel[2]];
            slot.1 = if changed[(slot.1 & 0xFF) as usize] {
                palette.cells.find_key(rgb, &palette.nearest)
            } else {
                fresh.iter().fold(slot.1, |answer, &i| {
                    let error: u32 = (0..3)
                        .map(|c| u32::from(palette.colors[i][c].abs_diff(rgb[c])).pow(2))
                        .sum();
                    answer.min(error << 8 | i as u32)
                })
            };
        }
        Ok(palette)
    }

    /// Index `index`'s colour, [`packed`]; 0 past the palette's last colour.
    fn packed_color(&self, index: u8) -> u32 {
        self.colors
            .get(usize::from(index))
            .map_or(0, |&color| packed(color))
    }

    /// The GIF colour table: the palette's colours, padded to 256 entries
    /// with its first colour, so every entry is a colour of the palette and
    /// the nearest entry to any colour (the lowest index among equals) is the
    /// palette's own answer.
    fn color_table(&self) -> [u8; COLOR_TABLE_BYTES] {
        let first = self.colors.first().copied().unwrap_or_default();
        let mut table = [0; COLOR_TABLE_BYTES];
        for (k, entry) in table.as_chunks_mut::<3>().0.iter_mut().enumerate() {
            *entry = self.colors.get(k).copied().unwrap_or(first);
        }
        table
    }

    /// Each index's colour, [`packed`]; 0 past the palette's last colour.
    fn packed_colors(&self) -> [u32; 256] {
        let mut colors = [0; 256];
        for (slot, color) in colors.iter_mut().zip(&self.colors) {
            *slot = packed(*color);
        }
        colors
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

    /// The index of `color`, if it is in the set.
    #[cfg(test)]
    fn index_of(&self, color: [u8; 3]) -> Option<u8> {
        let key = packed(color);
        self.slots[self.slot_of(key)].map(|(_, index)| index)
    }

    /// The index of `color`, adding it if it is new; `None` when it is new and
    /// the set holds [`PALETTE_COLORS`] already.
    fn insert(&mut self, color: [u8; 3]) -> Option<u8> {
        let key = packed(color);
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

/// The palettes a changed frame may be written in, in the order they are
/// tried (see the module documentation).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Choice {
    /// The global palette, learned from the first frame.
    Global,
    /// The carried palette: the last local palette a frame was written in.
    Carried,
    /// A new palette of exactly the colours of the frame's changed pixels,
    /// when they are at most [`PALETTE_COLORS`]: every pixel exact, so always
    /// good enough.
    Exact,
    /// The global or the carried palette, patched for the colours of the frame
    /// it is far from ([`patch`]).
    Patched,
    /// A new palette NeuQuant learns from the frame's changed pixels, when
    /// they hold more than [`PALETTE_COLORS`] colours.
    Learned,
    /// The learned palette, patched for the colours of the frame it is far
    /// from (NeuQuant, learning from a sample, can miss a small feature).
    PatchedLearned,
}

/// Every [`Choice`], in the order tried.
const CHOICES: [Choice; 6] = [
    Choice::Global,
    Choice::Carried,
    Choice::Exact,
    Choice::Patched,
    Choice::Learned,
    Choice::PatchedLearned,
];

/// The palettes the patched palette may start from.
const BASES: [Choice; 2] = [Choice::Global, Choice::Carried];

/// Whether `choice` is a palette a patch may start from: one of the
/// [`BASES`], or the learned palette.
fn is_base(choice: Choice) -> bool {
    BASES.contains(&choice) || choice == Choice::Learned
}

/// What became of the search for a patched palette for the last changed
/// frame, for the tests.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Patching {
    /// Patched: the number of entries freed by merging used ones.
    Made { merges: usize },
    /// No group paid for an entry.
    Nothing,
    /// More than [`patch::MAX_PATCHES`] groups would have.
    Capped,
}

#[cfg(test)]
impl Patching {
    fn of(outcome: &Patch) -> Self {
        match outcome {
            Patch::Patched { merges, .. } => Patching::Made { merges: *merges },
            Patch::Nothing => Patching::Nothing,
            Patch::Capped => Patching::Capped,
        }
    }
}

/// The palettes one frame may be written in (the patched ones made when the
/// rule reaches them, the new one when first asked for), how each fits the
/// decision sample once measured, and the tallies of every changed pixel of
/// the palettes a patch may start from, once a full pass found them.
struct Candidates<'p> {
    global: &'p mut Palette,
    carried: Option<&'p mut Palette>,
    patched: Option<Box<Palette>>,
    /// The new palette, exact or learned, once made.
    new: Option<Box<Palette>>,
    patched_learned: Option<Box<Palette>>,
    /// Whether the changed pixels hold at most [`PALETTE_COLORS`] colours
    /// (the new palette is exact), once known.
    exact: Option<bool>,
    /// By [`Choice`].
    fits: [Option<Fit>; 6],
    /// By [`Choice`], for the palettes a patch may start from ([`is_base`]).
    full: [Option<Tally>; 6],
}

impl Candidates<'_> {
    /// `choice`'s palette, which is there (the patched or the new one made).
    fn get(&self, choice: Choice) -> &Palette {
        match choice {
            Choice::Global => Some(&*self.global),
            Choice::Carried => self.carried.as_deref(),
            Choice::Patched => self.patched.as_deref(),
            Choice::Exact | Choice::Learned => self.new.as_deref(),
            Choice::PatchedLearned => self.patched_learned.as_deref(),
        }
        .expect("a palette tried is there")
    }

    /// Keep `tally`, a full pass's, when `choice` is a palette a patch may
    /// start from.
    fn record(&mut self, choice: Choice, tally: Tally) {
        if is_base(choice) {
            self.full[choice as usize] = Some(tally);
        }
    }

    /// The palettes of `bases` a patch could make good enough as their full
    /// passes' tallies tell ([`Tally::patchable`]), in order of true error,
    /// the earlier in the order among equals: the patch starts from the first
    /// whose far pixels fall in few enough cells.
    fn patch_bases(&self, limit: u64, bases: &[Choice]) -> Vec<Choice> {
        let mut found: Vec<(u64, Choice)> = bases
            .iter()
            .filter_map(|&choice| {
                let tally = self.full[choice as usize]?;
                tally.patchable(limit).then_some((tally.error, choice))
            })
            .collect();
        patch::sort_short(&mut found, |&found| found);
        found.into_iter().map(|(_, choice)| choice).collect()
    }
}

/// The bounding rectangle of changed pixels, gathered a row at a time.
#[derive(Debug, Default)]
pub struct ChangedArea {
    /// Top and bottom changed rows, and leftmost and rightmost changed columns.
    bounds: Option<(usize, usize, usize, usize)>,
}

impl ChangedArea {
    /// Row `y` changed between columns `span` (first and last, inclusive), or
    /// not at all (`None`). Rows come in increasing order.
    pub fn add_row(&mut self, y: usize, span: Option<(usize, usize)>) {
        let Some((first, last)) = span else {
            return;
        };
        self.bounds = Some(match self.bounds {
            None => (y, y, first, last),
            Some((top, _, left, right)) => (top, y, left.min(first), right.max(last)),
        });
    }

    /// The bounding rectangle, or `None` when no row changed.
    pub fn rect(&self) -> Option<Rect> {
        let (top, bottom, left, right) = self.bounds?;
        Some(Rect {
            left,
            top,
            width: right - left + 1,
            height: bottom - top + 1,
        })
    }
}

/// The bounding rectangle of the pixels that differ between two RGBA images of
/// `width × height`, or `None` when they are identical.
pub fn changed_rect(current: &[u8], previous: &[u8], width: usize, height: usize) -> Option<Rect> {
    let stride = width * RGBA;
    let mut area = ChangedArea::default();
    for y in 0..height {
        let span = y * stride..(y + 1) * stride;
        area.add_row(
            y,
            rows::changed_span(&current[span.clone()], &previous[span]),
        );
    }
    area.rect()
}

/// The bytes of row `y` of `rect` in an RGBA image `width` pixels wide.
fn row_span(width: usize, rect: Rect, y: usize) -> std::ops::Range<usize> {
    let start = (y * width + rect.left) * RGBA;
    start..start + rect.width * RGBA
}

/// The pixels of row `y` of `rect` in an image `width` pixels wide.
fn pixel_span(width: usize, rect: Rect, y: usize) -> std::ops::Range<usize> {
    let start = y * width + rect.left;
    start..start + rect.width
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

/// How a stratified sample places its pixel in each stratum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Offsets {
    /// Hashed from the stratum's number ([`stratum_offset`]): the decision
    /// sample.
    Hashed,
    /// Spread evenly over the stride ([`spread_offset`]): the sample a new
    /// palette learns from.
    Spread,
}

/// The ordinals (counting from 0) of the pixels a stratified sample of
/// `total` pixels takes: one from each stratum of `stride` consecutive pixels
/// (the last stratum may be shorter, and then may give none), at an offset in
/// its stratum that varies from stratum to stratum as `offsets` says, so the
/// sample does not take one phase of the stride only. `stride` is at least 1.
fn stratified_sample(total: usize, stride: usize, offsets: Offsets) -> impl Iterator<Item = usize> {
    (0..total.div_ceil(stride))
        .map(move |stratum| {
            stratum * stride
                + match offsets {
                    Offsets::Hashed => stratum_offset(stratum, stride),
                    Offsets::Spread => spread_offset(stratum, stride),
                }
        })
        .filter(move |&ordinal| ordinal < total)
}

/// Where in stratum number `stratum` of `stride` pixels the sample a new
/// palette learns from is taken: the golden-ratio (Weyl) progression of the
/// stratum number, below `stride`, which spreads the offsets of consecutive
/// strata evenly. Measured on page → photo and mixed frames at 2056 × 1238:
/// the palette learned from it fits the changed pixels 2 to 3 % better than
/// one learned from [`stratum_offset`]'s, and they are matched in it 30 %
/// faster. Its offsets can line up with a periodic pattern and leave a colour
/// out of the palette; the palette written is still chosen on the true error
/// of every changed pixel.
fn spread_offset(stratum: usize, stride: usize) -> usize {
    let spread = (stratum as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 32;
    (spread % stride as u64) as usize
}

/// Where in stratum number `stratum` of `stride` pixels the decision sample
/// is taken: the stratum number hashed ([`mix`]), scaled below `stride`. A
/// hash whose every output bit depends on every input bit, so consecutive
/// strata take offsets with no pattern a periodic image (a column every `n`
/// pixels, a row `width` pixels long) can line up with.
fn stratum_offset(stratum: usize, stride: usize) -> usize {
    if stride == 1 {
        return 0;
    }
    // The hash's high 32 bits times the stride, over 2^32: below the stride,
    // which is under 2^32 (a frame has fewer pixels).
    (((mix(stratum as u64) >> 32) * stride as u64) >> 32) as usize
}

/// SplitMix64's output function (Steele, Lea and Flood, 2014): a bijection of
/// 64-bit integers whose output bits each depend on all the input bits.
fn mix(x: u64) -> u64 {
    let mut z = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// The squared error, summed over the channels of `pixels` pixels, of a mean
/// squared error per channel of [`LOCAL_PALETTE_MSE`]: the most a palette that
/// is good enough has.
fn mean_limit(pixels: usize) -> u64 {
    LOCAL_PALETTE_MSE * 3 * pixels as u64
}

/// Whether a squared error summed over the channels of `pixels` pixels is a
/// mean squared error per channel above [`LOCAL_PALETTE_MSE`].
fn over_threshold(error: u64, pixels: usize) -> bool {
    error > mean_limit(pixels)
}

/// How a palette fits the pixels of a sample.
#[derive(Default, Clone, Copy)]
struct Fit {
    /// The squared error of the colours the pixels are written as, summed over
    /// their channels.
    error: u64,
    /// How many are written as the colour the GIF already shows there.
    shown: usize,
    /// How many are far ([`FAR_ERROR`]), and their share of `error`.
    far: u64,
    far_error: u64,
}

impl Fit {
    /// Whether the palette looks good enough, from this fit on a sample of
    /// `samples` of the frame's `changed` pixels: within the mean rule on the
    /// sample, and as many far pixels in the frame as the sample's share of
    /// them predicts at most [`FAR_PIXELS`].
    fn good(&self, samples: usize, changed: usize) -> bool {
        !over_threshold(self.error, samples)
            && self.far * changed as u64 <= u64::from(FAR_PIXELS) * samples as u64
    }

    /// Whether a patch looks able to make the palette good enough: the
    /// sample's pixels that are not far are within the mean rule, and some
    /// are far.
    fn patchable(&self, samples: usize) -> bool {
        self.far > 0 && !over_threshold(self.error - self.far_error, samples)
    }
}

/// When a palette's true error, summed pixel by pixel ([`GifStream::error_past`]),
/// may stop being summed: once it shows the palette is not good enough, has
/// no less true error than `best`, and (for a palette a patch may start
/// from, `base`) cannot be patched ([`Tally::patchable`]: its error on the
/// pixels that are not far is past the mean rule, or its far pixels fall in
/// too many cells).
struct Stop {
    best: u64,
    limit: u64,
    base: bool,
}

impl Stop {
    fn stops(&self, tally: &Tally) -> bool {
        tally.error > self.best
            && (tally.error > self.limit || tally.far > FAR_PIXELS)
            && (!self.base || tally.near() > self.limit || tally.too_scattered())
    }
}

/// What a patch needs of a frame in the palette it starts from
/// ([`GifStream::survey`]).
struct Survey {
    /// The far pixels, grouped by cell.
    groups: FarGroups,
    /// Per group (as [`FarGroups::list`] orders them), how many of its pixels
    /// each entry is the nearest colour of: [`patch::FAR_GROUPS`] tallies of
    /// 1 KiB, had through [`memory`].
    served: Vec<[u32; 256]>,
    /// Per entry, how many changed pixels it is the nearest colour of.
    pixels: [u32; 256],
}

/// A later frame's pixels and which of them changed.
struct Changed<'a> {
    rgba: &'a [u8],
    rect: Rect,
    map: &'a ChangeMap,
}

/// A frame's changed pixels indexed in one palette.
struct Mapped {
    /// The indices over the frame's rectangle, row by row.
    indices: Vec<u8>,
    /// How every changed pixel matches: the true error, not the sample's,
    /// and the far pixels.
    tally: Tally,
    /// Whether the pixels written as the colour the GIF already shows are
    /// transparent.
    hide: bool,
}

/// A frame encoded but not yet taken: its block, and what taking it changes.
struct Encoded {
    block: FrameBlock,
    /// The rectangle the frame writes, and its indices row by row.
    rect: Rect,
    indices: Vec<u8>,
    /// Each index's colour, [`packed`].
    colors: [u32; 256],
    /// The palette the frame is written in.
    written: Choice,
    /// The patched or new palette it is written in, to be carried once it is
    /// taken.
    carry: Option<Box<Palette>>,
}

/// What the encoder did with the frames given so far.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    /// Frames identical to the frame before, folded into its delay (not
    /// counting a changed frame that changes no colour the GIF shows, which
    /// is folded too).
    pub folded: u32,
    /// Frames written with a colour table of their own.
    pub local_palettes: u32,
    /// Of those, the frames written in the carried palette.
    pub carried_palettes: u32,
    /// Of those, the frames written in a palette patched for them: the global
    /// or the carried palette patched, or the learned one (the rest were
    /// written in a new palette made for them, exact or learned).
    pub patched_palettes: u32,
}

/// An animated GIF being encoded. See the module documentation.
pub struct GifStream {
    width: usize,
    height: usize,
    speed: i32,
    max_bytes: usize,
    global: Option<Palette>,
    /// The last local palette a frame taken was written in.
    carried: Option<Box<Palette>>,
    /// The GIF written so far (empty before the first frame).
    gif: Vec<u8>,
    /// The picture as the frames given so far leave it (RGBA).
    previous: Vec<u8>,
    /// The colour the GIF shows at each pixel after the frames written and the
    /// pending one ([`packed`]).
    shown: Vec<u32>,
    /// The last frame that changed something, encoded, held back until its
    /// delay is known.
    pending: Option<FrameBlock>,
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
    continuation: FrameBlock,
    lzw: Lzw,
    /// The last frame's LZW data, kept for its memory.
    lzw_data: Vec<u8>,
    stats: Stats,
    /// The palettes the last changed frame's pixels were matched in, in
    /// turn.
    #[cfg(test)]
    indexed: std::cell::RefCell<Vec<Choice>>,
    /// What became of each patch tried for the last changed frame, in turn
    /// (the patched or the patched learned palette), when a palette could be
    /// patched.
    #[cfg(test)]
    patching: std::cell::RefCell<Vec<(Choice, Patching)>>,
    /// The palette the last changed frame was written in (`None`: it was
    /// left with nothing to write).
    #[cfg(test)]
    written_in: std::cell::Cell<Option<Choice>>,
}

impl GifStream {
    /// A GIF of `width × height` whose palettes NeuQuant learns with sampling
    /// factor `speed` (1 best and slowest, 30 fastest), and which never grows
    /// past `max_bytes` when finished.
    pub fn new(width: u16, height: u16, speed: i32, max_bytes: usize) -> Result<Self, OutOfMemory> {
        let mut lzw = Lzw::new();
        Ok(GifStream {
            width: usize::from(width),
            height: usize::from(height),
            speed: speed.clamp(1, 30),
            max_bytes,
            global: None,
            carried: None,
            gif: Vec::new(),
            previous: Vec::new(),
            shown: Vec::new(),
            pending: None,
            pending_delay: 0,
            last_at: 0,
            played: 0,
            finished_delay: 0,
            tail: None,
            continuation: continuation_frame(&mut lzw)?,
            lzw,
            lzw_data: Vec::new(),
            stats: Stats::default(),
            #[cfg(test)]
            indexed: std::cell::RefCell::new(Vec::new()),
            #[cfg(test)]
            patching: std::cell::RefCell::new(Vec::new()),
            #[cfg(test)]
            written_in: std::cell::Cell::new(None),
        })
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
        let changed = if self.previous.is_empty() {
            None
        } else {
            changed_rect(rgba, &self.previous, self.width, self.height)
        };
        self.add_compared_frame(rgba, at, changed)
    }

    /// The picture as the frames given so far leave it (RGBA, `width ×
    /// height`), or empty before the first frame.
    pub fn previous(&self) -> &[u8] {
        &self.previous
    }

    /// [`GifStream::add_frame`] for a frame already compared with
    /// [`GifStream::previous`]: `changed` is the bounding rectangle of the
    /// pixels of `rgba` that differ from it, as [`changed_rect`] finds it
    /// (`None`: none do). Ignored for the first frame.
    pub fn add_compared_frame(
        &mut self,
        rgba: &[u8],
        at: u32,
        changed: Option<Rect>,
    ) -> Result<(), StreamError> {
        if rgba.len() != self.frame_bytes() {
            return Err(StreamError::WrongLength);
        }
        self.retract_tail();
        if self.gif.is_empty() {
            return self.start(rgba, at);
        }
        let shown = self.pending_delay.saturating_add(gap(self.last_at, at));
        let encoded = match changed {
            Some(rect) => self.sub_frame(rgba, rect)?,
            None => None,
        };
        let Some(encoded) = encoded else {
            if self.written() + self.pending_len(shown) + self.reserve() > self.max_bytes {
                return Err(StreamError::Full);
            }
            self.pending_delay = shown;
            self.last_at = at;
            match changed {
                Some(rect) => self.keep_picture(rgba, rect),
                None => self.stats.folded += 1,
            }
            return Ok(());
        };
        let finished =
            self.written() + self.pending_len(shown) + encoded.block.len() + self.reserve();
        if finished > self.max_bytes {
            return Err(StreamError::Full);
        }
        let pending = self.pending_len(shown);
        memory::reserve(&mut self.gif, pending)?;
        self.write_pending(shown);
        match encoded.written {
            Choice::Carried => self.stats.carried_palettes += 1,
            Choice::Patched | Choice::PatchedLearned => self.stats.patched_palettes += 1,
            Choice::Global | Choice::Exact | Choice::Learned => {}
        }
        if encoded.written != Choice::Global {
            self.stats.local_palettes += 1;
        }
        self.last_at = at;
        if let Some(rect) = changed {
            self.keep_picture(rgba, rect);
        }
        self.take(encoded);
        Ok(())
    }

    /// The GIF as it would be if the recording ended at `end` (the last frame
    /// is shown until then): its bytes, valid until the next call. The stream
    /// stays open. Refused with [`StreamError::Full`], changing nothing, when
    /// that GIF would pass the size limit.
    pub fn finish(&mut self, end: u32) -> Result<&[u8], StreamError> {
        self.retract_tail();
        if self.gif.is_empty() {
            return Err(StreamError::NoFrames);
        }
        let shown = self.pending_delay.saturating_add(gap(self.last_at, end));
        if self.written() + self.pending_len(shown) + 1 > self.max_bytes {
            return Err(StreamError::Full);
        }
        let ending = self.pending_len(shown) + 1;
        memory::reserve(&mut self.gif, ending)?;
        let mark = self.gif.len();
        let mut delay = self.played;
        if let Some(frame) = self.pending.as_ref() {
            write_frame(&mut self.gif, frame, &self.continuation, shown);
            delay = delay.saturating_add(shown);
        }
        self.gif.push(TRAILER);
        self.tail = Some(mark);
        self.finished_delay = delay;
        Ok(&self.gif)
    }

    /// How long the GIF [`GifStream::finish`] last wrote plays: the sum of its
    /// delays, in hundredths of a second (saturating). `None` unless `finish`
    /// was the last call that changed the stream.
    pub fn finished_delay(&self) -> Option<u32> {
        self.tail.map(|_| self.finished_delay)
    }

    /// The size of the GIF finished just after the last frame given (0 before
    /// the first): what [`GifStream::finish`] at the last frame's time writes.
    pub fn finished_len(&self) -> usize {
        if self.gif.is_empty() {
            return 0;
        }
        self.written() + self.pending_len(self.pending_delay.saturating_add(MIN_DELAY_CS)) + 1
    }

    /// Learn the global palette, write the header and hold the first frame.
    fn start(&mut self, rgba: &[u8], at: u32) -> Result<(), StreamError> {
        let pixels = self.width * self.height;
        let mut indices = memory::filled(pixels, 0)?;
        let mut previous = Vec::new();
        memory::reserve_exact(&mut previous, rgba.len())?;
        previous.extend_from_slice(rgba);
        let shown = memory::filled(pixels, 0)?;
        let mut palette = Palette::learn(self.speed, rgba)?;
        let header = blocks::header(
            self.width as u16,
            self.height as u16,
            &palette.color_table(),
        );
        let all = Rect {
            left: 0,
            top: 0,
            width: self.width,
            height: self.height,
        };
        for (row, pixels) in indices
            .chunks_exact_mut(self.width)
            .zip(rgba.as_chunks::<RGBA>().0.chunks_exact(self.width))
        {
            for (index, pixel) in row.iter_mut().zip(pixels) {
                *index = palette.match_pixel(pixel).0;
            }
        }
        let encoded = self.encode(all, indices, None, &palette, Choice::Global)?;
        if header.len() + encoded.block.len() + self.reserve() > self.max_bytes {
            return Err(StreamError::Full);
        }
        self.global = Some(palette);
        self.gif = header;
        self.last_at = at;
        self.previous = previous;
        self.shown = shown;
        self.take(encoded);
        Ok(())
    }

    /// The bytes [`GifStream::finish`] last wrote, until the next call.
    pub fn finish_bytes(&self) -> Option<&[u8]> {
        self.tail?;
        Some(&self.gif)
    }

    /// Bytes written so far, not counting an ending [`GifStream::finish`] wrote.
    fn written(&self) -> usize {
        self.tail.unwrap_or(self.gif.len())
    }

    /// The bytes the pending frame takes when written with `delay`, its
    /// continuation frames included.
    fn pending_len(&self, delay: u32) -> usize {
        self.pending.as_ref().map_or(0, |frame| {
            frame.len() + continuations(delay) * self.continuation.len()
        })
    }

    /// Room kept for the trailer and the pending frame's continuation frames.
    fn reserve(&self) -> usize {
        1 + RESERVED_CONTINUATIONS * self.continuation.len()
    }

    /// Take off the ending [`GifStream::finish`] wrote.
    fn retract_tail(&mut self) {
        if let Some(mark) = self.tail.take() {
            self.gif.truncate(mark);
        }
    }

    /// Keep the pixels of `rect` as the picture later frames are compared with.
    fn keep_picture(&mut self, rgba: &[u8], rect: Rect) {
        for y in rect.top..rect.top + rect.height {
            let span = row_span(self.width, rect, y);
            self.previous[span.clone()].copy_from_slice(&rgba[span]);
        }
    }

    /// Make `encoded` the pending frame, its colours the ones shown, and the
    /// new palette it is written in (if it is) the carried palette.
    fn take(&mut self, encoded: Encoded) {
        if encoded.carry.is_some() {
            self.carried = encoded.carry;
        }
        let rect = encoded.rect;
        for (y, row) in (rect.top..).zip(encoded.indices.chunks_exact(rect.width)) {
            let shown = &mut self.shown[pixel_span(self.width, rect, y)];
            for (color, &index) in shown.iter_mut().zip(row) {
                if index != TRANSPARENT_INDEX {
                    *color = encoded.colors[usize::from(index)];
                }
            }
        }
        self.pending = Some(encoded.block);
        self.pending_delay = 0;
    }

    /// Index the changed pixels of `frame` with `palette`, a pixel unchanged
    /// from the frame before transparent, into `indices` (over `frame.rect`,
    /// row by row); with `HIDE`, a pixel written as the colour the GIF already
    /// shows there (`colors` are the palette's, [`packed`]) transparent too.
    /// Returns the tally: the true error, the squared error of the colour
    /// every changed pixel is written as (a pixel written transparent because
    /// the GIF shows that colour already included), summed, and the far
    /// pixels.
    fn index_rect<const HIDE: bool>(
        &self,
        palette: &mut Palette,
        colors: &[u32; 256],
        frame: &Changed<'_>,
        indices: &mut [u8],
    ) -> Tally {
        let rect = frame.rect;
        let (mut total, mut far, mut far_error) = (0u64, 0u32, 0u64);
        for (y, out) in (rect.top..).zip(indices.chunks_exact_mut(rect.width)) {
            let row = frame.rgba[row_span(self.width, rect, y)]
                .as_chunks::<RGBA>()
                .0;
            let shown = &self.shown[pixel_span(self.width, rect, y)];
            for (w, &word) in frame.map.row(y - rect.top).iter().enumerate() {
                let columns = w * WORD..(w * WORD + WORD).min(rect.width);
                let out = &mut out[columns.clone()];
                if word == 0 {
                    out.fill(TRANSPARENT_INDEX);
                    continue;
                }
                let pixels = row[columns.clone()].iter().zip(&shown[columns]);
                for (k, (index, (pixel, &color))) in out.iter_mut().zip(pixels).enumerate() {
                    *index = if word >> k & 1 == 0 {
                        TRANSPARENT_INDEX
                    } else {
                        let (found, error) = palette.match_pixel(pixel);
                        total += u64::from(error);
                        if error > FAR_ERROR {
                            far += 1;
                            far_error += u64::from(error);
                        }
                        if HIDE && colors[usize::from(found)] == color {
                            TRANSPARENT_INDEX
                        } else {
                            found
                        }
                    };
                }
            }
        }
        Tally {
            error: total,
            far,
            far_error,
            far_cells: None,
        }
    }

    /// Which pixels of `rect` differ from the frame before.
    fn change_map(&self, rgba: &[u8], rect: Rect) -> Result<ChangeMap, OutOfMemory> {
        let rows = (rect.top..rect.top + rect.height).map(|y| {
            let span = row_span(self.width, rect, y);
            (&rgba[span.clone()], &self.previous[span])
        });
        ChangeMap::new(rect.width, rect.height, rows)
    }

    /// Call `found` with the position in the frame (a pixel offset) of each
    /// changed pixel of `rect` that a stratified sample of one in `stride`
    /// takes ([`stratified_sample`], with `offsets`).
    fn sampled_positions(
        &self,
        rect: Rect,
        map: &ChangeMap,
        (stride, offsets): (usize, Offsets),
        mut found: impl FnMut(usize),
    ) {
        map.select(stratified_sample(map.total(), stride, offsets), |y, x| {
            found((rect.top + y) * self.width + rect.left + x);
        });
    }

    /// The positions of the decision sample's pixels: at most
    /// [`DECISION_SAMPLES`] of the changed pixels of `rect`.
    fn decision_sample(&self, rect: Rect, map: &ChangeMap) -> Result<Vec<usize>, OutOfMemory> {
        let stride = map.total().div_ceil(DECISION_SAMPLES).max(1);
        let mut positions = Vec::new();
        memory::reserve_exact(&mut positions, map.total().div_ceil(stride))?;
        self.sampled_positions(rect, map, (stride, Offsets::Hashed), |at| {
            positions.push(at);
        });
        Ok(positions)
    }

    /// How `palette` fits the pixels of `rgba` at `positions`.
    fn fit(&self, palette: &mut Palette, rgba: &[u8], positions: &[usize]) -> Fit {
        let pixels = rgba.as_chunks::<RGBA>().0;
        let mut fit = Fit::default();
        for &at in positions {
            let (index, error) = palette.match_pixel(&pixels[at]);
            fit.error += u64::from(error);
            if error > FAR_ERROR {
                fit.far += 1;
                fit.far_error += u64::from(error);
            }
            fit.shown += usize::from(palette.packed_color(index) == self.shown[at]);
        }
        fit
    }

    /// The colours of the changed pixels of `rect` when there are at most
    /// [`PALETTE_COLORS`] of them, else `None` (found at the first colour past
    /// that, so the cost is bounded by the changed pixels).
    fn changed_colours(&self, rgba: &[u8], rect: Rect, map: &ChangeMap) -> Option<ColourSet> {
        let mut set = ColourSet::new();
        let mut last = None;
        for y in rect.top..rect.top + rect.height {
            let row = rgba[row_span(self.width, rect, y)].as_chunks::<RGBA>().0;
            for (w, &word) in map.row(y - rect.top).iter().enumerate() {
                let mut bits = word;
                while bits != 0 {
                    let pixel = &row[w * WORD + bits.trailing_zeros() as usize];
                    bits &= bits - 1;
                    let color = [pixel[0], pixel[1], pixel[2]];
                    if last != Some(color) {
                        set.insert(color)?;
                        last = Some(color);
                    }
                }
            }
        }
        Some(set)
    }

    /// A palette NeuQuant learns from the changed pixels of `rect` alone,
    /// from a stratified sample of at most [`LOCAL_PALETTE_SAMPLES`] × `speed`
    /// of them.
    fn learned_palette(
        &self,
        rgba: &[u8],
        rect: Rect,
        map: &ChangeMap,
    ) -> Result<Box<Palette>, OutOfMemory> {
        let changed = map.total();
        let sampled = LOCAL_PALETTE_SAMPLES * self.speed.unsigned_abs() as usize;
        let stride = changed.div_ceil(sampled).max(1);
        let pixels = rgba.as_chunks::<RGBA>().0;
        let mut learn_from = Vec::new();
        memory::reserve_exact(&mut learn_from, changed.div_ceil(stride) * RGBA)?;
        self.sampled_positions(rect, map, (stride, Offsets::Spread), |at| {
            learn_from.extend_from_slice(&pixels[at]);
        });
        Ok(Box::new(Palette::learn(self.speed, &learn_from)?))
    }

    /// Whether, with `fit` on a sample of `samples` pixels, the pixels written
    /// as the colour the GIF already shows are written transparent: when more
    /// than [`SHOWN_SHARE`] of the sample's are.
    fn hides(fit: &Fit, samples: usize) -> bool {
        let (share, of) = SHOWN_SHARE;
        fit.shown * of > samples * share
    }

    /// The changed pixels of `frame` indexed in `palette`, with the pixels
    /// written as the colour the GIF already shows transparent when `hide`,
    /// and their true error.
    fn index_in(
        &self,
        palette: &mut Palette,
        hide: bool,
        frame: &Changed<'_>,
    ) -> Result<Mapped, OutOfMemory> {
        let colors = palette.packed_colors();
        let mut indices = memory::filled(frame.rect.width * frame.rect.height, 0)?;
        let tally = if hide {
            self.index_rect::<true>(palette, &colors, frame, &mut indices)
        } else {
            self.index_rect::<false>(palette, &colors, frame, &mut indices)
        };
        Ok(Mapped {
            indices,
            tally,
            hide,
        })
    }

    /// The changed pixels of `rect` encoded as a frame (see the module
    /// documentation for the palette); `None` when, in the palette chosen,
    /// every one of them shows the colour the GIF already shows.
    fn sub_frame(&mut self, rgba: &[u8], rect: Rect) -> Result<Option<Encoded>, OutOfMemory> {
        let mut global = self
            .global
            .take()
            .expect("the palette is learned before any frame");
        let mut carried = self.carried.take();
        let encoded = self.sub_frame_with(&mut global, carried.as_deref_mut(), rgba, rect);
        self.global = Some(global);
        self.carried = carried;
        encoded
    }

    /// [`GifStream::sub_frame`] with the global and the carried palette taken
    /// out of the stream.
    fn sub_frame_with(
        &mut self,
        global: &mut Palette,
        carried: Option<&mut Palette>,
        rgba: &[u8],
        rect: Rect,
    ) -> Result<Option<Encoded>, OutOfMemory> {
        let map = self.change_map(rgba, rect)?;
        let sample = self.decision_sample(rect, &map)?;
        let frame = Changed {
            rgba,
            rect,
            map: &map,
        };
        let mut set = Candidates {
            global,
            carried,
            patched: None,
            new: None,
            patched_learned: None,
            exact: None,
            fits: [None; 6],
            full: Default::default(),
        };
        #[cfg(test)]
        {
            self.indexed.borrow_mut().clear();
            self.patching.borrow_mut().clear();
            self.written_in.set(None);
        }
        let first = self.predict(&mut set, &frame, &sample)?;
        let mapped = self.index_choice(&mut set, first, &frame, &sample)?;
        let (written, mapped) = self.decide(&mut set, first, mapped, &frame, &sample)?;
        let encoded = self.encode_mapped(mapped, set.get(written), written, rect)?;
        #[cfg(test)]
        self.written_in.set(encoded.as_ref().map(|_| written));
        Ok(encoded.map(|mut encoded| {
            encoded.carry = match written {
                Choice::Patched => set.patched.take(),
                Choice::Exact | Choice::Learned => set.new.take(),
                Choice::PatchedLearned => set.patched_learned.take(),
                Choice::Global | Choice::Carried => None,
            };
            encoded
        }))
    }

    /// `choice`'s palette for `frame` (a new one made when first asked for);
    /// `None` for the carried palette when there is none, for the patched one
    /// until it is made, and for whichever of the exact and the learned
    /// palette the frame's colours do not call for.
    fn candidate<'c>(
        &self,
        set: &'c mut Candidates<'_>,
        choice: Choice,
        frame: &Changed<'_>,
    ) -> Result<Option<&'c mut Palette>, OutOfMemory> {
        Ok(match choice {
            Choice::Global => Some(&mut *set.global),
            Choice::Carried => set.carried.as_deref_mut(),
            Choice::Patched => set.patched.as_deref_mut(),
            Choice::PatchedLearned => set.patched_learned.as_deref_mut(),
            Choice::Exact | Choice::Learned => {
                if set.exact.is_none() {
                    if let Some(colours) = self.changed_colours(frame.rgba, frame.rect, frame.map) {
                        set.new = Some(Box::new(Palette::of(colours.colors)?));
                    }
                    set.exact = Some(set.new.is_some());
                }
                if set.exact != Some(choice == Choice::Exact) {
                    return Ok(None);
                }
                if set.new.is_none() {
                    set.new = Some(self.learned_palette(frame.rgba, frame.rect, frame.map)?);
                }
                set.new.as_deref_mut()
            }
        })
    }

    /// How `choice`'s palette fits the decision sample at `sample` (measured
    /// once); `None` for a palette that is not there.
    fn sample_fit(
        &self,
        set: &mut Candidates<'_>,
        choice: Choice,
        frame: &Changed<'_>,
        sample: &[usize],
    ) -> Result<Option<Fit>, OutOfMemory> {
        if let Some(fit) = set.fits[choice as usize] {
            return Ok(Some(fit));
        }
        let Some(palette) = self.candidate(set, choice, frame)? else {
            return Ok(None);
        };
        let fit = self.fit(palette, frame.rgba, sample);
        set.fits[choice as usize] = Some(fit);
        Ok(Some(fit))
    }

    /// The palette tried first, from the decision sample ([`Fit::good`]): the
    /// global or else the carried palette when it looks good enough; else the
    /// exact palette when the changed pixels hold few enough colours; else, of
    /// the global and the carried palette, the one of least error on the
    /// sample that a patch looks able to make good enough ([`Fit::patchable`]:
    /// its full pass finds the far pixels a patch needs, and no palette is
    /// learned); else the learned palette when it looks good enough, or the
    /// one of the three of least error on the sample, the earlier in the order
    /// among equals.
    fn predict(
        &self,
        set: &mut Candidates<'_>,
        frame: &Changed<'_>,
        sample: &[usize],
    ) -> Result<Choice, OutOfMemory> {
        let (samples, changed) = (sample.len(), frame.map.total());
        let mut least = (Choice::Learned, u64::MAX);
        let mut base = None;
        for choice in BASES {
            let Some(fit) = self.sample_fit(set, choice, frame, sample)? else {
                continue;
            };
            if fit.good(samples, changed) {
                return Ok(choice);
            }
            if fit.error < least.1 {
                least = (choice, fit.error);
            }
            if fit.patchable(samples) && base.is_none_or(|(_, error)| fit.error < error) {
                base = Some((choice, fit.error));
            }
        }
        if self.candidate(set, Choice::Exact, frame)?.is_some() {
            return Ok(Choice::Exact);
        }
        if let Some((choice, _)) = base {
            return Ok(choice);
        }
        let fit = self
            .sample_fit(set, Choice::Learned, frame, sample)?
            .expect("a palette is learned");
        if fit.good(samples, changed) || fit.error < least.1 {
            return Ok(Choice::Learned);
        }
        Ok(least.0)
    }

    /// The changed pixels of `frame` indexed in `choice`'s palette (which is
    /// there), the pixels written as the colour the GIF already shows
    /// transparent when the palette's fit on the decision sample says so.
    fn index_choice(
        &self,
        set: &mut Candidates<'_>,
        choice: Choice,
        frame: &Changed<'_>,
        sample: &[usize],
    ) -> Result<Mapped, OutOfMemory> {
        let fit = self.sample_fit(set, choice, frame, sample)?;
        let hide = fit.is_some_and(|fit| Self::hides(&fit, sample.len()));
        let palette = self
            .candidate(set, choice, frame)?
            .expect("a palette tried is there");
        #[cfg(test)]
        self.indexed.borrow_mut().push(choice);
        self.index_in(palette, hide, frame)
    }

    /// The palette `frame` is written in, and its indices, given `first` (the
    /// prediction) matched as `mapped`: `first` when it is good enough; else
    /// each other palette in the order is tried ([`GifStream::try_choice`]),
    /// and one that is good enough, or has less true error than the best so
    /// far (a tie keeps the palette matched already), becomes the best, and is
    /// written at once when good enough; when none is, the one of least true
    /// error.
    fn decide(
        &self,
        set: &mut Candidates<'_>,
        first: Choice,
        mapped: Mapped,
        frame: &Changed<'_>,
        sample: &[usize],
    ) -> Result<(Choice, Mapped), OutOfMemory> {
        let limit = mean_limit(frame.map.total());
        set.record(first, mapped.tally);
        let mut best = (first, mapped);
        for choice in CHOICES {
            if best.1.tally.good(limit) {
                break;
            }
            if choice == first {
                continue;
            }
            let Some(mapped) = self.try_choice(set, choice, frame, sample, &best)? else {
                continue;
            };
            if mapped.tally.good(limit) || mapped.tally.error < best.1.tally.error {
                best = (choice, mapped);
            }
        }
        Ok(best)
    }

    /// `choice`'s palette matched against `frame` when it may be written
    /// instead of `best` (not good enough): the exact palette (good enough)
    /// and a patched palette, once made ([`GifStream::make_patch`]), are
    /// matched at once; any other has its true error summed first only until
    /// it shows it is not good enough, has no less true error than `best` and
    /// cannot be patched ([`GifStream::error_past`]), and is matched only when
    /// good enough or of less true error (a full sum of the global, the
    /// carried or the learned palette kept for a patch).
    fn try_choice(
        &self,
        set: &mut Candidates<'_>,
        choice: Choice,
        frame: &Changed<'_>,
        sample: &[usize],
        best: &(Choice, Mapped),
    ) -> Result<Option<Mapped>, OutOfMemory> {
        let at_once = match choice {
            Choice::Patched | Choice::PatchedLearned => {
                self.make_patch(set, choice, frame, best)?
            }
            Choice::Exact => self.candidate(set, choice, frame)?.is_some(),
            Choice::Global | Choice::Carried | Choice::Learned => false,
        };
        if at_once {
            return self.index_choice(set, choice, frame, sample).map(Some);
        }
        if !matches!(choice, Choice::Global | Choice::Carried | Choice::Learned) {
            return Ok(None);
        }
        let Some(palette) = self.candidate(set, choice, frame)? else {
            return Ok(None);
        };
        let stop = Stop {
            best: best.1.tally.error,
            limit: mean_limit(frame.map.total()),
            base: is_base(choice),
        };
        let Some(tally) = self.error_past(palette, frame, &stop) else {
            return Ok(None);
        };
        set.record(choice, tally);
        if !tally.good(stop.limit) && tally.error >= stop.best {
            return Ok(None);
        }
        self.index_choice(set, choice, frame, sample).map(Some)
    }

    /// Make `which` patched palette for `frame` ([`patch::patch`]): the
    /// patched one from the global or the carried palette, the patched
    /// learned one from the learned palette: of those a patch could make good
    /// enough ([`Candidates::patch_bases`]), the first whose far pixels fall
    /// in at most [`patch::FAR_GROUPS`] cells ([`GifStream::survey`]), with
    /// the pixels each of its entries serves, of each group and in all.
    /// Whether one was made.
    fn make_patch(
        &self,
        set: &mut Candidates<'_>,
        which: Choice,
        frame: &Changed<'_>,
        best: &(Choice, Mapped),
    ) -> Result<bool, OutOfMemory> {
        let bases: &[Choice] = if which == Choice::Patched {
            &BASES
        } else {
            &[Choice::Learned]
        };
        let mut surveyed = None;
        for base in set.patch_bases(mean_limit(frame.map.total()), bases) {
            let indices = (best.0 == base && !best.1.hide).then_some(&best.1.indices[..]);
            let palette = self
                .candidate(set, base, frame)?
                .expect("the palette patched is there");
            let survey = self.survey(palette, frame, indices)?;
            if survey.groups.list().is_some() {
                surveyed = Some((base, survey));
                break;
            }
        }
        let Some((base, survey)) = surveyed else {
            return Ok(false);
        };
        let groups = survey.groups.list().expect("few enough cells");
        let palette = self
            .candidate(set, base, frame)?
            .expect("the palette patched is there");
        let outcome = patch::patch(
            &palette.colors,
            groups,
            &survey.served[..groups.len()],
            &survey.pixels,
        );
        #[cfg(test)]
        self.patching
            .borrow_mut()
            .push((which, Patching::of(&outcome)));
        let Patch::Patched {
            colors, changed, ..
        } = outcome
        else {
            return Ok(false);
        };
        let patched = Some(Box::new(palette.patched(colors, &changed)?));
        if which == Choice::Patched {
            set.patched = patched;
        } else {
            set.patched_learned = patched;
        }
        Ok(true)
    }

    /// The far pixels of `frame` in `palette`, grouped by cell, how many of
    /// each group's pixels each entry of it is the nearest colour of, and how
    /// many changed pixels each entry is the nearest colour of (counted from
    /// `indices`, the frame's indices in it with none hidden, when given),
    /// in one pass over the changed pixels.
    fn survey(
        &self,
        palette: &mut Palette,
        frame: &Changed<'_>,
        indices: Option<&[u8]>,
    ) -> Result<Survey, OutOfMemory> {
        let mut groups = FarGroups::default();
        let mut served = memory::filled(patch::FAR_GROUPS, [0u32; 256])?;
        let mut pixels = [0u32; 256];
        let rect = frame.rect;
        for y in rect.top..rect.top + rect.height {
            let row = frame.rgba[row_span(self.width, rect, y)]
                .as_chunks::<RGBA>()
                .0;
            for (w, &word) in frame.map.row(y - rect.top).iter().enumerate() {
                let mut bits = word;
                while bits != 0 {
                    let pixel = &row[w * WORD + bits.trailing_zeros() as usize];
                    bits &= bits - 1;
                    let (index, error) = palette.match_pixel(pixel);
                    if indices.is_none() {
                        pixels[usize::from(index)] += 1;
                    }
                    if error > FAR_ERROR {
                        if let Some(k) = groups.add([pixel[0], pixel[1], pixel[2]], error) {
                            served[k][usize::from(index)] += 1;
                        }
                    }
                }
            }
        }
        if let Some(indices) = indices {
            for &index in indices {
                pixels[usize::from(index)] += 1;
            }
            pixels[usize::from(TRANSPARENT_INDEX)] = 0;
        }
        Ok(Survey {
            groups,
            served,
            pixels,
        })
    }

    /// The tally of the changed pixels of `frame` in `palette` (no indices
    /// written), summed only until `stop` says it may stop (checked after
    /// each word of the change map): `None` when it stopped, so a palette
    /// shown of no use costs only the pixels it takes to show it.
    fn error_past(&self, palette: &mut Palette, frame: &Changed<'_>, stop: &Stop) -> Option<Tally> {
        let rect = frame.rect;
        let mut tally = Tally::default();
        let mut cells = FarCells::default();
        for y in rect.top..rect.top + rect.height {
            let row = frame.rgba[row_span(self.width, rect, y)]
                .as_chunks::<RGBA>()
                .0;
            for (w, &word) in frame.map.row(y - rect.top).iter().enumerate() {
                let mut bits = word;
                while bits != 0 {
                    let pixel = &row[w * WORD + bits.trailing_zeros() as usize];
                    bits &= bits - 1;
                    let error = palette.match_pixel(pixel).1;
                    tally.error += u64::from(error);
                    if error > FAR_ERROR {
                        tally.far += 1;
                        tally.far_error += u64::from(error);
                        cells.add(pixel);
                    }
                }
                tally.far_cells = Some(cells.count());
                if stop.stops(&tally) {
                    return None;
                }
            }
        }
        Some(tally)
    }

    /// `mapped`, indexed in `palette` (`written`'s), as a frame over `rect`;
    /// when its shown colours are hidden, over the rectangle of the pixels
    /// left (`None`: none are).
    fn encode_mapped(
        &mut self,
        mapped: Mapped,
        palette: &Palette,
        written: Choice,
        rect: Rect,
    ) -> Result<Option<Encoded>, OutOfMemory> {
        let mut indices = mapped.indices;
        let rect = if mapped.hide {
            match shrink(&mut indices, rect) {
                Some(inner) => inner,
                None => return Ok(None),
            }
        } else {
            rect
        };
        self.encode(rect, indices, Some(TRANSPARENT_INDEX), palette, written)
            .map(Some)
    }

    /// `indices` over `rect`, in `palette` (`written`'s: any but the global
    /// one is written as the frame's own colour table), as a frame block,
    /// LZW-encoded.
    fn encode(
        &mut self,
        rect: Rect,
        indices: Vec<u8>,
        transparent: Option<u8>,
        palette: &Palette,
        written: Choice,
    ) -> Result<Encoded, OutOfMemory> {
        let table = (written != Choice::Global).then(|| palette.color_table());
        let min_code_size = lzw::min_code_size(indices.iter().copied().max().unwrap_or(0));
        self.lzw_data.clear();
        self.lzw
            .encode(&indices, min_code_size, &mut self.lzw_data)?;
        let block = FrameBlock::new(
            rect,
            transparent,
            table.as_ref(),
            min_code_size,
            &self.lzw_data,
        )?;
        Ok(Encoded {
            block,
            rect,
            indices,
            colors: palette.packed_colors(),
            written,
            carry: None,
        })
    }

    /// Write the pending frame, shown for `delay`, with its continuation frames.
    fn write_pending(&mut self, delay: u32) {
        if let Some(frame) = self.pending.take() {
            write_frame(&mut self.gif, &frame, &self.continuation, delay);
            self.played = self.played.saturating_add(delay);
        }
    }
}

/// The smallest rectangle inside `rect` holding every pixel of `indices`
/// (over `rect`, row by row) that is not transparent, with `indices` cut down
/// to it; `None` when every pixel is transparent.
fn shrink(indices: &mut Vec<u8>, rect: Rect) -> Option<Rect> {
    let written = |row: &[u8]| row.iter().any(|&i| i != TRANSPARENT_INDEX);
    let top = indices.chunks_exact(rect.width).position(written)?;
    let bottom = indices.chunks_exact(rect.width).rposition(written)?;
    let (mut left, mut right) = (rect.width, 0);
    for row in indices.chunks_exact(rect.width).take(bottom + 1).skip(top) {
        if let Some(first) = row.iter().position(|&i| i != TRANSPARENT_INDEX) {
            left = left.min(first);
            right = right.max(
                row.iter()
                    .rposition(|&i| i != TRANSPARENT_INDEX)
                    .unwrap_or(first),
            );
        }
    }
    let inner = Rect {
        left: rect.left + left,
        top: rect.top + top,
        width: right - left + 1,
        height: bottom - top + 1,
    };
    if inner != rect {
        let mut to = 0;
        for y in top..=bottom {
            let from = y * rect.width + left;
            indices.copy_within(from..from + inner.width, to);
            to += inner.width;
        }
        indices.truncate(to);
    }
    Some(inner)
}

/// A frame that changes nothing and only holds the picture on screen: one
/// transparent pixel at the top left.
fn continuation_frame(lzw: &mut Lzw) -> Result<FrameBlock, OutOfMemory> {
    let min_code_size = lzw::min_code_size(TRANSPARENT_INDEX);
    let mut data = Vec::new();
    lzw.encode(&[TRANSPARENT_INDEX], min_code_size, &mut data)?;
    let pixel = Rect {
        left: 0,
        top: 0,
        width: 1,
        height: 1,
    };
    FrameBlock::new(pixel, Some(TRANSPARENT_INDEX), None, min_code_size, &data)
}

/// Write `frame` shown for `delay` hundredths of a second, then as many
/// continuation frames as the rest of the delay needs.
fn write_frame(gif: &mut Vec<u8>, frame: &FrameBlock, continuation: &FrameBlock, delay: u32) {
    let mut remaining = delay;
    frame.write(take_delay(&mut remaining), gif);
    while remaining > 0 {
        continuation.write(take_delay(&mut remaining), gif);
    }
}

#[cfg(test)]
mod tests;
