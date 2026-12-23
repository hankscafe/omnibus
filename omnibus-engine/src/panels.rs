//! Guided view (beta.064): where a comic page's panels are, and the order they're read in.
//!
//! Classical image processing, written for Omnibus: find the gutter colour at the page's edge, flood that
//! colour inwards, and what the flood didn't reach is panels. A page this isn't sure of is reported as a
//! whole page (`single` or `none`), because the reader then simply shows the page: a missed panel costs
//! nothing, a wrong one costs the reader their place.
//!
//! Boxes are fractions (0 to 1) of the page, so they fit the page at whatever size it's served.
//! Results are cached per page, keyed by the page's own bytes (converter::page_key), so nothing that
//! renames, moves or repacks a file makes one stale. Bump `ALGO_VERSION` when the finder changes.

use image::{DynamicImage, RgbImage};
use serde::{Deserialize, Serialize};

pub const ALGO_VERSION: u32 = 1;

/// The page is searched at no more than this many pixels on its long side. Smaller than about 1200 and
/// a manga page's 2-4 px gutters turn grey.
const MAX_SIDE: u32 = 1600;
/// Longer than this many times its width (or the reverse) is a webtoon strip or a banner, not a page.
const MAX_ASPECT: f64 = 3.0;
const MAX_PIXELS: u64 = 60_000_000;
const MAX_PANELS: usize = 24;

/// How much of the page's outer ring one colour must cover to be taken as the gutter without question.
const RING_SURE: f64 = 0.55;
/// A gutter is flat: patches of it may differ by this much (uneven scanning), not by more (that's art).
/// Patches rather than pixels, so grain doesn't count.
const MAX_UNEVEN: f64 = 10.0;
/// Where the gutter's colour is a guess, no more than this of what lies between the panels may be another
/// colour.
const MAX_GUESSED_INK: f64 = 0.35;
/// ... and the gaps are at least this wide (share of the page's short side).
const MIN_GUESSED_GAP: f64 = 0.006;
/// Red, green and blue adding up to less than this is a dark gutter.
const DARK: i32 = 180;
/// Panels smaller than this (share of the page's short side, and of its area) are page numbers, captions
/// and specks.
const MIN_SIDE: f64 = 0.06;
const MIN_AREA: f64 = 0.015;
/// One panel this large is the page: a splash with a caption strip reads better whole.
const WHOLE_PAGE: f64 = 0.75;
/// Panels covering less than this of the page's art area: something was missed.
const MIN_COVERAGE: f64 = 0.45;
/// More of the page's ink than this outside every panel found: one was missed, and stepping through the
/// rest would skip it.
const MAX_LEFT_OUT: f64 = 0.10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Two panels or more: the boxes and both orders are there.
    Panels,
    /// One panel is the page: a cover, a splash page.
    Single,
    /// No panels it's sure of.
    None,
    /// Not looked at: a strip, or too large.
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Orders { pub ltr: Vec<usize>, pub rtl: Vec<usize> }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PagePanels {
    pub v: u32,
    /// The page's own size in pixels (not the size it's served at).
    pub width: u32,
    pub height: u32,
    pub kind: Kind,
    pub panels: Vec<Rect>,
    pub order: Orders,
    /// Why a page is shown whole, in words, for the admin's panel check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

impl PagePanels {
    fn whole(kind: Kind, width: u32, height: u32, why: &str) -> Self {
        PagePanels { v: ALGO_VERSION, width, height, kind, panels: Vec::new(), order: Orders::default(), why: Some(why.to_string()) }
    }
}

/// A page's size, if it's one worth searching. Asked before decoding, so a 20,000 px strip costs nothing.
pub fn skip_reason(width: u32, height: u32) -> Option<&'static str> {
    let (w, h) = (width.max(1) as f64, height.max(1) as f64);
    if w / h > MAX_ASPECT || h / w > MAX_ASPECT { return Some("a long strip, not a page"); }
    if width as u64 * height as u64 > MAX_PIXELS { return Some("too large to search"); }
    if width < 200 || height < 200 { return Some("too small to search"); }
    None
}

pub fn skipped(width: u32, height: u32, why: &str) -> PagePanels {
    PagePanels::whole(Kind::Skipped, width, height, why)
}

/// Find a page's panels. Pure: no files, no clock.
pub fn detect(page: &DynamicImage) -> PagePanels {
    let (width, height) = (page.width(), page.height());
    if let Some(why) = skip_reason(width, height) { return skipped(width, height, why); }
    let small = if width.max(height) > MAX_SIDE { page.thumbnail(MAX_SIDE, MAX_SIDE).to_rgb8() } else { page.to_rgb8() };
    let (w, h) = (small.width() as i32, small.height() as i32);

    let candidates = backgrounds(&small);
    let sure = candidates.first().is_some_and(|b| b.coverage >= RING_SURE);
    let mut best: Option<(f64, Vec<Bx>)> = None;
    let mut why = Failure::NoPanels;
    for (i, bg) in candidates.iter().enumerate() {
        // The colour around the page is the gutter's: nothing else is tried.
        if sure && i > 0 { break; }
        match search(&small, bg, sure) {
            Ok((score, boxes)) => if best.as_ref().is_none_or(|(s, _)| score > *s) { best = Some((score, boxes)); },
            Err(f) => if i == 0 { why = f; },
        }
    }

    let Some((_, mut boxes)) = best else {
        let (kind, words) = match why {
            Failure::OnePanel => (Kind::Single, "one panel fills the page"),
            Failure::NoPanels => (Kind::None, "fewer than two panels stand clear of each other"),
            Failure::TooMany => (Kind::None, "too many separate pieces to be panels"),
            Failure::Sparse => (Kind::None, "the panels found leave too much of the page out"),
            Failure::Unframed => (Kind::None, "the pieces found aren't framed like panels"),
        };
        return PagePanels::whole(kind, width, height, words);
    };

    let ltr = reading_order(&boxes, w, h, false);
    // Panels are listed in left-to-right order, so `ltr` is always 0, 1, 2, ...
    boxes = ltr.iter().map(|&i| boxes[i]).collect();
    let rtl = reading_order(&boxes, w, h, true);
    let frac = |v: i32, of: i32| (v as f64 / of as f64 * 10_000.0).round() / 10_000.0;
    let panels: Vec<Rect> = boxes.iter()
        .map(|b| Rect { x: frac(b.x0, w), y: frac(b.y0, h), w: frac(b.w(), w), h: frac(b.h(), h) })
        .collect();
    PagePanels { v: ALGO_VERSION, width, height, kind: Kind::Panels, order: Orders { ltr: (0..panels.len()).collect(), rtl }, panels, why: None }
}

// ---------------------------------------------------------------------------------------------------
// Boxes
// ---------------------------------------------------------------------------------------------------

/// A box in the searched image's pixels; x1 and y1 are one past the last.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Bx { x0: i32, y0: i32, x1: i32, y1: i32 }

impl Bx {
    fn w(&self) -> i32 { self.x1 - self.x0 }
    fn h(&self) -> i32 { self.y1 - self.y0 }
    fn area(&self) -> i64 { self.w().max(0) as i64 * self.h().max(0) as i64 }
    fn cx(&self) -> f64 { (self.x0 + self.x1) as f64 / 2.0 }
    fn cy(&self) -> f64 { (self.y0 + self.y1) as f64 / 2.0 }
    fn overlap(&self, o: &Bx) -> Bx { Bx { x0: self.x0.max(o.x0), y0: self.y0.max(o.y0), x1: self.x1.min(o.x1), y1: self.y1.min(o.y1) } }
    fn union(&self, o: &Bx) -> Bx { Bx { x0: self.x0.min(o.x0), y0: self.y0.min(o.y0), x1: self.x1.max(o.x1), y1: self.y1.max(o.y1) } }
}

// ---------------------------------------------------------------------------------------------------
// The gutter's colour
// ---------------------------------------------------------------------------------------------------

struct Background { rgb: [i32; 3], tolerance: i32, coverage: f64 }

fn apart(p: &[u8; 3], c: &[i32; 3]) -> i32 {
    (p[0] as i32 - c[0]).abs().max((p[1] as i32 - c[1]).abs()).max((p[2] as i32 - c[2]).abs())
}

/// The colours the gutter could be, likeliest first: the commonest ones around the page's edge, then
/// white and black where a page whose art runs off the paper meets the edge only at its gutters' ends.
fn backgrounds(img: &RgbImage) -> Vec<Background> {
    let (w, h) = (img.width(), img.height());
    let depth = ((w.min(h) as f64 * 0.015) as u32).max(4);
    let mut ring: Vec<[u8; 3]> = Vec::new();
    let mut patch: Vec<usize> = Vec::new();
    let across = (w / depth + 1) as usize;
    for y in 0..h {
        let edge_row = y < depth || y >= h - depth;
        let mut x = 0;
        while x < w {
            if !edge_row && x == depth { x = w - depth; }
            ring.push(img.get_pixel(x, y).0);
            patch.push((y / depth) as usize * across + (x / depth) as usize);
            x += 1;
        }
    }
    let mut bins = vec![(0u64, [0u64; 3]); 512];
    for p in &ring {
        let bin = &mut bins[((p[0] >> 5) as usize) << 6 | ((p[1] >> 5) as usize) << 3 | (p[2] >> 5) as usize];
        bin.0 += 1;
        for (sum, c) in bin.1.iter_mut().zip(p) { *sum += *c as u64; }
    }
    let mut common: Vec<&(u64, [u64; 3])> = bins.iter().filter(|b| b.0 > 0).collect();
    common.sort_by_key(|b| std::cmp::Reverse(b.0));
    let mut seeds: Vec<[i32; 3]> = common.iter().take(2)
        .map(|b| [(b.1[0] / b.0) as i32, (b.1[1] / b.0) as i32, (b.1[2] / b.0) as i32]).collect();
    seeds.push([255; 3]);
    seeds.push([0; 3]);

    let mut out: Vec<Background> = Vec::new();
    for seed in seeds {
        let near: Vec<&[u8; 3]> = ring.iter().filter(|p| apart(p, &seed) <= 40).collect();
        if (near.len() as f64) < ring.len() as f64 * 0.004 { continue; }
        let n = near.len() as f64;
        let mean = |c: usize| (near.iter().map(|p| p[c] as f64).sum::<f64>() / n).round() as i32;
        let rgb = [mean(0), mean(1), mean(2)];
        let spread = (near.iter().map(|p| (apart(p, &rgb) as f64).powi(2)).sum::<f64>() / n).sqrt();
        // Shadows are near-black everywhere, so a dark gutter is held tighter than a pale one.
        let dark = rgb.iter().sum::<i32>() < DARK;
        let tolerance = ((3.0 * spread) as i32).clamp(20, if dark { 28 } else { 48 });
        if out.iter().any(|b| apart(&[b.rgb[0] as u8, b.rgb[1] as u8, b.rgb[2] as u8], &rgb) <= 24) { continue; }
        let coverage = ring.iter().filter(|p| apart(p, &rgb) <= tolerance).count() as f64 / ring.len() as f64;
        // (A colour that's only here and there is a guess, and what it finds is checked harder.)
        if coverage > 0.3 && uneven(&ring, &patch, &rgb, tolerance, across * (h / depth + 1) as usize) > MAX_UNEVEN { continue; }
        out.push(Background { rgb, tolerance, coverage });
    }
    out
}

/// How much a colour drifts from patch to patch of the page's edge (standard deviation of the patches'
/// average brightness), over the patches that are mostly that colour.
fn uneven(ring: &[[u8; 3]], patch: &[usize], rgb: &[i32; 3], tolerance: i32, patches: usize) -> f64 {
    let mut sums = vec![(0u32, 0u32, 0f64); patches];
    for (p, &k) in ring.iter().zip(patch) {
        sums[k].1 += 1;
        if apart(p, rgb) <= tolerance { sums[k].0 += 1; sums[k].2 += p.iter().map(|&c| c as f64).sum::<f64>() / 3.0; }
    }
    let means: Vec<f64> = sums.iter().filter(|s| s.1 >= 16 && s.0 * 2 > s.1).map(|s| s.2 / s.0 as f64).collect();
    if means.is_empty() { return 0.0; }
    let mean = means.iter().sum::<f64>() / means.len() as f64;
    (means.iter().map(|m| (m - mean).powi(2)).sum::<f64>() / means.len() as f64).sqrt()
}

// ---------------------------------------------------------------------------------------------------
// Finding the panels
// ---------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure { OnePanel, NoPanels, TooMany, Sparse, Unframed }

/// Counts over any box in one step.
struct Sums { stride: usize, sums: Vec<u32> }

impl Sums {
    fn of(w: usize, h: usize, set: &[bool]) -> Self {
        let stride = w + 1;
        let mut sums = vec![0u32; stride * (h + 1)];
        for y in 0..h {
            let mut row = 0u32;
            for x in 0..w {
                row += set[y * w + x] as u32;
                sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + row;
            }
        }
        Sums { stride, sums }
    }
    fn count(&self, b: Bx) -> i64 {
        if b.w() <= 0 || b.h() <= 0 { return 0; }
        let at = |x: i32, y: i32| self.sums[y as usize * self.stride + x as usize] as i64;
        at(b.x1, b.y1) - at(b.x0, b.y1) - at(b.x1, b.y0) + at(b.x0, b.y0)
    }
    fn share(&self, b: Bx) -> f64 { self.count(b) as f64 / b.area().max(1) as f64 }
}

struct Field { w: i32, h: i32, gutter: Sums, outside: Sums, min_side: i32, min_area: i64, min_gap: i32 }

fn search(img: &RgbImage, bg: &Background, sure: bool) -> Result<(f64, Vec<Bx>), Failure> {
    let (w, h) = (img.width() as usize, img.height() as usize);
    let mut gutter: Vec<bool> = img.pixels().map(|p| apart(&p.0, &bg.rgb) <= bg.tolerance).collect();
    let mut outside = flood_from_edge(w, h, &gutter);
    let short = w.min(h) as f64;
    if bg.rgb.iter().sum::<i32>() < DARK {
        // Ink and shadow are the colour of a black gutter, and run into it. They're thinner than it is.
        let boxes: Vec<Bx> = components(w, h, &outside).into_iter().filter(|b| b.area() as f64 >= (w * h) as f64 * MIN_AREA).collect();
        if let Some(wide) = [gap_between(&boxes, true), gap_between(&boxes, false)].into_iter().flatten().min().filter(|g| *g >= 5) {
            gutter = at_least_this_wide(w, h, &gutter, (wide as f64 * 0.75).round() as i32);
            outside = flood_from_edge(w, h, &gutter);
        }
    }
    let field = Field {
        w: w as i32, h: h as i32,
        gutter: Sums::of(w, h, &gutter),
        outside: Sums::of(w, h, &outside),
        min_side: (short * MIN_SIDE) as i32,
        min_area: ((w * h) as f64 * MIN_AREA) as i64,
        min_gap: ((short * 0.002) as i32).max(2),
    };

    let whole = |b: &Bx| b.w() >= field.min_side && b.h() >= field.min_side && b.area() >= field.min_area;
    // A loose stroke has a large box with nothing in it and no straight side; a frame, even an empty one
    // the flood got into, has sides.
    let stray = |b: &Bx| 1.0 - field.outside.share(*b) < 0.35 && field.framing(*b) < 0.35;
    let pieces = absorb(components(w, h, &outside).into_iter().filter(|b| whole(b) && !stray(b)).collect());
    let mut boxes: Vec<Bx> = Vec::new();
    for piece in pieces { field.split(piece, &mut boxes); }
    let boxes = absorb(boxes.into_iter().filter(|b| whole(b)).collect());

    let page = (w * h) as f64;
    if boxes.iter().any(|b| b.area() as f64 >= page * WHOLE_PAGE) { return Err(Failure::OnePanel); }
    if boxes.len() < 2 { return Err(if boxes.is_empty() { Failure::NoPanels } else { Failure::OnePanel }); }
    if boxes.len() > MAX_PANELS { return Err(Failure::TooMany); }

    let total: f64 = boxes.iter().map(|b| b.area() as f64).sum();
    if total / page < MIN_COVERAGE { return Err(Failure::Sparse); }
    let ink = |b: Bx| b.area() - field.outside.count(b);
    let all = ink(Bx { x0: 0, y0: 0, x1: field.w, y1: field.h });
    if !sure {
        // What lies between the panels has to be the gutter guessed at. Frame lines with the real gutter
        // between them pass every other test.
        let between = page as i64 - boxes.iter().map(|b| b.area()).sum::<i64>();
        let inked = all - boxes.iter().map(|b| ink(*b)).sum::<i64>();
        if inked as f64 > between as f64 * MAX_GUESSED_INK { return Err(Failure::Unframed); }
        // One line of ink from edge to edge of a splash page isn't a gutter either.
        let widest = gap_between(&boxes, true).max(gap_between(&boxes, false)).unwrap_or(0);
        if (widest as f64) < short * MIN_GUESSED_GAP { return Err(Failure::Unframed); }
    }
    if boxes.iter().map(|b| ink(*b)).sum::<i64>() < ((1.0 - MAX_LEFT_OUT) * all as f64) as i64 { return Err(Failure::Sparse); }
    // Straight edges tell a panel from a figure on a plain background. Where the gutter's colour is a
    // guess (art running off every edge of the paper), more of them are asked for.
    let framed = boxes.iter().map(|b| field.framing(*b) * b.area() as f64).sum::<f64>() / total;
    if framed < if sure { 0.6 } else { 0.8 } { return Err(Failure::Unframed); }
    // Boxes mostly full of gutter colour aren't panels: loose art on a plain page, or pale panels the
    // flood got into through gaps in their frames.
    if boxes.iter().map(|b| ink(*b)).sum::<i64>() as f64 / total < 0.6 { return Err(Failure::Unframed); }
    Ok((framed, boxes))
}

/// Only the parts of the gutter's colour that a square this wide fits into. The page's edge counts as more
/// of the same, or a margin narrower than the gutters would go.
fn at_least_this_wide(w: usize, h: usize, gutter: &[bool], wide: i32) -> Vec<bool> {
    let k = wide as usize;
    let (pw, ph) = (w + 2 * k, h + 2 * k);
    let mut padded = vec![true; pw * ph];
    for y in 0..h { padded[(y + k) * pw + k..(y + k) * pw + k + w].copy_from_slice(&gutter[y * w..(y + 1) * w]); }
    let sums = Sums::of(pw, ph, &padded);
    // The top-left corners of the squares that fit; then every pixel some such square covers.
    let mut corners = vec![false; pw * ph];
    for y in 0..=ph - k {
        for x in 0..=pw - k {
            let b = Bx { x0: x as i32, y0: y as i32, x1: (x + k) as i32, y1: (y + k) as i32 };
            corners[y * pw + x] = sums.count(b) == b.area();
        }
    }
    let fits = Sums::of(pw, ph, &corners);
    let mut out = vec![false; w * h];
    for y in 0..h {
        for x in 0..w {
            let b = Bx { x0: (x + 1) as i32, y0: (y + 1) as i32, x1: (x + k + 1) as i32, y1: (y + k + 1) as i32 };
            out[y * w + x] = fits.count(b) > 0;
        }
    }
    out
}

/// Every gutter-coloured pixel that can be reached from the page's edge.
fn flood_from_edge(w: usize, h: usize, gutter: &[bool]) -> Vec<bool> {
    let mut outside = vec![false; w * h];
    let mut stack: Vec<usize> = Vec::new();
    let edge = (0..w).flat_map(|x| [x, (h - 1) * w + x]).chain((0..h).flat_map(|y| [y * w, y * w + w - 1]));
    for i in edge {
        if gutter[i] && !outside[i] { outside[i] = true; stack.push(i); }
    }
    while let Some(i) = stack.pop() {
        let x = i % w;
        let mut visit = |j: usize| if gutter[j] && !outside[j] { outside[j] = true; stack.push(j); };
        if x > 0 { visit(i - 1); }
        if x + 1 < w { visit(i + 1); }
        if i >= w { visit(i - w); }
        if i + w < w * h { visit(i + w); }
    }
    outside
}

/// The boxes of what the flood left standing, touching corners counted as joined.
fn components(w: usize, h: usize, outside: &[bool]) -> Vec<Bx> {
    let mut seen = outside.to_vec();
    let mut boxes = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    for start in 0..w * h {
        if seen[start] { continue; }
        seen[start] = true;
        stack.push(start);
        let mut b = Bx { x0: w as i32, y0: h as i32, x1: 0, y1: 0 };
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            b = b.union(&Bx { x0: x as i32, y0: y as i32, x1: x as i32 + 1, y1: y as i32 + 1 });
            for ny in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let j = ny * w + nx;
                    if !seen[j] { seen[j] = true; stack.push(j); }
                }
            }
        }
        boxes.push(b);
    }
    boxes
}

/// An inset, or art standing free inside its frame, belongs to the panel around it.
fn absorb(mut boxes: Vec<Bx>) -> Vec<Bx> {
    boxes.sort_by(|a, b| b.area().cmp(&a.area()).then(a.y0.cmp(&b.y0)).then(a.x0.cmp(&b.x0)));
    let mut kept: Vec<Bx> = Vec::new();
    'next: for b in boxes {
        for k in kept.iter_mut() {
            let shared = k.overlap(&b);
            if shared.w() <= 0 || shared.h() <= 0 { continue; }
            let part = shared.area() as f64 / b.area() as f64;
            if part >= 0.5 { *k = k.union(&b); continue 'next; }
        }
        kept.push(b);
    }
    kept
}

/// The usual gap between boxes, one above the other (`below`) or side by side: the median, over boxes, of
/// the distance to the nearest. The two are kept apart because manga leaves far more between rows.
fn gap_between(boxes: &[Bx], below: bool) -> Option<i32> {
    let mut gaps: Vec<i32> = boxes.iter().filter_map(|a| boxes.iter().filter_map(|b| {
        let (gap, beside) = if below { (b.y0 - a.y1, a.x1.min(b.x1) - a.x0.max(b.x0)) } else { (b.x0 - a.x1, a.y1.min(b.y1) - a.y0.max(b.y0)) };
        (gap >= 0 && beside > 0).then_some(gap)
    }).min()).collect();
    gaps.sort_unstable();
    gaps.get(gaps.len() / 2).copied()
}

impl Field {
    /// Panels joined by a balloon, or by art drawn across the gutter, are one piece to the flood. Cut
    /// such a piece along its clearest gutter, and each part again until there is none.
    fn split(&self, piece: Bx, out: &mut Vec<Bx>) {
        let b = self.tighten(piece);
        let cut = [self.best_cut(b, false), self.best_cut(b, true)].into_iter().flatten()
            .max_by(|a, z| a.0.total_cmp(&z.0));
        let Some((_, across, from, to)) = cut else { out.push(b); return; };
        if across {
            self.split(Bx { y1: from, ..b }, out);
            self.split(Bx { y0: to, ..b }, out);
        } else {
            self.split(Bx { x1: from, ..b }, out);
            self.split(Bx { x0: to, ..b }, out);
        }
    }

    /// The clearest gutter through a box: (how clear, rows or columns, from, to). `across` looks at rows.
    fn best_cut(&self, b: Bx, across: bool) -> Option<(f64, bool, i32, i32)> {
        let (start, end) = if across { (b.y0, b.y1) } else { (b.x0, b.x1) };
        let line = |i: i32| if across { Bx { y0: i, y1: i + 1, ..b } } else { Bx { x0: i, x1: i + 1, ..b } };
        // Gutter the flood reached, with a little art across it; or a white balloon lying over it, which
        // is the gutter's colour, bar its lettering, without being reached.
        let clear = |i: i32| {
            let outside = self.outside.share(line(i));
            outside >= 0.85 || (outside >= 0.5 && self.gutter.share(line(i)) >= 0.8)
        };
        // A gutter runs out of the box at one end at least (a balloon may sit on the other). A blank
        // stretch inside a frame the flood got into, through a gap in the line, stops at the frame.
        let deep = ((self.w.min(self.h) as f64 * 0.004) as i32).max(3);
        let open = |from: i32, to: i32| {
            let ends = if across { [Bx { y0: from, y1: to, x0: b.x0, x1: b.x0 + deep }, Bx { y0: from, y1: to, x0: b.x1 - deep, x1: b.x1 }] }
                else { [Bx { x0: from, x1: to, y0: b.y0, y1: b.y0 + deep }, Bx { x0: from, x1: to, y0: b.y1 - deep, y1: b.y1 }] };
            ends.iter().any(|e| self.outside.share(*e) >= 0.5)
        };
        let mut best: Option<(f64, bool, i32, i32)> = None;
        let mut i = start + self.min_side;
        while i < end - self.min_side {
            if !clear(i) { i += 1; continue; }
            let from = i;
            let mut sum = 0.0;
            while i < end && clear(i) { sum += self.outside.share(line(i)); i += 1; }
            // Both sides must be large enough to be panels, which also keeps this off a slanted edge.
            if i - from < self.min_gap || end - i < self.min_side || clear(from - 1) || !open(from, i) { continue; }
            let score = sum / (i - from) as f64;
            if best.as_ref().is_none_or(|(s, ..)| score > *s) { best = Some((score, across, from, i)); }
        }
        best
    }

    /// Pull a box in to its content, past rows and columns that are all gutter.
    fn tighten(&self, mut b: Bx) -> Bx {
        let empty = |l: Bx| self.outside.share(l) >= 0.98;
        while b.h() > 1 && empty(Bx { y1: b.y0 + 1, ..b }) { b.y0 += 1; }
        while b.h() > 1 && empty(Bx { y0: b.y1 - 1, ..b }) { b.y1 -= 1; }
        while b.w() > 1 && empty(Bx { x1: b.x0 + 1, ..b }) { b.x0 += 1; }
        while b.w() > 1 && empty(Bx { x0: b.x1 - 1, ..b }) { b.x1 -= 1; }
        b
    }

    /// How straight a box's two straightest sides are: the share of each that has content right at it.
    /// A slanted panel keeps two; a figure or a cloud has none.
    fn framing(&self, b: Bx) -> f64 {
        let deep = ((self.w.min(self.h) as f64 * 0.012) as i32).max(2).min(b.w()).min(b.h());
        let held = |strips: &mut dyn Iterator<Item = Bx>| {
            let (mut n, mut hit) = (0, 0);
            for s in strips { n += 1; if self.outside.count(s) < s.area() { hit += 1; } }
            hit as f64 / n.max(1) as f64
        };
        let mut sides = [
            held(&mut (b.x0..b.x1).map(|x| Bx { x0: x, x1: x + 1, y0: b.y0, y1: b.y0 + deep })),
            held(&mut (b.x0..b.x1).map(|x| Bx { x0: x, x1: x + 1, y0: b.y1 - deep, y1: b.y1 })),
            held(&mut (b.y0..b.y1).map(|y| Bx { y0: y, y1: y + 1, x0: b.x0, x1: b.x0 + deep })),
            held(&mut (b.y0..b.y1).map(|y| Bx { y0: y, y1: y + 1, x0: b.x1 - deep, x1: b.x1 })),
        ];
        sides.sort_by(|a, b| b.total_cmp(a));
        (sides[0] + sides[1]) / 2.0
    }
}

// ---------------------------------------------------------------------------------------------------
// Reading order
// ---------------------------------------------------------------------------------------------------

/// The order the boxes are read in: rows top to bottom, and within a row left to right, or right to left
/// for manga. A tall panel beside a stack comes out right by itself, since no row runs past it.
fn reading_order(boxes: &[Bx], w: i32, h: i32, rtl: bool) -> Vec<usize> {
    let all: Vec<usize> = (0..boxes.len()).collect();
    if let Some(x) = spine(boxes, w, h) {
        // Two pages scanned as one: all of one page, then all of the other.
        let (left, right): (Vec<usize>, Vec<usize>) = all.into_iter().partition(|&i| boxes[i].cx() < x);
        let (first, second) = if rtl { (right, left) } else { (left, right) };
        let mut out = ordered(boxes, first, rtl);
        out.extend(ordered(boxes, second, rtl));
        return out;
    }
    ordered(boxes, all, rtl)
}

/// Where two pages meet in one wide image. Their inner margins make that gap wider than the gutters
/// around it; a landscape page's middle gutter is just another gutter.
fn spine(boxes: &[Bx], w: i32, h: i32) -> Option<f64> {
    if (w as f64) < h as f64 * 1.2 { return None; }
    let middle = w as f64 / 2.0;
    let (left, right): (Vec<&Bx>, Vec<&Bx>) = boxes.iter().partition(|b| b.cx() < middle);
    let from = left.iter().map(|b| b.x1).max()?;
    let to = right.iter().map(|b| b.x0).min()?;
    let x = (from + to) as f64 / 2.0;
    if to <= from || (x - middle).abs() > w as f64 * 0.06 { return None; }
    let gutter = gap_between(boxes, true).unwrap_or(0);
    let gap = to - from;
    (gap as f64 >= w as f64 * 0.012 && gap as f64 >= gutter as f64 * 1.5).then_some(x)
}

fn ordered(boxes: &[Bx], set: Vec<usize>, rtl: bool) -> Vec<usize> {
    if set.len() < 2 { return set; }
    // A slanted gutter makes the boxes above and below it overlap; then a row is allowed to dip into the
    // next, before columns are tried.
    let slanted = set.iter().any(|&i| set.iter().any(|&j| {
        let o = boxes[i].overlap(&boxes[j]);
        i < j && o.w() > 4 && o.h() > 4 && o.w() > o.h()
    }));
    let tries: &[(bool, f64)] = if slanted { &[(true, 0.05), (true, 0.45), (false, 0.05), (false, 0.45)] } else { &[(true, 0.05), (false, 0.05), (true, 0.25), (false, 0.25)] };
    for &(rows, slack) in tries {
        let mut groups = groups(boxes, &set, rows, slack);
        if groups.len() < 2 { continue; }
        if !rows && rtl { groups.reverse(); }
        return groups.into_iter().flat_map(|g| ordered(boxes, g, rtl)).collect();
    }
    by_pairs(boxes, set, rtl)
}

/// Split a set into rows (or columns) that don't share any of the page's height (or width), beyond
/// `slack` of the smaller box.
fn groups(boxes: &[Bx], set: &[usize], rows: bool, slack: f64) -> Vec<Vec<usize>> {
    let span = |i: usize| if rows { (boxes[i].y0, boxes[i].y1) } else { (boxes[i].x0, boxes[i].x1) };
    let mut sorted = set.to_vec();
    sorted.sort_by_key(|&i| (span(i), i));
    // Two boxes belong together when they share more than the slack; a group is everything so connected.
    let together = |a: usize, b: usize| {
        let ((a0, a1), (b0, b1)) = (span(a), span(b));
        let shared = a1.min(b1) - a0.max(b0);
        shared as f64 > slack * (a1 - a0).min(b1 - b0) as f64
    };
    let mut out: Vec<Vec<usize>> = Vec::new();
    for i in sorted {
        let (mut joined, rest): (Vec<Vec<usize>>, Vec<Vec<usize>>) = out.into_iter().partition(|g| g.iter().any(|&j| together(i, j)));
        out = rest;
        let mut group: Vec<usize> = joined.drain(..).flatten().collect();
        group.push(i);
        out.push(group);
    }
    out.sort_by(|a, b| {
        let mid = |g: &Vec<usize>| g.iter().map(|&i| { let (s, e) = span(i); (s + e) as f64 / 2.0 }).sum::<f64>() / g.len() as f64;
        mid(a).total_cmp(&mid(b))
    });
    out
}

/// Panels no straight cut separates (a pinwheel): what lies above comes first, then what lies earlier in
/// the reading direction, settled one panel at a time so it always finishes.
fn by_pairs(boxes: &[Bx], set: Vec<usize>, rtl: bool) -> Vec<usize> {
    let before = |a: usize, b: usize| {
        let (p, q) = (boxes[a], boxes[b]);
        let shared = p.y1.min(q.y1) - p.y0.max(q.y0);
        if (shared as f64) <= 0.4 * p.h().min(q.h()) as f64 { return p.cy() < q.cy(); }
        if rtl { p.cx() > q.cx() } else { p.cx() < q.cx() }
    };
    let mut left = set;
    let mut out = Vec::with_capacity(left.len());
    while !left.is_empty() {
        let key = |i: usize| (left.iter().filter(|&&j| j != i && before(j, i)).count(), boxes[i].y0, if rtl { -boxes[i].x1 } else { boxes[i].x0 }, i);
        let next = left.iter().copied().min_by_key(|&i| key(i)).unwrap_or(left[0]);
        left.retain(|&i| i != next);
        out.push(next);
    }
    out
}

#[cfg(test)]
#[path = "panels/tests.rs"]
mod tests;
