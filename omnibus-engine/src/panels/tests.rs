//! Pages are drawn here from a seed, so the boxes and both reading orders are known from the layout, not
//! from the finder's own ordering, and no comic's pages are in the repository.
use super::*;
use image::{codecs::jpeg::JpegEncoder, Rgb};

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 { self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17; self.0 }
    fn f(&mut self) -> f64 { (self.next() >> 11) as f64 / (1u64 << 53) as f64 }
    fn between(&mut self, a: f64, b: f64) -> f64 { a + (b - a) * self.f() }
    fn pick(&mut self, n: usize) -> usize { (self.next() % n as u64) as usize }
}

/// A layout: panels, or rows or columns of layouts with their share of the space.
#[derive(Clone)]
enum L { P, Rows(Vec<(f64, L)>), Cols(Vec<(f64, L)>) }

type Pt = (f64, f64);
#[derive(Clone)]
struct Panel { corners: [Pt; 4] }
impl Panel {
    fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> Self { Panel { corners: [(x0, y0), (x1, y0), (x1, y1), (x0, y1)] } }
    fn bounds(&self) -> [f64; 4] {
        let xs = self.corners.map(|c| c.0); let ys = self.corners.map(|c| c.1);
        let min = |v: [f64; 4]| v.into_iter().fold(f64::MAX, f64::min); let max = |v: [f64; 4]| v.into_iter().fold(f64::MIN, f64::max);
        [min(xs), min(ys), max(xs), max(ys)]
    }
    /// How deep inside the panel a point is (negative outside).
    fn depth(&self, x: f64, y: f64) -> f64 {
        (0..4).map(|i| {
            let (a, b) = (self.corners[i], self.corners[(i + 1) % 4]);
            let (dx, dy) = (b.0 - a.0, b.1 - a.1);
            (dx * (y - a.1) - dy * (x - a.0)) / (dx * dx + dy * dy).sqrt().max(1e-9)
        }).fold(f64::MAX, f64::min)
    }
}

/// Lay a tree out. Returns its panels, and their order left-to-right and right-to-left.
fn lay(l: &L, x0: f64, y0: f64, x1: f64, y1: f64, gaps: (f64, f64), panels: &mut Vec<Panel>) -> (Vec<usize>, Vec<usize>) {
    let (kids, rows) = match l {
        L::P => { panels.push(Panel::rect(x0, y0, x1, y1)); let i = panels.len() - 1; return (vec![i], vec![i]); }
        L::Rows(k) => (k, true),
        L::Cols(k) => (k, false),
    };
    let gap = if rows { gaps.0 } else { gaps.1 };
    let total: f64 = kids.iter().map(|k| k.0).sum();
    let room = if rows { y1 - y0 } else { x1 - x0 } - gap * (kids.len() - 1) as f64;
    let mut at = if rows { y0 } else { x0 };
    let mut orders = Vec::new();
    for (share, kid) in kids {
        let size = room * share / total;
        orders.push(if rows { lay(kid, x0, at, x1, at + size, gaps, panels) } else { lay(kid, at, y0, at + size, y1, gaps, panels) });
        at += size + gap;
    }
    let ltr = orders.iter().flat_map(|o| o.0.clone()).collect();
    if !rows { orders.reverse(); }
    (ltr, orders.into_iter().flat_map(|o| o.1).collect())
}

fn rows(r: &mut Rng, kids: Vec<L>) -> L { L::Rows(kids.into_iter().map(|k| (r.between(0.8, 1.3), k)).collect()) }
fn cols(r: &mut Rng, kids: Vec<L>) -> L { L::Cols(kids.into_iter().map(|k| (r.between(0.8, 1.3), k)).collect()) }
fn tier(r: &mut Rng, n: usize) -> L { if n == 1 { L::P } else { cols(r, vec![L::P; n]) } }

struct Look { gutter: [u8; 3], border: f64, art: Art }
#[derive(Clone, Copy, PartialEq)]
enum Art { Mixed, Pale, Dark, Borderless, Shadow }

struct Page { img: RgbImage, truth: Vec<[f64; 4]>, ltr: Vec<usize>, rtl: Vec<usize> }

fn paint(r: &mut Rng, w: u32, h: u32, panels: &[Panel], look: &Look) -> RgbImage {
    let mut img = RgbImage::from_pixel(w, h, Rgb(look.gutter));
    for p in panels {
        let [x0, y0, x1, y1] = p.bounds();
        let base = match look.art {
            Art::Mixed => [r.between(60.0, 230.0), r.between(60.0, 230.0), r.between(60.0, 230.0)],
            Art::Pale => { let v = r.between(248.0, 255.0); [v, v, v] }
            Art::Dark => { let v = r.between(8.0, 60.0); [v, v, v + 12.0] }
            Art::Shadow => { let v = r.between(45.0, 90.0); [v, v, v + 12.0] }
            Art::Borderless => { let v = r.between(90.0, 180.0); [v, v * 0.9, v * 0.8] }
        };
        let grid = 24.0;
        let phase = r.next();
        let noise = |x: f64, y: f64| {
            let at = |i: i64, j: i64| { let mut n = phase ^ (i as u64).wrapping_mul(0x9E3779B97F4A7C15) ^ (j as u64).wrapping_mul(0xC2B2AE3D27D4EB4F); n ^= n >> 29; n = n.wrapping_mul(0xBF58476D1CE4E5B9); n ^= n >> 32; (n & 0xffff) as f64 / 65535.0 };
            let (i, j) = ((x / grid).floor(), (y / grid).floor()); let (fx, fy) = (x / grid - i, y / grid - j); let (i, j) = (i as i64, j as i64);
            let top = at(i, j) * (1.0 - fx) + at(i + 1, j) * fx; let low = at(i, j + 1) * (1.0 - fx) + at(i + 1, j + 1) * fx;
            top * (1.0 - fy) + low * fy
        };
        // Lines of ink across the art, as figures and scenery are.
        let strokes: Vec<(f64, f64, f64, f64)> = (0..14).map(|_| (r.between(x0, x1), r.between(y0, y1), r.between(x0, x1), r.between(y0, y1))).collect();
        for y in y0.max(0.0) as u32..=(y1.min(h as f64 - 1.0) as u32) {
            for x in x0.max(0.0) as u32..=(x1.min(w as f64 - 1.0) as u32) {
                let (px, py) = (x as f64 + 0.5, y as f64 + 0.5);
                let deep = p.depth(px, py);
                if deep < 0.0 { continue; }
                if deep < look.border { img.put_pixel(x, y, Rgb([12, 12, 12])); continue; }
                let n = noise(px, py);
                let amount = match look.art { Art::Mixed => 90.0, Art::Pale => 6.0, Art::Dark => 26.0, Art::Shadow => 60.0, Art::Borderless => 60.0 };
                let mut c = base.map(|b| b + (n - 0.5) * amount);
                if look.art == Art::Mixed && x % 6 == 0 && y % 6 == 0 && n > 0.6 { c = [30.0; 3]; }
                img.put_pixel(x, y, Rgb(c.map(|v| v.clamp(0.0, 255.0) as u8)));
            }
        }
        for (ax, ay, bx, by) in strokes {
            let steps = (bx - ax).abs().max((by - ay).abs()).ceil().max(1.0);
            for i in 0..=steps as u32 {
                let t = i as f64 / steps;
                let (cx, cy) = (ax + (bx - ax) * t, ay + (by - ay) * t);
                for (dx, dy) in (-2..=2).flat_map(|dx| (-2..=2).map(move |dy| (dx as f64, dy as f64))).filter(|(dx, dy)| dx * dx + dy * dy <= 5.0) {
                    let (x, y) = ((cx + dx).floor(), (cy + dy).floor());
                    if x < 0.0 || y < 0.0 || x >= w as f64 || y >= h as f64 || p.depth(x + 0.5, y + 0.5) < look.border.max(0.01) { continue; }
                    img.put_pixel(x as u32, y as u32, Rgb(if look.art == Art::Dark { [200; 3] } else { [20; 3] }));
                }
            }
        }
    }
    img
}

fn balloon(img: &mut RgbImage, cx: f64, cy: f64, rx: f64, ry: f64) {
    let (w, h) = (img.width() as f64, img.height() as f64);
    for y in (cy - ry).max(0.0) as u32..=(cy + ry).min(h - 1.0) as u32 {
        for x in (cx - rx).max(0.0) as u32..=(cx + rx).min(w - 1.0) as u32 {
            let d = ((x as f64 - cx) / rx).powi(2) + ((y as f64 - cy) / ry).powi(2);
            if d > 1.0 { continue; }
            let edge = ((1.0 - d.sqrt()) * rx.min(ry)) < 3.0;
            let text = !edge && (y / 6) % 3 == 0 && (x / 5) % 3 != 0 && d < 0.5;
            img.put_pixel(x, y, Rgb(if edge || text { [10, 10, 10] } else { [252, 252, 252] }));
        }
    }
}

/// What a scan does to a page: grain, a JPEG, and a slight turn.
fn scan(r: &mut Rng, img: RgbImage, grain: f64, quality: u8, turn: f64, paper: [u8; 3]) -> RgbImage {
    let (w, h) = (img.width(), img.height());
    let (sin, cos) = turn.to_radians().sin_cos();
    let mut out = RgbImage::from_pixel(w, h, Rgb(paper));
    for y in 0..h {
        for x in 0..w {
            let (dx, dy) = (x as f64 - w as f64 / 2.0, y as f64 - h as f64 / 2.0);
            let (sx, sy) = (dx * cos + dy * sin + w as f64 / 2.0, dy * cos - dx * sin + h as f64 / 2.0);
            let c = if sx >= 0.0 && sy >= 0.0 && sx < w as f64 && sy < h as f64 { img.get_pixel(sx as u32, sy as u32).0 } else { paper };
            let g = (r.f() + r.f() + r.f() - 1.5) * 2.0 * grain;
            out.put_pixel(x, y, Rgb(c.map(|v| (v as f64 + g).clamp(0.0, 255.0) as u8)));
        }
    }
    let mut jpg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpg, quality).encode_image(&out).unwrap();
    image::load_from_memory(&jpg).unwrap().to_rgb8()
}

const WHITE: [u8; 3] = [255; 3];
const PAPER: [u8; 3] = [244, 238, 220];
const BLACK: [u8; 3] = [0; 3];

/// What's drawn over a page once its panels are.
type Finish = Box<dyn Fn(&mut Rng, &mut RgbImage, &[Panel])>;

/// Draw one page of a kind. None for a kind of page that must be shown whole.
fn draw(kind: &str, seed: u64) -> (Page, bool) {
    let mut r = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
    for _ in 0..8 { r.next(); }
    let (mut w, mut h) = (1000u32, 1500u32);
    let mut gap = r.between(8.0, 26.0);
    let mut margin = r.between(24.0, 60.0);
    let mut look = Look { gutter: WHITE, border: 3.0, art: Art::Mixed };
    let mut panels = Vec::new();
    let mut whole = false;
    let mut across = None; // the gap between columns, when it isn't the one between rows
    let tiers = |r: &mut Rng| { let n = 2 + r.pick(3); let kids = (0..n).map(|_| { let c = 1 + r.pick(3); tier(r, c) }).collect(); rows(r, kids) };
    let mut orders = None;
    let mut after: Option<Finish> = None;
    let layout = match kind {
        "western" | "scan" | "turned" | "paper" => tiers(&mut r),
        "nine" => { let t: Vec<L> = (0..3).map(|_| tier(&mut r, 3)).collect(); L::Rows(t.into_iter().map(|k| (1.0, k)).collect()) }
        "black" => { look = Look { gutter: BLACK, border: 0.0, art: Art::Mixed }; tiers(&mut r) }
        "colour" => { look.gutter = [170, 60, 50]; tiers(&mut r) }
        "manga" => {
            (w, h, gap, margin, look.border) = (960, 1366, r.between(4.0, 9.0), r.between(20.0, 50.0), 3.0);
            let stack = rows(&mut r, vec![L::P; 2]);
            let two = tier(&mut r, 2);
            let top = cols(&mut r, if seed.is_multiple_of(2) { vec![stack, L::P] } else { vec![L::P, stack] });
            rows(&mut r, vec![top, two])
        }
        "manga-thin" => {
            // Wide between rows, a hair between columns, as most manga is.
            (w, h, gap, margin) = (960, 1366, r.between(18.0, 30.0), r.between(20.0, 50.0));
            across = Some(r.between(4.0, 7.0));
            let t: Vec<L> = (0..3).map(|_| { let n = 1 + r.pick(3); tier(&mut r, n) }).collect();
            rows(&mut r, t)
        }
        "shadow" => { look = Look { gutter: BLACK, border: 0.0, art: Art::Shadow }; tiers(&mut r) }
        "koma" => { (w, h) = (700, 1500); rows(&mut r, vec![L::P; 4]) }
        "tall" => { let stack = rows(&mut r, vec![L::P; 3]); cols(&mut r, if seed.is_multiple_of(2) { vec![stack, L::P] } else { vec![L::P, stack] }) }
        "pale" => { look.art = Art::Pale; tiers(&mut r) }
        "borderless" => { look = Look { gutter: WHITE, border: 0.0, art: Art::Borderless }; tiers(&mut r) }
        "bleed" => { margin = 0.0; gap = r.between(12.0, 26.0); tiers(&mut r) }
        "balloon" => {
            after = Some(Box::new(|r, img, p| {
                // over the gutter between one panel and the next, as wide as 40% of the narrower one
                for i in 0..p.len() - 1 {
                    let (a, b) = (p[i].bounds(), p[i + 1].bounds());
                    if a[3] < b[1] {
                        let (l, rr) = (a[0].max(b[0]), a[2].min(b[2]));
                        let rx = (rr - l) * r.between(0.08, 0.2);
                        balloon(img, r.between(l + rx, rr - rx), (a[3] + b[1]) / 2.0, rx, r.between(35.0, 60.0));
                    } else {
                        let ry = (a[3] - a[1]) * r.between(0.08, 0.2);
                        balloon(img, (a[2] + b[0]) / 2.0, r.between(a[1] + ry, a[3] - ry), r.between(40.0, 60.0), ry);
                    }
                }
            }));
            tiers(&mut r)
        }
        "slanted" => {
            let slope = r.between(0.05, 0.2) * if seed.is_multiple_of(2) { 1.0 } else { -1.0 };
            let (x0, x1, y0, y1) = (margin, w as f64 - margin, margin, h as f64 - margin);
            let mid = (x0 + x1) / 2.0;
            let at = |x: f64, y: f64| y + (x - mid) * slope;
            let (c1, c2) = (y0 + (y1 - y0) * r.between(0.3, 0.36), y0 + (y1 - y0) * r.between(0.64, 0.7));
            let quad = |a: f64, b: f64, top: Option<f64>, low: Option<f64>| {
                let t = |x: f64| top.map_or(y0, |c| at(x, c) + gap / 2.0); let l = |x: f64| low.map_or(y1, |c| at(x, c) - gap / 2.0);
                Panel { corners: [(a, t(a)), (b, t(b)), (b, l(b)), (a, l(a))] }
            };
            panels.push(quad(x0, mid - gap / 2.0, None, Some(c1)));
            panels.push(quad(mid + gap / 2.0, x1, None, Some(c1)));
            panels.push(quad(x0, x1, Some(c1), Some(c2)));
            panels.push(quad(x0, mid - gap / 2.0, Some(c2), None));
            panels.push(quad(mid + gap / 2.0, x1, Some(c2), None));
            orders = Some((vec![0, 1, 2, 3, 4], vec![1, 0, 2, 4, 3]));
            L::P
        }
        "pinwheel" => {
            let (a, b, c, d) = (margin, w as f64 - margin, margin, h as f64 - margin);
            let (u, v) = ((b - a) * 0.38, (d - c) * 0.38);
            panels.push(Panel::rect(a, c, b - u - gap, c + v));
            panels.push(Panel::rect(b - u, c, b, d - v - gap));
            panels.push(Panel::rect(a, c + v + gap, a + u, d));
            panels.push(Panel::rect(a + u + gap, d - v, b, d));
            panels.push(Panel::rect(a + u + gap, c + v + gap, b - u - gap, d - v - gap));
            orders = Some((vec![], vec![])); // any order is somebody's; only that each panel comes once
            L::P
        }
        "inset" => {
            after = Some(Box::new(|r, img, p| {
                let b = p[0].bounds();
                let (iw, ih) = ((b[2] - b[0]) * 0.3, (b[3] - b[1]) * 0.35);
                let (x, y) = (b[0] + 30.0, b[1] + 30.0);
                let inner = paint(r, iw as u32, ih as u32, &[Panel::rect(8.0, 8.0, iw - 8.0, ih - 8.0)], &Look { gutter: WHITE, border: 3.0, art: Art::Mixed });
                image::imageops::replace(img, &inner, x as i64, y as i64);
            }));
            let two = tier(&mut r, 2);
            rows(&mut r, vec![L::P, two])
        }
        "spread" => {
            (w, h, margin) = (2000, 1400, r.between(40.0, 60.0));
            let mut both = (Vec::new(), Vec::new());
            for side in 0..2 {
                let l = L::Rows(vec![(1.0, tier(&mut r, 2)), (1.0, L::P), (1.0, tier(&mut r, 2))]); // tiers line up across the spine
                let x = side as f64 * 1000.0;
                let o = lay(&l, x + margin, margin, x + 1000.0 - margin, h as f64 - margin, (gap, across.unwrap_or(gap)), &mut panels);
                both.0.extend(o.0);
                both.1.splice(0..0, o.1);
            }
            orders = Some(both);
            L::P
        }
        "landscape" => { (w, h) = (1500, 1000); let a = tier(&mut r, 2); L::Rows(vec![(1.0, a.clone()), (1.0, a)]) }
        "across" => { (w, h) = (2000, 1400); let two = tier(&mut r, 4); rows(&mut r, vec![L::P, two]) }
        "open" => {
            // Pale panels whose hand-drawn frames have gaps the gutter colour runs in through.
            look.art = Art::Pale;
            after = Some(Box::new(|r, img, p| for q in p {
                let b = q.bounds();
                for _ in 0..3 {
                    let long = r.between(14.0, 40.0);
                    let (x, y) = if r.pick(2) == 0 { (r.between(b[0] + 30.0, b[2] - 70.0), if r.pick(2) == 0 { b[1] } else { b[3] - 6.0 }) } else { (if r.pick(2) == 0 { b[0] } else { b[2] - 6.0 }, r.between(b[1] + 30.0, b[3] - 70.0)) };
                    let across = y == b[1] || y == b[3] - 6.0;
                    for i in 0..(if across { long } else { 6.0 }) as u32 { for j in 0..(if across { 6.0 } else { long }) as u32 { img.put_pixel(x as u32 + i, y as u32 + j, Rgb(WHITE)); } }
                }
            }));
            tiers(&mut r)
        }
        "frameless" => {
            // One panel of the page is a figure on the bare paper.
            let bare = r.pick(3);
            after = Some(Box::new(move |_, img, p| {
                let b = p[bare].bounds();
                let (cx, cy, rx, ry) = ((b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0, (b[2] - b[0]) / 2.0, (b[3] - b[1]) / 2.0);
                for y in b[1] as u32..=(b[3] as u32).min(img.height() - 1) { for x in b[0] as u32..=(b[2] as u32).min(img.width() - 1) {
                    let d = ((x as f64 - cx) / rx).powi(2) + ((y as f64 - cy) / ry).powi(2);
                    img.put_pixel(x, y, if d < 0.98 { Rgb([110, 80, 70]) } else { Rgb(WHITE) });
                } }
            }));
            let two = tier(&mut r, 2);
            rows(&mut r, vec![L::P, two, L::P])
        }
        // --- pages to show whole ---
        "splash" => { whole = true; L::P }
        "fullbleed" => { whole = true; margin = -10.0; L::P }
        "overlays" => {
            whole = true; margin = -10.0;
            after = Some(Box::new(|r, img, _| for i in 0..3 {
                let inner = paint(r, 380, 360, &[Panel::rect(6.0, 6.0, 374.0, 354.0)], &Look { gutter: WHITE, border: 3.0, art: Art::Mixed });
                image::imageops::replace(img, &inner, 60 + i * 240, 80 + i * 440);
            }));
            L::P
        }
        "figures" => {
            // A white page with people on it and no frames.
            whole = true; margin = -10.0; look = Look { gutter: WHITE, border: 0.0, art: Art::Pale };
            after = Some(Box::new(|r, img, _| {
                for p in img.pixels_mut() { *p = Rgb(WHITE); }
                for i in 0..4 {
                    let (cx, cy) = (260.0 + (i % 2) as f64 * 480.0, 380.0 + (i / 2) as f64 * 740.0);
                    let (rx, ry) = (r.between(150.0, 210.0), r.between(280.0, 340.0));
                    for y in 0..1500u32 { for x in 0..1000u32 {
                        let d = ((x as f64 - cx) / rx).powi(2) + ((y as f64 - cy) / ry).powi(2);
                        let ripple = 1.0 + 0.18 * ((y as f64 / 23.0).sin() + (x as f64 / 31.0).cos());
                        if d < ripple * 0.8 { img.put_pixel(x, y, Rgb([90, 70, 60])); }
                    } }
                }
            }));
            L::P
        }
        "text" => {
            whole = true; margin = -10.0; look = Look { gutter: WHITE, border: 0.0, art: Art::Pale };
            after = Some(Box::new(|r, img, _| {
                for p in img.pixels_mut() { *p = Rgb(WHITE); }
                for line in 0..44u32 { let mut x = 90; while x < 900 { let n = 20 + r.pick(60) as u32; for yy in 0..14 { for xx in 0..n { if (xx / 3 + yy / 4) % 2 == 0 { img.put_pixel(x + xx, 90 + line * 30 + yy, Rgb([20; 3])); } } } x += n + 12; } }
            }));
            L::P
        }
        "gradient" => {
            whole = true;
            after = Some(Box::new(|_, img, p| {
                let h = img.height() as f64;
                for (x, y, px) in img.enumerate_pixels_mut() {
                    if p.iter().all(|q| q.depth(x as f64 + 0.5, y as f64 + 0.5) < 0.0) { let v = 30.0 + 210.0 * y as f64 / h; *px = Rgb([v as u8, (v * 0.8) as u8, 255 - v as u8]); }
                }
            }));
            tiers(&mut r)
        }
        "specks" => {
            // Dust, or a poor JPEG: single dark pixels all over, the gutters too.
            let share = r.between(0.01, 0.05);
            after = Some(Box::new(move |r, img, p| {
                for i in 0..p.len() - 1 {
                    let (a, b) = (p[i].bounds(), p[i + 1].bounds());
                    if a[3] < b[1] { let (l, rr) = (a[0].max(b[0]), a[2].min(b[2])); balloon(img, (l + rr) / 2.0, (a[3] + b[1]) / 2.0, (rr - l) * 0.15, 45.0); }
                }
                for p in img.pixels_mut() { if r.f() < share { *p = Rgb([40; 3]); } }
            }));
            tiers(&mut r)
        }
        "ruled" => { whole = true; gap = -4.0; look.border = 4.0; tiers(&mut r) } // one line between panels, no gutter
        other => panic!("no such page: {other}"),
    };
    let (ltr, rtl) = match orders {
        Some(o) => o,
        None => lay(&layout, margin, margin, w as f64 - margin, h as f64 - margin, (gap, across.unwrap_or(gap)), &mut panels),
    };
    let mut img = paint(&mut r, w, h, &panels, &look);
    if let Some(f) = after { f(&mut r, &mut img, &panels); }
    let img = match kind {
        "scan" => scan(&mut r, img, 14.0, 60, 0.0, WHITE),
        "turned" => { let t = r.between(-0.9, 0.9); scan(&mut r, img, 6.0, 80, t, WHITE) }
        "paper" => {
            for p in img.pixels_mut() { if p.0 == WHITE { *p = Rgb(PAPER); } }
            scan(&mut r, img, 10.0, 75, 0.0, PAPER)
        }
        _ => img,
    };
    let truth = panels.iter().map(|p| { let b = p.bounds(); [b[0].max(0.0) / w as f64, b[1].max(0.0) / h as f64, b[2].min(w as f64) / w as f64, b[3].min(h as f64) / h as f64] }).collect();
    (Page { img, truth, ltr, rtl }, whole)
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Outcome { Right, ShownWhole, Wrong }

fn judge(page: &Page, whole: bool, found: &PagePanels) -> Outcome {
    if found.kind != Kind::Panels { return if whole { Outcome::Right } else { Outcome::ShownWhole }; }
    if whole || found.panels.len() != page.truth.len() { return Outcome::Wrong; }
    // Each found panel is the drawn one it shares most with; at least 0.8 of the two together.
    let mut matched = Vec::new();
    for p in &found.panels {
        let share = |t: &[f64; 4]| {
            let i = (p.x + p.w).min(t[2]) - p.x.max(t[0]); let j = (p.y + p.h).min(t[3]) - p.y.max(t[1]);
            if i <= 0.0 || j <= 0.0 { return 0.0; }
            i * j / (p.w * p.h + (t[2] - t[0]) * (t[3] - t[1]) - i * j)
        };
        let (best, s) = page.truth.iter().enumerate().map(|(k, t)| (k, share(t))).max_by(|a, b| a.1.total_cmp(&b.1)).unwrap();
        if s < 0.8 || matched.contains(&best) { return Outcome::Wrong; }
        matched.push(best);
    }
    let read = |o: &Vec<usize>| o.iter().map(|&i| matched[i]).collect::<Vec<_>>();
    if page.ltr.is_empty() { return if found.order.rtl.len() == matched.len() { Outcome::Right } else { Outcome::Wrong }; }
    if read(&found.order.ltr) == page.ltr && read(&found.order.rtl) == page.rtl { Outcome::Right } else { Outcome::Wrong }
}

/// Kinds of page whose panels are found.
const FOUND: [&str; 24] = [
    "western", "nine", "black", "colour", "manga", "manga-thin", "koma", "tall", "shadow", "pale", "borderless", "bleed",
    "balloon", "slanted", "pinwheel", "inset", "spread", "landscape", "across", "scan", "turned", "paper", "frameless", "specks",
];
/// Kinds of page that have no panels to step through: covers, splash pages, text.
const WHOLE: [&str; 6] = ["splash", "fullbleed", "overlays", "figures", "text", "gradient"];
/// Kinds of page this finder can't do, and so must own up to: frames with gaps in them on pale art, and
/// panels with only a ruled line between them.
const BEYOND: [&str; 2] = ["open", "ruled"];

/// Draw and judge pages of one kind, several at a time. Returns how many came out right, how many were
/// shown whole instead, and the seeds of the wrong ones.
fn tally(kind: &str, seeds: std::ops::Range<u64>) -> (usize, usize, Vec<u64>) {
    let next = std::sync::atomic::AtomicU64::new(seeds.start);
    let results = std::sync::Mutex::new((0, 0, Vec::new()));
    let workers = std::thread::available_parallelism().map_or(2, |n| (n.get() * 3 / 4).max(1));
    std::thread::scope(|s| for _ in 0..workers {
        s.spawn(|| loop {
            let seed = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if seed >= seeds.end { break; }
            let (page, whole) = draw(kind, seed);
            let found = detect(&DynamicImage::ImageRgb8(page.img.clone()));
            let outcome = judge(&page, whole, &found);
            let mut r = results.lock().unwrap();
            match outcome { Outcome::Right => r.0 += 1, Outcome::ShownWhole => r.1 += 1, Outcome::Wrong => r.2.push(seed) }
            drop(r);
            if outcome != Outcome::Right { explain(kind, seed, &page, &found, outcome); }
        });
    });
    let mut r = results.into_inner().unwrap();
    r.2.sort_unstable();
    r
}

/// For tuning: say what went wrong, and draw the boxes found on the page when PANEL_LAB_OUT names a folder.
fn explain(kind: &str, seed: u64, page: &Page, found: &PagePanels, outcome: Outcome) {
    println!("{kind}-{seed}: {outcome:?}, found {} of {}, {:?}, ltr {:?} rtl {:?}", found.panels.len(), page.truth.len(), found.why, found.order.ltr, found.order.rtl);
    let Ok(dir) = std::env::var("PANEL_LAB_OUT") else { return };
    let mut img = page.img.clone();
    let (w, h) = (img.width(), img.height());
    for (n, p) in found.panels.iter().enumerate() {
        let colour = Rgb([[255, 0, 0], [0, 160, 0], [0, 0, 255], [255, 0, 255], [0, 200, 200], [255, 140, 0]][n % 6]);
        let (x0, y0) = ((p.x * w as f64) as u32, (p.y * h as f64) as u32);
        let (x1, y1) = ((((p.x + p.w) * w as f64) as u32).min(w), (((p.y + p.h) * h as f64) as u32).min(h));
        for y in y0..y1 { for x in x0..x1 { if x < x0 + 6 || x + 6 >= x1 || y < y0 + 6 || y + 6 >= y1 { img.put_pixel(x, y, colour); } } }
    }
    let _ = img.save(format!("{dir}/{kind}-{seed}.png"));
}

/// Wrong boxes cost a reader their place, so there are to be none; a page shown whole instead costs little,
/// and `spare` of them are let by. A few pages of each kind, as these run unoptimised:
/// `cargo test --release panels -- --ignored --nocapture` measures many more.
fn check(kinds: &[&str], pages: u64, spare: usize) {
    for kind in kinds {
        let (right, whole, wrong) = tally(kind, 0..pages);
        assert!(wrong.is_empty() && whole <= spare, "{kind}: {right} right, {whole} shown whole, wrong: {wrong:?}");
    }
}

#[test]
fn finds_the_panels_of_everyday_pages_and_both_reading_orders() { check(&FOUND[..12], 2, 0); }

#[test]
fn finds_the_panels_of_harder_pages_and_both_reading_orders() { check(&FOUND[12..], 2, 0); }

#[test]
fn shows_a_page_without_panels_whole() { check(&WHOLE, 2, 0); }

#[test]
fn shows_a_page_it_cannot_divide_whole() { check(&BEYOND, 3, 3); }

/// Pages where one rule alone decides, so that the rule can't be lost unnoticed.
#[test]
fn pages_that_one_rule_decides() {
    for (kind, seed, rule) in [
        ("overlays", 36, "art isn't a gutter, however common its colour is at the edge"),
        ("overlays", 108, "a guessed gutter has to be what lies between the panels"),
        ("bleed", 106, "a guessed gutter has to be what lies between the panels"),
        ("black", 46, "ink and shadow running into a black gutter don't cut a panel up"),
        ("open", 108, "a blank stretch inside a frame isn't a gutter"),
    ] {
        let (page, whole) = draw(kind, seed);
        let found = detect(&DynamicImage::ImageRgb8(page.img.clone()));
        assert_eq!(judge(&page, whole, &found), Outcome::Right, "{kind}-{seed}: {rule}: {} found, {:?}", found.panels.len(), found.why);
    }
}

/// A white page with these boxes on it, in pixels: framed, and filled with a colour that isn't quite flat.
fn boxes_on_white(boxes: &[(u32, u32, u32, u32)]) -> RgbImage {
    let mut img = RgbImage::from_pixel(1000, 1500, Rgb(WHITE));
    for &(x0, y0, x1, y1) in boxes {
        for y in y0..y1 { for x in x0..x1 {
            let frame = x < x0 + 3 || y < y0 + 3 || x + 3 >= x1 || y + 3 >= y1;
            img.put_pixel(x, y, Rgb(if frame { [10; 3] } else { [120, 90 + (x % 40) as u8, 60 + (y % 50) as u8] }));
        } }
    }
    img
}
fn look_at(img: RgbImage) -> PagePanels { detect(&DynamicImage::ImageRgb8(img)) }

#[test]
fn a_splash_page_with_a_caption_strip_is_one_panel() {
    let page = look_at(boxes_on_white(&[(30, 30, 970, 1320), (30, 1340, 970, 1470)]));
    assert_eq!((page.kind, page.panels.len()), (Kind::Single, 0));
    // Without a panel that's nearly the page, the strip is a panel like any other.
    assert_eq!(look_at(boxes_on_white(&[(30, 30, 970, 660), (30, 680, 970, 1320), (30, 1340, 970, 1470)])).panels.len(), 3);
}

#[test]
fn a_page_with_a_picture_it_missed_is_shown_whole() {
    // Half the page is two panels; the rest is a crowd, no one in it large enough to be a panel.
    let top = [(30, 30, 490, 830), (510, 30, 970, 830)];
    assert_eq!(look_at(boxes_on_white(&top)).panels.len(), 2);
    let mut img = boxes_on_white(&top);
    for i in 0..130u32 {
        let (x0, y0) = (60 + (i % 13) * 70, 870 + (i / 13) * 60);
        for y in y0..y0 + 38 { for x in x0..x0 + 38 { img.put_pixel(x, y, Rgb([80, 60, 50])); } }
    }
    let page = look_at(img);
    assert_eq!((page.kind, page.why.as_deref()), (Kind::None, Some("the panels found leave too much of the page out")));
}

#[test]
fn a_loose_stroke_is_not_a_panel() {
    let mut img = boxes_on_white(&[(30, 30, 490, 1000), (510, 30, 970, 1000)]);
    for i in 0..380u32 { for d in 0..18 { img.put_pixel(200 + i + d, 1050 + i, Rgb([10; 3])); } }
    assert_eq!(look_at(img).panels.len(), 2);
}

#[test]
fn what_stands_inside_a_panel_belongs_to_it() {
    let b = |x0, y0, x1, y1| Bx { x0, y0, x1, y1 };
    // An inset, one hanging over the frame, and one that only touches a corner.
    assert_eq!(absorb(vec![b(10, 10, 40, 40), b(0, 0, 200, 200)]), vec![b(0, 0, 200, 200)]);
    assert_eq!(absorb(vec![b(0, 0, 200, 200), b(150, 50, 220, 100)]), vec![b(0, 0, 220, 200)]);
    assert_eq!(absorb(vec![b(0, 0, 200, 200), b(190, 190, 300, 300)]).len(), 2);
}

fn found(kind: &str, seed: u64) -> PagePanels { detect(&DynamicImage::ImageRgb8(draw(kind, seed).0.img)) }

#[test]
fn panels_are_listed_left_to_right_as_shares_of_the_page() {
    let page = found("manga", 1);
    assert_eq!((page.v, page.width, page.height, page.kind), (ALGO_VERSION, 960, 1366, Kind::Panels));
    assert_eq!(page.order.ltr, (0..page.panels.len()).collect::<Vec<_>>());
    assert_ne!(page.order.rtl, page.order.ltr);
    for p in &page.panels { assert!(p.x >= 0.0 && p.y >= 0.0 && p.w > 0.0 && p.h > 0.0 && p.x + p.w <= 1.0001 && p.y + p.h <= 1.0001, "{p:?}"); }
    // A large scan is searched smaller, and comes to the same shares.
    let (small, _) = draw("western", 3);
    let large = image::imageops::resize(&small.img, 2600, 3900, image::imageops::FilterType::Triangle);
    let (a, b) = (detect(&DynamicImage::ImageRgb8(small.img)), detect(&DynamicImage::ImageRgb8(large)));
    assert_eq!((b.width, b.height, b.panels.len()), (2600, 3900, a.panels.len()));
    for (p, q) in a.panels.iter().zip(&b.panels) {
        for (x, y) in [(p.x, q.x), (p.y, q.y), (p.w, q.w), (p.h, q.h)] { assert!((x - y).abs() < 0.006, "{p:?} {q:?}"); }
    }
}

#[test]
fn says_why_a_page_is_shown_whole() {
    assert_eq!((found("splash", 1).kind, found("splash", 1).why.as_deref()), (Kind::Single, Some("one panel fills the page")));
    let text = found("text", 1);
    assert_eq!((text.kind, text.panels.len()), (Kind::None, 0));
    assert!(text.why.is_some());
    assert!(found("western", 1).why.is_none());
    let blank = detect(&DynamicImage::ImageRgb8(RgbImage::from_pixel(800, 1200, Rgb(WHITE))));
    assert_eq!(blank.kind, Kind::None);
}

#[test]
fn strips_and_giants_are_not_searched() {
    assert!(skip_reason(800, 2401).is_some());
    assert!(skip_reason(800, 2400).is_none());
    assert!(skip_reason(2401, 800).is_some());
    assert!(skip_reason(8000, 8000).is_some());
    assert!(skip_reason(199, 300).is_some());
    assert!(skip_reason(0, 0).is_some());
    let strip = detect(&DynamicImage::ImageRgb8(RgbImage::from_pixel(300, 1200, Rgb(WHITE))));
    assert_eq!((strip.kind, strip.panels.len()), (Kind::Skipped, 0));
}

#[test]
fn an_answer_reads_back_as_it_was_written() {
    let page = found("tall", 2);
    let json = serde_json::to_string(&page).unwrap();
    assert!(json.contains(r#""kind":"panels""#) && !json.contains("why"), "{json}");
    assert_eq!(serde_json::from_str::<PagePanels>(&json).unwrap(), page);
}

#[test]
#[ignore]
fn measure() {
    let n: u64 = std::env::var("PANEL_LAB_SEEDS").ok().and_then(|s| s.parse().ok()).unwrap_or(40);
    let from: u64 = std::env::var("PANEL_LAB_FROM").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let only = std::env::var("PANEL_LAB_KIND").ok();
    for kind in FOUND.iter().chain(&WHOLE).chain(&BEYOND) {
        if only.as_ref().is_some_and(|o| o != kind) { continue; }
        let t = std::time::Instant::now();
        let (right, whole, wrong) = tally(kind, from..from + n);
        println!("{kind:<11} right {right:>3}  shown whole {whole:>3}  wrong {:>3} {:?}  ({:?}/page incl. drawing)", wrong.len(), &wrong[..wrong.len().min(8)], t.elapsed() / n as u32);
    }
}
