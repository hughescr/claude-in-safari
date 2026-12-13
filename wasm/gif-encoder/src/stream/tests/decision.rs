//! The palette decision against the rule it predicts, and the sample it
//! predicts from.
//!
//! The oracle is the full-pass rule over the palettes, in order: the global
//! palette; the carried one (when there is one); the exact one (when the
//! changed pixels hold at most 255 colours); the patched one (when the global
//! or the carried palette can be patched and the patch makes a palette); the
//! learned one (when the changed pixels hold more); the learned one patched
//! (when it can be and the patch makes a palette). The first that is good
//! enough (a mean squared error per channel within [`LOCAL_PALETTE_MSE`] and
//! at most [`FAR_PIXELS`] pixels farther than [`FAR_ERROR`] from their colour)
//! is written; when none is, the one of least true error. The palettes are
//! the stream's own (the global and the carried one it keeps; the exact,
//! patched and learned ones made as it would make them, each patch from far
//! groups, the entries serving each group's pixels and entry counts found
//! here by brute force); each pixel's colour is
//! found by brute force, so the oracle shares no matching code with the
//! encoder, and what the encoder wrote is read from the decoded GIF.

use super::*;
use crate::patch::{FAR_GROUPS, MAX_PATCHES};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// The entry of `colors` nearest `pixel` and its squared error, by brute
/// force: the least error, the lowest index among equals.
fn brute_nearest(colors: &[[u8; 3]], pixel: &[u8; RGBA]) -> (usize, u32) {
    colors
        .iter()
        .enumerate()
        .map(|(index, &color)| (squared_error(pixel, color), index))
        .min()
        .map_or((0, 0), |(error, index)| (index, error))
}

/// The cell of RGB space a colour falls in: 32 × 32 × 32 cells of 8 levels.
fn brute_cell(pixel: &[u8; RGBA]) -> u16 {
    let [r, g, b] = [pixel[0], pixel[1], pixel[2]].map(|c| u16::from(c >> 3));
    (r * 32 + g) * 32 + b
}

/// How a palette fits a frame's changed pixels, by brute force.
#[derive(Debug, Clone, Default)]
struct Measure {
    error: u64,
    far: u32,
    far_error: u64,
    /// The far pixels, by cell.
    groups: BTreeMap<u16, patch::Group>,
    /// Per cell of far pixels, how many of them each entry is the nearest
    /// colour of.
    served: BTreeMap<u16, [u32; 256]>,
    /// Per entry, how many changed pixels it is the nearest colour of.
    pixels: Vec<u32>,
}

impl Measure {
    /// `colors` against the changed pixels `changed`.
    fn of(colors: &[[u8; 3]], changed: &[[u8; RGBA]]) -> Self {
        let mut known = HashMap::new();
        let mut measure = Measure {
            pixels: vec![0; 256],
            ..Measure::default()
        };
        for pixel in changed {
            let (index, error) = *known
                .entry(*pixel)
                .or_insert_with(|| brute_nearest(colors, pixel));
            measure.add(pixel, error);
            measure.pixels[index] += 1;
            if error > FAR_ERROR {
                let served = measure.served.entry(brute_cell(pixel)).or_insert([0; 256]);
                served[index] += 1;
            }
        }
        measure
    }

    fn add(&mut self, pixel: &[u8; RGBA], error: u32) {
        self.error += u64::from(error);
        if error <= FAR_ERROR {
            return;
        }
        self.far += 1;
        self.far_error += u64::from(error);
        let cell = brute_cell(pixel);
        let group = self.groups.entry(cell).or_insert(patch::Group {
            cell,
            pixels: 0,
            sum: [0; 3],
            squares: 0,
            cost: 0,
        });
        group.pixels += 1;
        for (sum, &channel) in group.sum.iter_mut().zip(pixel) {
            *sum += u64::from(channel);
            group.squares += u64::from(channel).pow(2);
        }
        group.cost += u64::from(error);
    }

    fn good(&self, changed: usize) -> bool {
        self.error <= mean_limit(changed) && self.far <= FAR_PIXELS
    }

    /// Whether a patch could make it good enough: it is not, some pixels are
    /// far, the others are within the mean rule, and the far ones fall in at
    /// most [`FAR_GROUPS`] cells.
    fn patchable(&self, changed: usize) -> bool {
        !self.good(changed)
            && self.far > 0
            && self.error - self.far_error <= mean_limit(changed)
            && self.groups.len() <= FAR_GROUPS
    }
}

/// The full-pass rule's palettes for a frame, measured.
struct Oracle {
    changed: usize,
    global: Measure,
    carried: Option<Measure>,
    /// Whether the changed pixels hold at most 255 colours.
    exact: bool,
    patched: Option<Measure>,
    learned: Option<Measure>,
    patched_learned: Option<Measure>,
}

impl Oracle {
    fn measures(&self) -> impl Iterator<Item = &Measure> {
        [
            Some(&self.global),
            self.carried.as_ref(),
            self.patched.as_ref(),
            self.learned.as_ref(),
            self.patched_learned.as_ref(),
        ]
        .into_iter()
        .flatten()
    }

    /// Whether a palette of the rule is good enough (the exact one always is).
    fn any_good(&self) -> bool {
        self.exact || self.measures().any(|m| m.good(self.changed))
    }

    /// Whether the encoder's frame, measured as `written`, meets the
    /// guarantee: exact when the changed pixels hold at most 255 colours and
    /// neither the global nor the carried palette is good enough; else good
    /// enough when any palette of the rule is, else of no more true error than
    /// the least of them.
    fn holds(&self, written: &Measure) -> bool {
        let kept_good = self.global.good(self.changed)
            || self.carried.as_ref().is_some_and(|m| m.good(self.changed));
        if self.exact && !kept_good {
            written.error == 0
        } else if self.any_good() {
            written.good(self.changed)
        } else {
            self.measures().all(|m| written.error <= m.error)
        }
    }
}

/// The full-pass rule's palettes for `next` given to `stream` (which holds at
/// least one frame) after the frame it holds.
fn oracle(stream: &GifStream, next: &[u8]) -> Oracle {
    let previous = stream.previous();
    let changed: Vec<[u8; RGBA]> = next
        .as_chunks::<RGBA>()
        .0
        .iter()
        .zip(previous.as_chunks::<RGBA>().0)
        .filter(|(pixel, before)| pixel != before)
        .map(|(pixel, _)| *pixel)
        .collect();
    let count = changed.len();
    let global_colors = &stream.global.as_ref().expect("a global palette").colors;
    let global = Measure::of(global_colors, &changed);
    let carried_colors = stream.carried.as_ref().map(|p| p.colors.clone());
    let carried = carried_colors
        .as_ref()
        .map(|colors| Measure::of(colors, &changed));
    let distinct: HashSet<[u8; 3]> = changed.iter().map(|p| [p[0], p[1], p[2]]).collect();
    let exact = distinct.len() <= PALETTE_COLORS;
    let mut oracle = Oracle {
        changed: count,
        global,
        carried,
        exact,
        patched: None,
        learned: None,
        patched_learned: None,
    };
    if exact {
        return oracle;
    }
    // The base: of the global and the carried palettes, those a patch could
    // make good enough, the one of least true error, the global one among
    // equals.
    let bases = [
        (global_colors, Some(&oracle.global)),
        (
            carried_colors.as_ref().unwrap_or(global_colors),
            oracle.carried.as_ref(),
        ),
    ];
    let base = bases
        .into_iter()
        .filter_map(|(colors, measure)| Some((colors, measure?)))
        .filter(|(_, measure)| measure.patchable(count))
        .min_by_key(|(_, measure)| measure.error);
    oracle.patched = base.and_then(|(colors, measure)| patched(colors, measure, &changed));
    let rect = changed_rect(next, previous, stream.width, stream.height).expect("a change");
    let map = stream.change_map(next, rect).unwrap();
    let learned_colors = stream
        .learned_palette(next, rect, &map)
        .unwrap()
        .colors
        .clone();
    let learned = Measure::of(&learned_colors, &changed);
    if learned.patchable(count) {
        oracle.patched_learned = patched(&learned_colors, &learned, &changed);
    }
    oracle.learned = Some(learned);
    oracle
}

/// The palette `colors` patched for the far pixels `measure` found in it
/// (with the pixels each of its entries serves), measured against
/// `changed`; `None` when the patch makes no palette.
fn patched(colors: &[[u8; 3]], measure: &Measure, changed: &[[u8; RGBA]]) -> Option<Measure> {
    let groups: Vec<patch::Group> = measure.groups.values().copied().collect();
    let served: Vec<[u32; 256]> = measure.served.values().copied().collect();
    let pixels: [u32; 256] = std::array::from_fn(|i| measure.pixels[i]);
    match patch::patch(colors, &groups, &served, &pixels) {
        Patch::Patched { colors, .. } => Some(Measure::of(&colors, changed)),
        Patch::Nothing | Patch::Capped => None,
    }
}

/// How the colours `picture` (RGB, decoded) shows at the pixels of `next`
/// that differ from `before` fit them.
fn shown_measure(picture: &[[u8; 3]], next: &[u8], before: &[u8]) -> Measure {
    let mut measure = Measure::default();
    let pixels = next
        .as_chunks::<RGBA>()
        .0
        .iter()
        .zip(before.as_chunks::<RGBA>().0);
    for (&shown, (pixel, before)) in picture.iter().zip(pixels) {
        if pixel != before {
            measure.add(pixel, squared_error(pixel, shown));
        }
    }
    measure
}

/// The ways through the decision a frame can take.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Path {
    Global,
    Carried,
    Exact,
    /// Patched, every colour in a free entry (or one no pixel used).
    PatchedFree,
    /// Patched, an entry freed by merging two used ones.
    PatchedMerged,
    /// More groups than the cap paid: learned instead.
    CappedLearned,
    Learned,
    /// Learned, then patched.
    PatchedLearned,
    Folded,
}

/// Give `next` to `stream` at `at` and check the frame written against the
/// full-pass rule (see [`Oracle::holds`]); returns the way it took.
fn check_frame(stream: &mut GifStream, next: &[u8], at: u32, name: &str) -> Path {
    let before = stream.previous().to_vec();
    let oracle = oracle(stream, next);
    stream.add_frame(next, at).unwrap();
    let written_in = stream.written_in.get();
    let indexed = stream.indexed.borrow().clone();
    let patching = stream.patching.borrow().clone();
    let gif = decode(stream.finish(at + 10).unwrap());
    let picture = &gif.frames.last().unwrap().picture;
    let written = shown_measure(picture, next, &before);
    assert!(
        oracle.holds(&written),
        "{name}: wrote error {} with {} far in {written_in:?} after {indexed:?} ({patching:?}); \
         {} changed, any good {}: global {}/{}, carried {:?}, exact {}, patched {:?}, learned {:?}, \
         patched learned {:?}",
        written.error,
        written.far,
        oracle.changed,
        oracle.any_good(),
        oracle.global.error,
        oracle.global.far,
        oracle.carried.as_ref().map(|m| (m.error, m.far)),
        oracle.exact,
        oracle.patched.as_ref().map(|m| (m.error, m.far)),
        oracle.learned.as_ref().map(|m| (m.error, m.far)),
        oracle.patched_learned.as_ref().map(|m| (m.error, m.far)),
    );
    let first_patch = patching.iter().find(|(which, _)| *which == Choice::Patched);
    let free = Some(&(Choice::Patched, Patching::Made { merges: 0 }));
    match written_in {
        // Folded, or left with nothing to write.
        None => Path::Folded,
        Some(Choice::Global) => Path::Global,
        Some(Choice::Carried) => Path::Carried,
        Some(Choice::Exact) => Path::Exact,
        Some(Choice::Patched) if first_patch == free => Path::PatchedFree,
        Some(Choice::Patched) => Path::PatchedMerged,
        Some(Choice::PatchedLearned) => Path::PatchedLearned,
        Some(Choice::Learned) if first_patch.is_some_and(|(_, made)| *made == Patching::Capped) => {
            Path::CappedLearned
        }
        Some(Choice::Learned) => Path::Learned,
    }
}

/// A frame of colours along a line, `(t, t / 2 + j, 255 − t)` for `t` from
/// the pixel's place and `j` a random 0 to 6: more colours than a palette
/// holds, which one palette fits closely.
fn ramp(random: &mut Xorshift, width: usize, height: usize) -> Vec<u8> {
    (0..width * height)
        .flat_map(|i| {
            let t = ((i % width) * 3 + (i / width) * 5) % 256;
            let j = random.below(7);
            [t as u8, (t / 2 + j) as u8, (255 - t) as u8, 255]
        })
        .collect()
}

/// A frame of greys from 96 to 159, each with a random 0 to 6 more green:
/// more colours than a palette holds, all in a small part of RGB space.
fn dim_ramp(random: &mut Xorshift, width: usize, height: usize) -> Vec<u8> {
    (0..width * height)
        .flat_map(|i| {
            let t = (96 + (i % width + i / width) % 64) as u8;
            [t, t + random.below(7) as u8, t, 255]
        })
        .collect()
}

/// `frame` with `count` pixels at random places given one of `colours` each,
/// in turn.
fn sprinkle(random: &mut Xorshift, frame: &mut [u8], colours: &[[u8; 3]], count: usize) {
    let total = frame.len() / RGBA;
    for k in 0..count {
        let at = random.below(total);
        frame[at * RGBA..at * RGBA + 3].copy_from_slice(&colours[k % colours.len()]);
    }
}

/// One to three colours, each farther than [`FAR_ERROR`] from every colour of
/// `palette`.
fn colours_far_from(random: &mut Xorshift, palette: &[[u8; 3]], count: usize) -> Vec<[u8; 3]> {
    let mut colours = Vec::new();
    while colours.len() < count {
        let colour = random.colour();
        let pixel = [colour[0], colour[1], colour[2], 255];
        let far = |&c: &[u8; 3]| squared_error(&pixel, c) > FAR_ERROR;
        if palette.iter().all(far) {
            colours.push(colour);
        }
    }
    colours
}

/// Colours each farther than [`FAR_ERROR`] from every other and from every
/// colour of `palette`, chosen greedily from a grid.
fn mutually_far(palette: &[[u8; 3]]) -> Vec<[u8; 3]> {
    let mut chosen: Vec<[u8; 3]> = Vec::new();
    let steps = (0..=255u8).step_by(15);
    for r in steps.clone() {
        for g in steps.clone() {
            for b in steps.clone() {
                let pixel = [r, g, b, 255];
                if chosen
                    .iter()
                    .chain(palette)
                    .all(|&c| squared_error(&pixel, c) > FAR_ERROR)
                {
                    chosen.push([r, g, b]);
                }
            }
        }
    }
    chosen
}

/// The ways a generated sequence is made to go (each of the [`Path`]s but
/// folding, which the rule takes where it will).
#[derive(Debug, Clone, Copy)]
enum Scenario {
    /// A ramp, then itself one level redder.
    Global,
    /// A ramp, then itself one level redder with a few pixels in one to three
    /// colours it lacks.
    PatchGlobal,
    /// A ramp, then a block of it in one to three new colours.
    Exact,
    /// A ramp, then random colours everywhere.
    Learned,
    /// A dim ramp, then itself one level redder with a pixel in each of more
    /// colours it lacks than the cap.
    Capped,
    /// A ramp, a block of it in two new colours, then the two swapped.
    Carried,
    /// A ramp, a block of it grey, then the block in noisy greys with a few
    /// pixels of a colour the grey palette lacks: the carried palette of one
    /// colour patched in a free entry.
    PatchFree,
    /// A ramp, then exactly 255 colours everywhere, then those one or two
    /// levels redder with a few pixels of a colour they lack: the carried
    /// palette, every entry used, patched by a merge.
    PatchMerge,
    /// A ramp, then shades of another colour everywhere with a small badge:
    /// a palette is learned, and when it misses the badge it is patched.
    PatchLearned,
}

const SCENARIOS: [Scenario; 9] = [
    Scenario::Global,
    Scenario::PatchGlobal,
    Scenario::Exact,
    Scenario::Learned,
    Scenario::Capped,
    Scenario::Carried,
    Scenario::PatchFree,
    Scenario::PatchMerge,
    Scenario::PatchLearned,
];

/// The frames of `scenario` at `width × height`, the first given to a stream
/// before the others are made (some depend on its palette).
fn scenario_frames(
    random: &mut Xorshift,
    scenario: Scenario,
    stream: &mut GifStream,
    (width, height): (usize, usize),
) -> Vec<Vec<u8>> {
    let first = if matches!(scenario, Scenario::Capped) {
        dim_ramp(random, width, height)
    } else {
        ramp(random, width, height)
    };
    stream.add_frame(&first, 0).unwrap();
    let global = stream.global.as_ref().unwrap().colors.clone();
    let block = rect(width / 4, height / 4, width / 2, height / 2);
    let mut frames = Vec::new();
    match scenario {
        Scenario::Global => frames.push(nudged(&first, width, rect(0, 0, width, height))),
        Scenario::PatchGlobal => {
            let mut next = nudged(&first, width, rect(0, 0, width, height));
            let wanted = 1 + random.below(3);
            let colours = colours_far_from(random, &global, wanted);
            let count = FAR_PIXELS as usize + 1 + random.below(60);
            sprinkle(random, &mut next, &colours, count);
            frames.push(next);
        }
        Scenario::Exact => {
            let mut next = first.clone();
            let wanted = 1 + random.below(3);
            for colour in colours_far_from(random, &global, wanted) {
                let left = random.below(width / 2);
                let area = rect(left, block.top, width / 4, block.height);
                paint(&mut next, width, area, colour);
            }
            frames.push(next);
        }
        Scenario::Learned => frames.push(noise_frame(random, width, height)),
        Scenario::Capped => {
            let mut next = nudged(&first, width, rect(0, 0, width, height));
            let colours = mutually_far(&global);
            assert!(colours.len() > MAX_PATCHES, "{} colours", colours.len());
            let count = MAX_PATCHES + 1 + random.below(colours.len() - MAX_PATCHES);
            sprinkle(random, &mut next, &colours[..count], count);
            frames.push(next);
        }
        Scenario::Carried => {
            let [a, b] = [0, 1].map(|_| colours_far_from(random, &global, 1)[0]);
            let halves = |left: [u8; 3], right: [u8; 3]| {
                let mut frame = first.clone();
                let half = Rect {
                    width: block.width / 2,
                    ..block
                };
                paint(&mut frame, width, half, left);
                let other = Rect {
                    left: block.left + half.width,
                    ..half
                };
                paint(&mut frame, width, other, right);
                frame
            };
            frames.extend([halves(a, b), halves(b, a)]);
        }
        Scenario::PatchFree => {
            let mut grey = first.clone();
            paint(&mut grey, width, block, [128, 128, 128]);
            let mut next = grey.clone();
            for y in block.top..block.top + block.height {
                for x in block.left..block.left + block.width {
                    let at = (y * width + x) * RGBA;
                    for c in 0..3 {
                        next[at + c] = (125 + random.below(7)) as u8;
                    }
                }
            }
            let count = FAR_PIXELS as usize + 1 + random.below(30);
            for _ in 0..count {
                let x = block.left + random.below(block.width);
                let y = block.top + random.below(block.height);
                paint(&mut next, width, rect(x, y, 1, 1), [0, 0, 255]);
            }
            frames.extend([grey, next]);
        }
        Scenario::PatchMerge => {
            let all: Vec<u8> = (0..width * height)
                .flat_map(|i| {
                    let k = (i % PALETTE_COLORS) as u8;
                    [k, k, 128, 255]
                })
                .collect();
            let mut next: Vec<u8> = all
                .as_chunks::<RGBA>()
                .0
                .iter()
                .enumerate()
                .flat_map(|(i, p)| [p[0].saturating_add(1 + (i % 2) as u8), p[1], p[2], 255])
                .collect();
            let count = FAR_PIXELS as usize + 1 + random.below(30);
            sprinkle(random, &mut next, &[[255, 0, 0]], count);
            frames.extend([all, next]);
        }
        Scenario::PatchLearned => {
            let mut next: Vec<u8> = (0..width * height)
                .flat_map(|i| {
                    let t = ((i % width + i / width) % 160) as u8;
                    [40 + t, 40 + t, 60 + t + random.below(3) as u8, 255]
                })
                .collect();
            let (w, h) = (3 + random.below(4), 4 + random.below(3));
            let at = rect(random.below(width - w), random.below(height - h), w, h);
            paint(&mut next, width, at, [255, 0, 0]);
            frames.push(next);
        }
    }
    frames
}

/// Generated sequences of every [`Scenario`], at sizes and with colours and
/// counts drawn at random: every frame after the first is written good
/// enough when a palette of the full-pass rule is, else in one of no more
/// true error than any of them; and each way through the rule is taken.
#[test]
fn the_frame_written_meets_the_full_pass_rule() {
    let mut random = Xorshift(0x5EED_CAFE);
    let mut paths = BTreeMap::new();
    for case in 0..48 {
        let scenario = SCENARIOS[case % SCENARIOS.len()];
        let size = (48 + random.below(40), 40 + random.below(24));
        let speed = if case % 3 == 0 { 1 } else { 10 };
        let mut stream = new_stream(size.0 as u16, size.1 as u16, speed, NO_LIMIT);
        let frames = scenario_frames(&mut random, scenario, &mut stream, size);
        for (k, frame) in frames.iter().enumerate() {
            let name = format!("case {case}: {scenario:?} at {size:?}, frame {}", k + 1);
            let path = check_frame(&mut stream, frame, 10 * (k as u32 + 1), &name);
            paths
                .entry(path)
                .or_insert_with(BTreeSet::new)
                .insert(format!("{scenario:?}"));
        }
    }
    for path in [
        Path::Global,
        Path::Carried,
        Path::Exact,
        Path::PatchedFree,
        Path::PatchedMerged,
        Path::CappedLearned,
        Path::Learned,
        Path::PatchedLearned,
    ] {
        assert!(paths.contains_key(&path), "{path:?} never taken: {paths:?}");
    }
}

/// How the colours of a changed frame are placed relative to the decision
/// sample.
#[derive(Clone, Copy, Debug)]
enum Placement {
    /// Only at pixels the sample does not take.
    Unsampled,
    /// Anywhere.
    Random,
    /// In whole columns, one every so many.
    Columns,
}

/// Two to five random colours.
fn far_colours(random: &mut Xorshift) -> Vec<[u8; 3]> {
    (0..2 + random.below(4)).map(|_| random.colour()).collect()
}

/// How the colours of a changed frame are placed.
#[derive(Clone, Copy)]
struct Change {
    /// How many pixels take one of the far colours.
    count: usize,
    placement: Placement,
    /// Whether a block of random colours is added too.
    noise: bool,
}

/// A frame of `width × height` in which every pixel differs from `first`:
/// each pixel `first`'s one level up in red (a colour a palette that fits
/// `first` writes about as well), or one of `colours` (far colours), placed
/// as `change` says; with its `noise`, a block of random colours too (more
/// than a palette holds).
fn changed_frame(
    random: &mut Xorshift,
    first: &[u8],
    width: usize,
    change: Change,
    colours: &[[u8; 3]],
) -> Vec<u8> {
    let Change {
        count,
        placement,
        noise,
    } = change;
    let total = first.len() / RGBA;
    let mut next = first.to_vec();
    for pixel in next.as_chunks_mut::<RGBA>().0 {
        pixel[0] = if pixel[0] == 255 { 254 } else { pixel[0] + 1 };
    }
    let stride = total.div_ceil(DECISION_SAMPLES).max(1);
    let mut sampled = vec![false; total];
    for ordinal in stratified_sample(total, stride, Offsets::Hashed) {
        sampled[ordinal] = true;
    }
    let period = 2 + random.below(width.max(3) - 1);
    let mut placed = 0;
    let mut tries = 0;
    while placed < count && tries < 50 * total {
        tries += 1;
        let at = match placement {
            Placement::Unsampled | Placement::Random => random.below(total),
            Placement::Columns => {
                let column = random.below(width.div_ceil(period)) * period;
                random.below(total / width) * width + column.min(width - 1)
            }
        };
        if matches!(placement, Placement::Unsampled) && sampled[at] {
            continue;
        }
        let colour = colours[random.below(colours.len())];
        if first[at * RGBA..at * RGBA + 3] != colour {
            next[at * RGBA..at * RGBA + 3].copy_from_slice(&colour);
            placed += 1;
        }
    }
    if noise {
        for at in total / 3..total / 2 {
            let colour = random.colour();
            if first[at * RGBA..at * RGBA + 3] != colour {
                next[at * RGBA..at * RGBA + 3].copy_from_slice(&colour);
            }
        }
    }
    next
}

/// A first frame of two to five colours in vertical stripes of random widths.
fn striped_frame(random: &mut Xorshift, width: usize, height: usize) -> Vec<u8> {
    let colours: Vec<[u8; 3]> = (0..2 + random.below(4)).map(|_| random.colour()).collect();
    let mut columns = Vec::with_capacity(width);
    while columns.len() < width {
        let colour = colours[random.below(colours.len())];
        let run = 1 + random.below(width / 4 + 1);
        columns.extend(std::iter::repeat_n(colour, run));
    }
    (0..width * height)
        .flat_map(|i| {
            let [r, g, b] = columns[i % width];
            [r, g, b, 255]
        })
        .collect()
}

/// A first frame of random colours: more than a palette holds.
fn noise_frame(random: &mut Xorshift, width: usize, height: usize) -> Vec<u8> {
    (0..width * height)
        .flat_map(|_| {
            let [r, g, b] = random.colour();
            [r, g, b, 255]
        })
        .collect()
}

/// One generated case: the frame size, the first frame, how later frames
/// change, and the sampling factor.
struct Case {
    width: usize,
    height: usize,
    first: Vec<u8>,
    change: Change,
    speed: i32,
}

/// Case number `case` of 72: frames of two to five colours, a ramp, or noise
/// (some with a block of noise) whose far colours sit where the sample does
/// not look, anywhere, or in columns, in counts from a few to well above what
/// puts a palette that lacks them over the mean rule.
fn generated_case(random: &mut Xorshift, case: usize) -> Case {
    let placement = [Placement::Unsampled, Placement::Random, Placement::Columns][case % 3];
    // Pixels the sample does not take exist only past DECISION_SAMPLES.
    let (width, height) = match placement {
        Placement::Unsampled => (130 + random.below(40), 128 + random.below(12)),
        _ => (32 + random.below(100), 16 + random.below(50)),
    };
    let total = width * height;
    let first = match case % 5 {
        4 => noise_frame(random, width, height),
        1 | 3 => ramp(random, width, height),
        _ => striped_frame(random, width, height),
    };
    // A far colour misses the global palette by about 40,000 summed over
    // channels: 36 × 3 / 40,000 of the pixels put it at the mean rule's
    // threshold; the fewest are a few past the far pixels allowed.
    let at_threshold = (total * 108).div_ceil(40_000).max(1);
    let count = [
        FAR_PIXELS as usize / 2,
        FAR_PIXELS as usize + 4,
        at_threshold,
        at_threshold * 6,
    ][case / 3 % 4];
    let noise = case % 7 == 6;
    // Quality 1 learns from every pixel: only for the frames that are not
    // large or noise, to keep the test quick.
    let quick = case % 5 == 4 || noise || matches!(placement, Placement::Unsampled);
    Case {
        width,
        height,
        first,
        change: Change {
            count,
            placement,
            noise,
        },
        speed: if case.is_multiple_of(2) || quick {
            10
        } else {
            1
        },
    }
}

/// The generated frames given after a first frame, with no carried palette,
/// then (after a frame of far colours in a third of the pixels, which leaves a
/// carried palette) frames in the carried palette's colours, in new far
/// colours, or in none: every frame meets the full-pass rule's guarantee
/// wherever the sample looks.
#[test]
fn far_colours_wherever_the_sample_looks_meet_the_full_pass_rule() {
    let mut random = Xorshift(0x0CA2_21ED);
    let mut paths = BTreeSet::new();
    for case in 0..72 {
        let Case {
            width,
            height,
            first,
            change,
            speed,
        } = generated_case(&mut random, case);
        let name = format!("case {case}: {width} × {height}, {:?}", change.placement);
        let mut stream = new_stream(width as u16, height as u16, speed, NO_LIMIT);
        stream.add_frame(&first, 0).unwrap();
        let colours = far_colours(&mut random);
        if case % 2 == 0 {
            let next = changed_frame(&mut random, &first, width, change, &colours);
            paths.insert(check_frame(&mut stream, &next, 10, &name));
            continue;
        }
        let setter = Change {
            count: width * height / 3,
            placement: Placement::Random,
            ..change
        };
        let second = changed_frame(&mut random, &first, width, setter, &colours);
        let setter_name = format!("{name}, setter");
        paths.insert(check_frame(&mut stream, &second, 10, &setter_name));
        let next = match case / 2 % 4 {
            0 => changed_frame(&mut random, &second, width, change, &colours),
            1 => {
                let colours = far_colours(&mut random);
                let more = Change {
                    count: change.count * 4,
                    ..change
                };
                changed_frame(&mut random, &second, width, more, &colours)
            }
            2 => changed_frame(&mut random, &second, width, unchanged(change), &[]),
            _ => changed_frame(&mut random, &first, width, unchanged(change), &[]),
        };
        paths.insert(check_frame(&mut stream, &next, 20, &name));
    }
    for path in [Path::Global, Path::Carried, Path::Exact, Path::Learned] {
        assert!(paths.contains(&path), "{path:?} never taken: {paths:?}");
    }
}

/// `change` with no far colour placed (its noise kept).
fn unchanged(change: Change) -> Change {
    Change { count: 0, ..change }
}

/// The geometries the sample missed a whole change in: `first` all one grey,
/// `next` one level redder everywhere with stripes of pure red (`stripe(x)`)
/// down the whole frame.
fn grey_and_red_stripes(width: usize, height: usize, stripe: Columns<'_>) -> (Vec<u8>, Vec<u8>) {
    let first = solid(width, height, [85, 85, 85]);
    let next = (0..width * height)
        .flat_map(|i| {
            if stripe(i % width) {
                [255, 0, 0, 255]
            } else {
                [86, 85, 85, 255]
            }
        })
        .collect();
    (first, next)
}

/// Which columns of a frame are coloured.
type Columns<'a> = &'a dyn Fn(usize) -> bool;

/// Fourteen stripes 80 pixels wide, 158 apart, from column 70.
fn fourteen_stripes(x: usize) -> bool {
    x >= 70 && (x - 70) % 158 < 80 && x < 70 + 14 * 158
}

/// The changes a sample missed whole: fourteen 80-pixel stripes at 2208 ×
/// 1238, and one 4-pixel stripe at 358 × 180 (and two more of the reviewed
/// geometries). Each is a two-colour change, so its new palette is exactly
/// its colours: the frame is written, with its delay, and every pixel is
/// exactly the input's, every stripe pixel pure red. The same when the grey
/// (with a magenta block) came after a black frame, so that the frame before
/// was written in a new palette of the grey and the magenta, which is
/// carried: it fits the grey but not the red, and the new palette is still
/// written.
#[test]
fn a_change_the_sample_cannot_see_is_written_exactly() {
    let one_stripe = |from: usize, to: usize| move |x: usize| (from..to).contains(&x);
    let cases: [(usize, usize, Columns<'_>); 4] = [
        (2208, 1238, &fourteen_stripes),
        (358, 180, &one_stripe(13, 17)),
        (720, 200, &one_stripe(204, 210)),
        (179, 180, &one_stripe(7, 8)),
    ];
    for (width, height, stripe) in cases {
        let (first, next) = grey_and_red_stripes(width, height, stripe);
        for carried in [false, true] {
            let name = format!("{width} × {height}, carried {carried}");
            let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
            let mut delays = vec![100, 100];
            let mut before = first.clone();
            if carried {
                stream
                    .add_frame(&solid(width, height, [0, 0, 0]), 0)
                    .unwrap();
                delays.insert(0, 100);
                let block = rect(0, 0, width / 2, height / 2);
                paint(&mut before, width, block, [255, 0, 255]);
            }
            stream.add_frame(&before, 100).unwrap();
            assert_eq!(stream.carried.is_some(), carried, "{name}");
            stream.add_frame(&next, 200).unwrap();
            let gif = decode(stream.finish(300).unwrap());
            let written: Vec<u16> = gif.frames.iter().map(|f| f.delay).collect();
            assert_eq!(written, delays, "{name}");
            let last = gif.frames.last().unwrap();
            assert!(last.local_palette, "{name}");
            assert_eq!(stream.stats().carried_palettes, 0, "{name}");
            assert_eq!(max_error(&last.picture, &next), 0, "{name}");
            let red = last
                .picture
                .iter()
                .enumerate()
                .filter(|(i, _)| stripe(i % width));
            assert!(red.clone().count() >= height, "{name}");
            assert!(red.into_iter().all(|(_, &c)| c == [255, 0, 0]), "{name}");
        }
    }
}

/// Whether column `x` of a periodic pattern (`period` pixels, the first
/// `stripe` of them coloured, shifted by `phase`) is coloured.
fn periodic(x: usize, period: usize, stripe: usize, phase: usize) -> bool {
    (x + phase) % period < stripe
}

/// A change of every pixel of a `width × height` frame whose columns are
/// coloured where `coloured(x)` says: the decision sample takes coloured
/// pixels in their share, within five standard deviations of a sample of its
/// size (and a hundredth), at every width, period, stripe and phase tried and
/// in the geometries a sample once missed whole.
#[test]
fn the_sample_takes_each_colour_of_a_periodic_pattern_in_its_share() {
    let one_stripe = |x| (13..17).contains(&x);
    let mut cases: Vec<(usize, usize, Columns<'_>)> =
        vec![(2208, 1238, &fourteen_stripes), (358, 180, &one_stripe)];
    let patterns: Vec<_> = [2, 3, 4, 5, 7, 8, 13, 16, 64, 158, 167, 333]
        .into_iter()
        .flat_map(|period| {
            [1, period / 2].into_iter().flat_map(move |stripe| {
                [0, 1, period / 3]
                    .map(move |phase| move |x| periodic(x, period, stripe.max(1), phase))
            })
        })
        .collect();
    for (width, height) in [
        (179, 180),
        (358, 180),
        (513, 252),
        (720, 200),
        (1024, 512),
        (2056, 1238),
    ] {
        for pattern in &patterns {
            cases.push((width, height, pattern));
        }
    }
    for &(width, height, coloured) in &cases {
        let total = width * height;
        let stride = total.div_ceil(DECISION_SAMPLES).max(1);
        let share = (0..width).filter(|&x| coloured(x)).count() as f64 / width as f64;
        let (mut taken, mut hits) = (0usize, 0usize);
        for ordinal in stratified_sample(total, stride, Offsets::Hashed) {
            taken += 1;
            hits += usize::from(coloured(ordinal % width));
        }
        let sampled = hits as f64 / taken as f64;
        let spread = (share * (1.0 - share) / taken as f64).sqrt();
        assert!(
            (sampled - share).abs() <= 5.0 * spread + 0.01,
            "{width} × {height}: sampled {sampled}, share {share}, stride {stride}"
        );
    }
}

/// The offsets are a hash of the stratum's number, spread over the stride:
/// every offset of a small stride is taken about equally often, and the same
/// stratum always takes the same one.
#[test]
fn stratum_offsets_spread_over_the_stride() {
    for stride in [2, 3, 4, 7, 167] {
        let strata = 1000 * stride;
        let mut counts = vec![0usize; stride];
        for stratum in 0..strata {
            let offset = stratum_offset(stratum, stride);
            assert!(offset < stride);
            assert_eq!(offset, stratum_offset(stratum, stride));
            counts[offset] += 1;
        }
        assert!(
            counts.iter().all(|&n| (850..=1150).contains(&n)),
            "stride {stride}: {counts:?}"
        );
    }
    assert_eq!(stratum_offset(12_345, 1), 0);
}

/// One frame of each kind (the first, a change in the global palette, a new
/// exact palette, the carried palette, a new learned palette that replaces
/// the carried one, a new exact one that replaces it, a patch of the global
/// palette, a palette of 255 colours patched by a merge, one that folds) with
/// memory refused at every check in turn: each refused call changes nothing
/// (the carried palette included), the same call then succeeds, and the GIF
/// is the GIF of a stream never refused.
#[test]
fn memory_refused_at_any_point_changes_nothing() {
    let (width, height) = (48, 30);
    let first = busy_page(width, height, 11);
    let (red, green) = ([220, 30, 40], [20, 160, 60]);
    let mut panel = first.clone();
    paint(&mut panel, width, rect(2, 20, 20, 8), red);
    paint(&mut panel, width, rect(30, 8, 6, 4), green);
    let mut swapped = panel.clone();
    paint(&mut swapped, width, rect(2, 20, 20, 8), green);
    paint(&mut swapped, width, rect(30, 8, 6, 4), red);
    let noise = busy_page(width, height, 12);
    let nudge = nudged(&noise, width, rect(0, 0, width, height));
    let mut novel = nudge.clone();
    paint(&mut novel, width, rect(4, 4, 12, 6), [255, 0, 255]);
    let mut moved = first.clone();
    paint(&mut moved, width, rect(30, 2, 4, 4), [33, 37, 41]);
    // A block of 100 colours (a new exact palette, then carried), then those
    // in up to nine shades each with a few pixels of a colour they lack (the
    // carried palette patched in free entries).
    let block = rect(0, 0, 40, 25);
    let shade = |k: usize, step: usize| {
        let k = k % 100;
        let (red, blue) = (k * 2 + step % 3, 255 - k * 2 - step / 3 % 3);
        [red as u8, 100, blue as u8]
    };
    let mut grad = novel.clone();
    let mut patch_free = novel.clone();
    for (k, (x, y)) in (0..block.height)
        .flat_map(|y| (0..block.width).map(move |x| (x, y)))
        .enumerate()
    {
        paint(&mut grad, width, rect(x, y, 1, 1), shade(k, 0));
        paint(&mut patch_free, width, rect(x, y, 1, 1), shade(k, k / 7));
    }
    let mut random = Xorshift(13);
    for _ in 0..20 {
        let (x, y) = (random.below(block.width), random.below(block.height));
        paint(&mut patch_free, width, rect(x, y, 1, 1), [0, 255, 0]);
    }
    // Exactly 255 colours (a new exact palette, then carried), then half of
    // them a level redder with a few pixels of a colour they lack (the
    // carried palette, every entry used, patched by a merge).
    let all: Vec<u8> = (0..width * height)
        .flat_map(|i| {
            let k = (i % PALETTE_COLORS) as u8;
            [k, k, 128, 255]
        })
        .collect();
    let mut merge: Vec<u8> = nudged(&all, width, rect(0, 0, width, height / 2));
    sprinkle(&mut random, &mut merge, &[[255, 0, 0]], 30);
    let frames: [&[u8]; 12] = [
        &first,
        &moved,
        &panel,
        &swapped,
        &noise,
        &nudge,
        &novel,
        &grad,
        &patch_free,
        &all,
        &merge,
        &first,
    ];
    // What a frame may change: the GIF written (not the ending a finish
    // wrote, which the next call takes back off anyway), the picture, the
    // colours shown, the delays, the counts and the carried palette.
    let state = |stream: &GifStream| {
        (
            stream.gif[..stream.written()].to_vec(),
            stream.previous.clone(),
            stream.shown.clone(),
            (stream.pending_delay, stream.last_at, stream.played),
            stream.stats(),
            stream.carried.as_ref().map(|p| p.colors.clone()),
        )
    };
    let run = |refuse: Option<usize>| {
        let mut stream = new_stream(width as u16, height as u16, 10, NO_LIMIT);
        let mut refused = 0;
        let mut patchings = Vec::new();
        for (k, frame) in frames.iter().enumerate() {
            let at = 10 * k as u32;
            let before = state(&stream);
            crate::memory::fail_after(refuse);
            let result = stream.add_frame(frame, at);
            crate::memory::fail_after(None);
            if result == Err(StreamError::Memory) {
                refused += 1;
                assert!(
                    before == state(&stream),
                    "{refuse:?}: frame {k} changed the stream"
                );
                stream.add_frame(frame, at).unwrap();
            } else {
                result.unwrap();
            }
            patchings.push(stream.patching.borrow().clone());
            crate::memory::fail_after(refuse.map(|n| n % 3));
            let finished = stream.finish(at + 5).map(<[u8]>::to_vec);
            crate::memory::fail_after(None);
            if finished == Err(StreamError::Memory) {
                assert!(stream.finish_bytes().is_none());
                stream.finish(at + 5).unwrap();
            }
        }
        let gif = stream.finish(200).unwrap().to_vec();
        (gif, refused, stream.stats(), patchings)
    };
    let (want, _, stats, patchings) = run(None);
    // The panel, the noise, its nudge (noise fits no palette within the
    // mean rule, and a new one fits it best), the novel colour, the 100 and
    // the 255 colours are each written in a new palette; the swapped panel in
    // the carried one; the shades of the 100 colours in it patched, and the
    // nudged 255 colours in it patched by a merge.
    assert_eq!(stats.local_palettes, 9, "{stats:?} {patchings:?}");
    assert_eq!(stats.carried_palettes, 1, "{stats:?}");
    assert_eq!(stats.patched_palettes, 2, "{stats:?} {patchings:?}");
    assert_eq!(
        patchings[8],
        [(Choice::Patched, Patching::Made { merges: 0 })],
        "{patchings:?}"
    );
    assert!(
        matches!(patchings[10][..], [(Choice::Patched, Patching::Made { merges })] if merges > 0),
        "{patchings:?}"
    );
    let mut refusals = 0;
    // Past the last check of a run, nothing is refused.
    for n in 0.. {
        let (got, refused, _, _) = run(Some(n));
        assert!(got == want, "refused at check {n}");
        if refused == 0 {
            break;
        }
        refusals += refused;
    }
    assert!(refusals > 30, "{refusals}");
}
