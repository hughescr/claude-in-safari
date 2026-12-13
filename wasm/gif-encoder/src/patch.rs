//! Far pixels, and patching a palette for them.
//!
//! A mean hides a small feature: when most changed pixels match a palette
//! almost exactly, a few dozen pixels of a colour far from every entry are
//! diluted under the mean rule (`stream::LOCAL_PALETTE_MSE`), and the feature
//! would be written in a wrong colour. So a palette is good enough for a frame
//! only when it also leaves at most [`FAR_PIXELS`] of the changed pixels far
//! from the colour they are written as: a squared RGB error, summed over the
//! channels, above [`FAR_ERROR`] ("plainly a different colour, not a shade
//! off"). Every full pass over a frame's changed pixels counts them in its
//! [`Tally`], from the error each match reports anyway (one compare per pixel;
//! measured, a call in the loop for the rare far pixel cost 2.5 ms a frame on
//! a scrolled photo, counting in locals nothing). The palette a patch starts
//! from has its far pixels grouped by the cell of RGB space they fall in
//! ([`cell_of`]: the 32 × 32 × 32 cells of `cells.rs`), at most
//! [`FAR_GROUPS`] groups ([`FarGroups`]), in a pass of their own: each group a
//! pixel count, the sums of their channels and squares, their cost (the sum
//! of their squared errors in the palette), and how many of its pixels each
//! entry of the palette is the nearest colour of. A palette is patched only
//! when its pixels that are not far are within the mean rule: their squared
//! error, summed, at most the limit for all of the frame's changed pixels,
//! the far ones counted in the limit ([`Tally::patchable`]).
//!
//! [`patch`] makes a palette that holds those colours from one that lacks
//! them, without learning a palette from scratch: groups are taken in order of
//! cost (the lower cell first among equals); each takes a free entry when the
//! palette has fewer than 255 colours, else the entry freed by the cheapest
//! merge of two entries by Ward's criterion, `nᵢ·nⱼ / (nᵢ + nⱼ) · d(i, j)²`,
//! and is given the group's mean colour when its cost is more than the
//! merge's. `n` is the changed pixels each entry serves: at first those it is
//! the nearest colour of, counted exactly in the frame; a group's far pixels
//! then leave the entries that were their nearest for the colour that takes
//! them (the entry the group is given, or the colour added that serves a
//! group skipped), and a merged entry serves the pixels of both (Ward's own
//! convention, not a match again), in their weighted mean, kept in the entry
//! of more pixels; an entry that serves no changed pixel costs nothing to
//! free. It stops at the first group whose cost does not pay for an entry (nor
//! does any after it), and gives up ([`Patch::Capped`]) when more than
//! [`MAX_PATCHES`] groups would be given one. A group a colour already added
//! serves is skipped: its cost against that colour, taken from its sums (an
//! upper bound on what its pixels lose with it), is within [`FAR_ERROR`] a
//! pixel, or does not pay for an entry. Counts and errors are integers, merge
//! costs IEEE doubles (the same on every target), and every choice has a
//! fixed tie rule, so a patch is the same wherever it runs. The palette
//! patched is then matched exactly, like any other, and is written only if
//! the rule chooses it.

use crate::cells::cell_of;

/// A changed pixel whose squared RGB error from the colour it is written as,
/// summed over the channels, is above this is far: as far as an error of 64
/// levels on every channel (a distance of 111). Measured on what the encoder
/// wrote before the far test (2056 × 1238, quality 10, in the palette each
/// frame was written in, against the box-averaged input), the most pixels of
/// one frame past it: text and video pages 0, a scrolled photo page 1, a wiki
/// page 7 (49 past 8,192 and 2 past 16,384); and 1,598 in the one real scroll
/// frame written in a carried palette that lacked a colour it scrolled into
/// view. A red line on grey is 43,000 to 49,000 from it.
pub const FAR_ERROR: u32 = 3 * 64 * 64;

/// The most far pixels a palette that is good enough leaves in a frame: over
/// twice the most measured in a frame the mean rule accepted (7, see
/// [`FAR_ERROR`]), so photo and video frames written in the global palette
/// before are written in it still.
pub const FAR_PIXELS: u32 = 16;

/// The most cells the far pixels of a frame are grouped in; past it the
/// palette is not patched (too many colours are missing: a new palette is
/// learned).
pub const FAR_GROUPS: usize = 64;

/// The most groups one patch adds a colour for; when more would pay, a new
/// palette is learned instead. A group is skipped once a colour added for
/// another brings it within [`FAR_ERROR`] on the whole, so the colours added
/// are about that far from each other or farther: few such colours fit in RGB
/// space (a greedy search on a grid finds 25 farther apart than it), and a
/// frame that lacks over 16 of them is a new scene, for which a palette is
/// learned.
pub const MAX_PATCHES: usize = 16;

/// The most colours a palette holds (the index after the last is the
/// transparent one).
const PALETTE_COLORS: usize = 255;

/// Slots of the open-addressed table that finds a cell's group: twice
/// [`FAR_GROUPS`], so a probe always meets an empty slot.
const SLOTS: usize = 2 * FAR_GROUPS;

/// The far pixels of a frame that fall in one cell.
///
/// Every sum is wide enough for a whole frame of one colour: a frame holds
/// at most 2²⁷ pixels (`MAX_FRAME_BYTES` in `lib.rs`), so `pixels` stays
/// below 2³², each channel's sum below 2²⁷ · 255 < 2³⁵, `squares` below
/// 2²⁷ · 3 · 255² < 2⁴⁵ and `cost` below 2²⁷ · 3 · 255² as well (each error
/// is at most 3 · 255²); a channel's sum needs a `u64` (in a `u32`, the sum
/// with the mean's rounding term wraps past 16,810,048 pixels of 255).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Group {
    /// The cell ([`cell_of`]).
    pub cell: u16,
    /// How many far pixels fall in it.
    pub pixels: u32,
    /// Their red, green and blue, summed.
    pub sum: [u64; 3],
    /// Their channels squared, summed.
    pub squares: u64,
    /// Their squared errors in the palette, summed.
    pub cost: u64,
}

const NO_GROUP: Group = Group {
    cell: 0,
    pixels: 0,
    sum: [0; 3],
    squares: 0,
    cost: 0,
};

impl Group {
    fn add(&mut self, pixel: [u8; 3], error: u32) {
        self.pixels += 1;
        for (sum, &c) in self.sum.iter_mut().zip(&pixel) {
            *sum += u64::from(c);
        }
        self.squares += pixel
            .iter()
            .map(|&c| u64::from(c) * u64::from(c))
            .sum::<u64>();
        self.cost += u64::from(error);
    }

    /// The mean colour of its pixels, each channel rounded half up.
    pub fn mean(&self) -> [u8; 3] {
        let n = u64::from(self.pixels.max(1));
        self.sum.map(|s| ((s + n / 2) / n) as u8)
    }

    /// The squared error of its pixels from `color`, summed: from the sums,
    /// `Σ|p|² − 2 c·Σp + n|c|²` (each term below 2⁴⁷ for a whole frame, so
    /// the signed sum fits with room to spare).
    fn cost_at(&self, color: [u8; 3]) -> u64 {
        let cross: i128 = (0..3)
            .map(|c| i128::from(color[c]) * i128::from(self.sum[c]))
            .sum();
        let norm: i128 = color.iter().map(|&c| i128::from(c) * i128::from(c)).sum();
        let total = i128::from(self.squares) - 2 * cross + i128::from(self.pixels) * norm;
        u64::try_from(total).unwrap_or(0)
    }
}

/// The far pixels of a frame grouped by cell, at most [`FAR_GROUPS`] groups.
#[derive(Clone)]
pub struct FarGroups {
    /// Per slot: 0, or 1 + the index of the group of the cell it holds.
    slots: [u8; SLOTS],
    groups: [Group; FAR_GROUPS],
    len: usize,
    /// Whether a far pixel fell in a cell past the first [`FAR_GROUPS`].
    overflowed: bool,
}

impl Default for FarGroups {
    fn default() -> Self {
        FarGroups {
            slots: [0; SLOTS],
            groups: [NO_GROUP; FAR_GROUPS],
            len: 0,
            overflowed: false,
        }
    }
}

impl FarGroups {
    /// Count a far pixel, `pixel`, of squared error `error`: the index of its
    /// group in [`FarGroups::list`], or `None` once the far pixels fell in
    /// more than [`FAR_GROUPS`] cells.
    pub fn add(&mut self, pixel: [u8; 3], error: u32) -> Option<usize> {
        if self.overflowed {
            return None;
        }
        let cell = cell_of(pixel) as u16;
        let bits = SLOTS.trailing_zeros();
        let mut slot = (u32::from(cell).wrapping_mul(0x9E37_79B1) >> (32 - bits)) as usize;
        let k = loop {
            match usize::from(self.slots[slot]) {
                0 => {
                    if self.len == FAR_GROUPS {
                        self.overflowed = true;
                        return None;
                    }
                    self.groups[self.len] = Group { cell, ..NO_GROUP };
                    self.len += 1;
                    self.slots[slot] = self.len as u8;
                    break self.len - 1;
                }
                k if self.groups[k - 1].cell == cell => break k - 1,
                _ => slot = (slot + 1) % SLOTS,
            }
        };
        self.groups[k].add(pixel, error);
        Some(k)
    }

    /// The groups, in the order their cells were first met; `None` when the
    /// far pixels fell in more than [`FAR_GROUPS`] cells.
    pub fn list(&self) -> Option<&[Group]> {
        (!self.overflowed).then_some(&self.groups[..self.len])
    }
}

/// How one palette matches every changed pixel of a frame: counted in the
/// pass itself, in locals (a far pixel adds to two of them, no call in the
/// loop); its far pixels are grouped ([`FarGroups`]) in a pass of their own,
/// only for a palette a patch starts from.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Tally {
    /// The squared error of the colours the pixels are written as, summed over
    /// their channels: the true error.
    pub error: u64,
    /// How many are far ([`FAR_ERROR`]).
    pub far: u32,
    /// The far pixels' share of `error`.
    pub far_error: u64,
    /// How many cells the far pixels fall in, when the pass counted them
    /// ([`FarCells`]).
    pub far_cells: Option<u32>,
}

impl Tally {
    /// The true error of the pixels that are not far.
    pub fn near(&self) -> u64 {
        self.error - self.far_error
    }

    /// Whether the palette is good enough for the frame: within the mean rule
    /// (`limit`, the true error at the threshold for the frame's changed
    /// pixels) and leaving at most [`FAR_PIXELS`] far.
    pub fn good(&self, limit: u64) -> bool {
        self.error <= limit && self.far <= FAR_PIXELS
    }

    /// Whether the far pixels are known to fall in more than [`FAR_GROUPS`]
    /// cells, too many to patch.
    pub fn too_scattered(&self) -> bool {
        self.far_cells
            .is_some_and(|cells| cells as usize > FAR_GROUPS)
    }

    /// Whether a patch could make the palette good enough, as far as the
    /// tally tells: it is not, some pixels are far, the squared error of the
    /// others, summed, is within `limit` (the mean rule's for all of the
    /// frame's changed pixels, far ones included), and the far ones are not
    /// known to fall in more than [`FAR_GROUPS`] cells.
    pub fn patchable(&self, limit: u64) -> bool {
        !self.good(limit) && self.far > 0 && self.near() <= limit && !self.too_scattered()
    }
}

/// The cells of RGB space far pixels fell in, a bit each: counted inline in
/// a pass that may stop early, so it stops once the far pixels are too
/// scattered to patch.
pub struct FarCells {
    seen: [u64; 512],
    count: u32,
}

impl Default for FarCells {
    fn default() -> Self {
        FarCells {
            seen: [0; 512],
            count: 0,
        }
    }
}

impl FarCells {
    /// Note the cell of a far pixel, `pixel`.
    #[inline(always)]
    pub fn add(&mut self, pixel: &[u8; 4]) {
        let cell = cell_of([pixel[0], pixel[1], pixel[2]]);
        let (word, bit) = (cell / 64, cell % 64);
        self.count += (!self.seen[word] >> bit & 1) as u32;
        self.seen[word] |= 1 << bit;
    }

    /// How many cells were noted.
    pub fn count(&self) -> u32 {
        self.count
    }
}

/// What [`patch`] made.
#[derive(Debug, PartialEq, Eq)]
pub enum Patch {
    /// No group pays for an entry: there is nothing to patch.
    Nothing,
    /// More than [`MAX_PATCHES`] groups pay for one: a new palette is learned
    /// instead.
    Capped,
    /// The palette patched: its colours (as many as before, or more), which
    /// entries changed or were added, and how many patches took the entry of a
    /// merge (the rest took a free one).
    Patched {
        colors: Vec<[u8; 3]>,
        changed: Box<[bool; 256]>,
        merges: usize,
    },
}

/// The squared distance between two colours, summed over the channels.
fn distance(a: [u8; 3], b: [u8; 3]) -> u64 {
    (0..3).map(|c| u64::from(a[c].abs_diff(b[c])).pow(2)).sum()
}

/// The entries a full palette frees most cheaply by Ward's criterion: the
/// entry kept (`None` when the entry freed is used by no pixel, which costs
/// nothing), the entry freed, and the cost.
struct Merge {
    keep: Option<usize>,
    free: usize,
    cost: f64,
}

/// The cheapest [`Merge`] of the palette `colors`, whose entries serve
/// `pixels` changed pixels each: the first entry no pixel uses, else the pair
/// of least `nᵢ·nⱼ / (nᵢ + nⱼ) · d²` (the first among equals), the entry with
/// more pixels kept (the first among equals). `nᵢ·nⱼ` is below 2⁵⁴ (each at
/// most a frame's 2²⁷ pixels), exact in a `u64`.
fn cheapest_merge(colors: &[[u8; 3]], pixels: &[u64]) -> Merge {
    if let Some(free) = pixels.iter().position(|&n| n == 0) {
        return Merge {
            keep: None,
            free,
            cost: 0.0,
        };
    }
    let mut best = Merge {
        keep: Some(0),
        free: 1,
        cost: f64::INFINITY,
    };
    for i in 0..colors.len() {
        for j in i + 1..colors.len() {
            let (ni, nj) = (pixels[i], pixels[j]);
            let cost = (ni * nj) as f64 / (ni + nj) as f64 * distance(colors[i], colors[j]) as f64;
            if cost < best.cost {
                let (keep, free) = if nj > ni { (j, i) } else { (i, j) };
                best = Merge {
                    keep: Some(keep),
                    free,
                    cost,
                };
            }
        }
    }
    best
}

/// Sort `items` by `key`, keeping equals in order: an insertion sort, for the
/// short lists here (at most [`FAR_GROUPS`] groups, two palettes), which
/// costs the module a few bytes where the standard sorts cost kilobytes each.
pub fn sort_short<T, K: Ord>(items: &mut [T], key: impl Fn(&T) -> K) {
    for i in 1..items.len() {
        let mut j = i;
        while j > 0 && key(&items[j - 1]) > key(&items[j]) {
            items.swap(j - 1, j);
            j -= 1;
        }
    }
}

/// `colors` patched for the far `groups` of a frame (see the module
/// documentation). `served[k][i]` is how many of the pixels of `groups[k]`
/// entry `i` is the nearest colour of, and `pixels[i]` how many changed
/// pixels of the frame it is the nearest colour of (those included, so never
/// fewer than their sum); they choose the entry a merge frees, so they matter
/// only once the palette has no free entry left.
pub fn patch(
    colors: &[[u8; 3]],
    groups: &[Group],
    served: &[[u32; 256]],
    pixels: &[u32; 256],
) -> Patch {
    assert_eq!(groups.len(), served.len(), "a tally of entries per group");
    let mut palette = Patching {
        colors: colors.to_vec(),
        used: (0..colors.len()).map(|i| u64::from(pixels[i])).collect(),
        home: std::array::from_fn(|i| i as u8),
        base: colors.len(),
        changed: [false; 256],
        added: Vec::new(),
        merges: 0,
    };
    let mut order: Vec<(&Group, &[u32; 256])> = groups.iter().zip(served).collect();
    sort_short(&mut order, |(g, _)| (std::cmp::Reverse(g.cost), g.cell));
    // The cheapest merge of the palette as it is (`None`: it has a free entry).
    let mut merge = palette.cheapest();
    for (group, served) in order {
        let slot_cost = merge.as_ref().map_or(0.0, |m| m.cost);
        if group.cost as f64 <= slot_cost {
            // Neither this group nor any after it (of no more cost) pays.
            break;
        }
        // The colour already added that serves it best (the lowest entry
        // among equals), when it serves it better than the palette did.
        let nearest_added = palette
            .added
            .iter()
            .map(|&k| (group.cost_at(palette.colors[k]), k))
            .min()
            .filter(|&(cost, _)| cost < group.cost);
        let floor = u64::from(group.pixels) * u64::from(FAR_ERROR);
        if let Some((cost, k)) = nearest_added {
            if cost <= floor || cost as f64 <= slot_cost {
                // A colour already added serves it: its pixels are no longer
                // far on the whole, or do not pay for an entry. They are
                // that colour's from here on.
                palette.take_pixels(group, served, k);
                merge = palette.cheapest();
                continue;
            }
        }
        if palette.added.len() == MAX_PATCHES {
            return Patch::Capped;
        }
        palette.give(group, served, merge.take());
        merge = palette.cheapest();
    }
    if palette.added.is_empty() {
        return Patch::Nothing;
    }
    Patch::Patched {
        colors: palette.colors,
        changed: Box::new(palette.changed),
        merges: palette.merges,
    }
}

/// A palette being patched.
struct Patching {
    colors: Vec<[u8; 3]>,
    /// Per entry: how many changed pixels of the frame it serves, as far as
    /// the patch knows: at first those it is the nearest colour of; a group's
    /// far pixels leave the entries that served them for the colour that
    /// takes them ([`Patching::take_pixels`]), and an entry merged into
    /// another hands it all of its own (Ward's convention: the merged entry
    /// serves the pixels of both, not those it would be the nearest colour
    /// of).
    used: Vec<u64>,
    /// Per entry of the palette patched (below `base`): the entry its pixels
    /// that have not left it are counted in, itself until a merge frees it
    /// into the entry kept.
    home: [u8; 256],
    /// How many colours the palette patched has.
    base: usize,
    changed: [bool; 256],
    /// The entries given to groups, in turn.
    added: Vec<usize>,
    /// How many of them were freed by merging two used entries.
    merges: usize,
}

impl Patching {
    /// The cheapest merge, or `None` while the palette has a free entry.
    fn cheapest(&self) -> Option<Merge> {
        (self.colors.len() >= PALETTE_COLORS).then(|| cheapest_merge(&self.colors, &self.used))
    }

    /// Give `group`'s mean colour an entry: a free one, else the one `merge`
    /// frees (its other entry becoming the pair's weighted mean); the group's
    /// pixels (`served`: how many of them each entry of the palette patched
    /// served) are that entry's.
    fn give(&mut self, group: &Group, served: &[u32; 256], merge: Option<Merge>) {
        let slot = match merge {
            None => {
                self.colors.push(group.mean());
                self.used.push(0);
                self.colors.len() - 1
            }
            Some(Merge { keep, free, .. }) => {
                if let Some(keep) = keep {
                    self.merge_into(keep, free);
                }
                // Its pixels are the kept entry's now, or it had none. An
                // entry of the palette patched whose pixels are still counted
                // in it (an entry no pixel uses, freed) has none left, so no
                // later group takes any from it.
                self.used[free] = 0;
                free
            }
        };
        self.colors[slot] = group.mean();
        self.changed[slot] = true;
        self.added.push(slot);
        self.take_pixels(group, served, slot);
    }

    /// Move `group`'s pixels to entry `to`: off each entry of the palette
    /// patched that served them (`served`, wherever its pixels are counted
    /// now), onto `to`.
    fn take_pixels(&mut self, group: &Group, served: &[u32; 256], to: usize) {
        for (entry, &count) in served[..self.base].iter().enumerate() {
            let home = usize::from(self.home[entry]);
            self.used[home] -= u64::from(count);
        }
        self.used[to] += u64::from(group.pixels);
    }

    /// Make entry `keep` the weighted mean of itself and entry `free` (each
    /// channel rounded half up), serving the pixels of both.
    fn merge_into(&mut self, keep: usize, free: usize) {
        let (a, b) = (self.used[keep], self.used[free]);
        let total = a + b;
        let merged: [u8; 3] = std::array::from_fn(|c| {
            let sum = u64::from(self.colors[keep][c]) * a + u64::from(self.colors[free][c]) * b;
            ((sum + total / 2) / total) as u8
        });
        if merged != self.colors[keep] {
            self.colors[keep] = merged;
            self.changed[keep] = true;
        }
        self.used[keep] = total;
        for home in &mut self.home[..self.base] {
            if usize::from(*home) == free {
                *home = keep as u8;
            }
        }
        self.merges += 1;
    }
}

#[cfg(test)]
mod tests;
