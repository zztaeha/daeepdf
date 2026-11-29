// A CFF2 subset as CFF: PDF 1.7 and PDF/A embed CFF, and daegun 2.0 keeps a CFF2 font's subsets CFF2.
// Each glyph is drawn again, read here with every step counted, into a Type 2 charstring, its hints with it, and each
// Font DICT's hint values go into its Private DICT.

use daegun::outline::OutlinePen;
use daegun::{Font, GlyphId, Location, Orientation, Tag};

// SIDs past the 391 standard strings name the String INDEX's own: "Adobe" and "Identity" for the ROS
const ADOBE_SID: i32 = 391;
// defaultWidthX 0, nominalWidthX 0: a glyph's width is its own operand, left out where it is 0
const PRIVATE: [u8; 4] = [139, 20, 139, 21];
// The Private DICT's hint values: BlueValues, OtherBlues, FamilyBlues, FamilyOtherBlues, StdHW, StdVW, BlueScale,
// BlueShift, BlueFuzz, StemSnapH, StemSnapV, LanguageGroup, ExpansionFactor
const HINT_VALUES: [u16; 13] = [6, 7, 8, 9, 10, 11, 1209, 1210, 1211, 1212, 1213, 1217, 1218];

// The program PDF embeds in place of `subset` (None: the subset itself), with only the tables `keep` names when given;
// a subset that can't be rewritten goes out as it is. PDF takes CFF, never CFF2: a CFF2 subset is drawn again from
// `reread`, the subset read back, and one that can't be read back or written as CFF fails instead of going out raw
pub fn program(source: &Font, reread: Option<&Font>, subset: &[u8], name: &str, keep: Option<&[&[u8; 4]]>) -> Result<Option<Vec<u8>>, String> {
    match reread {
        Some(f) if is_cff2(f) => from_cff2(f, name).and_then(|cff| rewrite(subset, keep, Some(&cff)))
            .map(Some).ok_or_else(|| "daegun: a CFF2 subset could not be written as CFF".into()),
        None if is_cff2(source) => Err("daegun: a CFF2 subset could not be read back".into()),
        _ => Ok(keep.and_then(|k| rewrite(subset, Some(k), None))),
    }
}

// The CFF2 table of `font`, a subset read back, written again as a CID-keyed CFF (ROS Adobe-Identity-0, each glyph
// its own CID, as the PDF's CIDSystemInfo says)
pub fn from_cff2(font: &Font, name: &str) -> Option<Vec<u8>> {
    let upm = font.units_per_em();
    let cff2 = Cff2::parse(font.table(Tag::new(b"CFF2"))?, f64::from(upm))?;
    let glyphs: Vec<GlyphId> = (0..font.glyph_count()).map(GlyphId).collect();
    let mut widths = Vec::new();
    font.advances(&glyphs, &Location::default(), Orientation::Horizontal, &mut widths);
    let mut work = 0;
    let charstrings: Vec<Vec<u8>> = glyphs.iter().zip(&widths).map(|(&g, &w)| {
        let mut cs = Charstring::default();
        if w != 0.0 {
            number(&mut cs.bytes, w);
        }
        let width_only = cs.bytes.len();
        // an outline that can't be read whole within its steps is left empty rather than cut off partway
        if !cff2.outline(g.0 as usize, &mut work, &mut cs) {
            cs.bytes.truncate(width_only);
        }
        cs.bytes.push(14);
        cs.bytes
    }).collect();
    let scale = (upm != 1000).then(|| 1.0 / f64::from(upm));
    let privates: Vec<Vec<u8>> = cff2.fds.iter().map(|fd| {
        let mut private = PRIVATE.to_vec();
        for (op, values) in &fd.hints {
            values.iter().for_each(|&v| private.extend(dict_number(v)));
            private.extend(if *op >= 1200 { vec![12, (op - 1200) as u8] } else { vec![*op as u8] });
        }
        private
    }).collect();
    cid_cff(&ps_name(name), scale, &charstrings, &cff2.fd_of, &privates)
}

// Each operand and operator an outline takes is a step: a glyph past MAX_GLYPH_WORK draws empty, and once a subset has
// taken MAX_WORK every glyph left does. daegun's outline bounds a glyph by its font's subroutines, not a whole subset.
const MAX_GLYPH_WORK: usize = 1 << 18;
const MAX_WORK: usize = 1 << 24;
// a lenient bound on the argument stack (CFF2's maxstack defaults to 193), and Type 2's on subroutine nesting
const MAX_STACK: usize = 513;
const MAX_DEPTH: usize = 10;
// Type 2's most stems a glyph can have
const MAX_STEMS: usize = 96;

// A CFF2 table's outlines at its default location, read here so every step is counted
struct Cff2<'a> {
    gsubrs: Vec<&'a [u8]>,
    charstrings: Vec<&'a [u8]>,
    // each glyph's Font DICT
    fd_of: Vec<u16>,
    fds: Vec<Fd<'a>>,
    // each ItemVariationData's region count, what blend reads past each default
    regions: Vec<usize>,
}

struct Fd<'a> {
    locals: Vec<&'a [u8]>,
    vsindex: usize,
    place: Option<[f64; 6]>,
    // the stems' x and y scales and offsets where the placement keeps them stems (none, or one that only scales and
    // moves), and its Private DICT's hint values so placed
    hinting: Option<[f64; 4]>,
    hints: Vec<(u16, Vec<f64>)>,
}

// The stems' scales and offsets under a placement: [x scale, y scale, x offset, y offset]; None where it turns, skews
// or flips them
fn hinting(place: Option<[f64; 6]>) -> Option<[f64; 4]> {
    match place {
        None => Some([1.0, 1.0, 0.0, 0.0]),
        Some([a, 0.0, 0.0, d, e, f]) if a > 0.0 && d > 0.0 => Some([a, d, e, f]),
        _ => None,
    }
}

// A Private DICT's hint values placed by [x scale, y scale, x offset, y offset]: a blue zone's first edge is a
// position, every other value a distance, BlueScale's pixel threshold per unit the inverse
fn placed_hints(private: &[(u16, Vec<f64>)], [sx, sy, _, dy]: [f64; 4]) -> Vec<(u16, Vec<f64>)> {
    private.iter().filter(|(op, v)| HINT_VALUES.contains(op) && !v.is_empty()).filter_map(|(op, v)| {
        let v = match op {
            6..=9 => v.iter().enumerate().map(|(i, &y)| y * sy + if i == 0 { dy } else { 0.0 }).collect(),
            10 | 1210 | 1211 | 1212 => v.iter().map(|&y| y * sy).collect(),
            11 | 1213 => v.iter().map(|&x| x * sx).collect(),
            1209 => v.iter().map(|&k| k / sy).collect(),
            _ => v.clone(),
        };
        // a real past f64's range reads as infinite, which no DICT number writes
        v.iter().all(|x: &f64| x.is_finite()).then_some((*op, v))
    }).collect()
}

fn word(data: &[u8], at: usize, size: usize) -> Option<usize> {
    Some(data.get(at..at.checked_add(size)?)?.iter().fold(0, |v, &b| v << 8 | usize::from(b)))
}

// A CFF2 INDEX's items (its count four bytes, not CFF's two)
fn index2(data: &[u8], at: usize) -> Option<Vec<&[u8]>> {
    let count = word(data, at, 4)?;
    if count == 0 {
        return Some(Vec::new());
    }
    let size = usize::from(*data.get(at + 4)?);
    let base = (at + 4).checked_add(count.checked_add(1)?.checked_mul(size)?)?;
    if !(1..=4).contains(&size) || base >= data.len() {
        return None;
    }
    let offset = |i: usize| word(data, at + 5 + i * size, size);
    (0..count).map(|i| data.get(base + offset(i)?..base + offset(i + 1)?)).collect()
}

// A DICT real's value and how many bytes it takes
fn read_real(data: &[u8]) -> Option<(f64, usize)> {
    let mut text = String::new();
    for (k, &byte) in data.iter().enumerate() {
        for n in [byte >> 4, byte & 15] {
            match n {
                0..=9 => text.push(char::from(b'0' + n)),
                10 => text.push('.'),
                11 => text.push('E'),
                12 => text.push_str("E-"),
                14 => text.push('-'),
                15 => return Some((text.parse().ok()?, k + 1)),
                _ => return None,
            }
        }
    }
    None
}

// A DICT's operators (escaped ones as 1200 + the second byte) and their operands, a blend's (a Private DICT's, over
// `regions`, each ItemVariationData's count) its values at the default location
fn dict(data: &[u8], regions: &[usize]) -> Option<Vec<(u16, Vec<f64>)>> {
    let (mut out, mut args, mut i, mut vsindex): (Vec<(u16, Vec<f64>)>, Vec<f64>, usize, usize) = (Vec::new(), Vec::new(), 0, 0);
    while i < data.len() {
        let b = data[i];
        let (arg, len) = match b {
            28 => (Some(f64::from(i16::from_be_bytes(data.get(i + 1..i + 3)?.try_into().ok()?))), 3),
            29 => (Some(f64::from(i32::from_be_bytes(data.get(i + 1..i + 5)?.try_into().ok()?))), 5),
            30 => read_real(data.get(i + 1..)?).map(|(v, len)| (Some(v), 1 + len))?,
            32..=246 => (Some(f64::from(b) - 139.0), 1),
            247..=250 => (Some(f64::from((i32::from(b) - 247) * 256 + i32::from(*data.get(i + 1)?) + 108)), 2),
            251..=254 => (Some(f64::from(-(i32::from(b) - 251) * 256 - i32::from(*data.get(i + 1)?) - 108)), 2),
            12 => (None, 2),
            _ => (None, 1),
        };
        match arg {
            Some(v) => args.push(v),
            // a blend past what the variation store holds leaves its operator no values (placed_hints drops it)
            None if b == 23 => match (args.pop(), regions.get(vsindex)) {
                (Some(n), Some(&k)) if (n as usize).checked_mul(k + 1).is_some_and(|all| all <= args.len()) => {
                    let start = args.len() - n as usize * (k + 1);
                    args.truncate(start + n as usize);
                }
                _ => args.clear(),
            },
            None => {
                if b == 22 {
                    vsindex = *args.last()? as usize;
                }
                out.push((if b == 12 { 1200 + u16::from(*data.get(i + 1)?) } else { u16::from(b) }, std::mem::take(&mut args)));
            }
        }
        i += len;
    }
    Some(out)
}

// An operator's last operand as an offset or count; a negative one reads as 0
fn operand(d: &[(u16, Vec<f64>)], op: u16) -> Option<usize> {
    d.iter().find(|(o, _)| *o == op).and_then(|(_, v)| v.last()).map(|&v| v as usize)
}

fn font_matrix(d: &[(u16, Vec<f64>)]) -> Option<[f64; 6]> {
    d.iter().find(|(o, _)| *o == 1207).and_then(|(_, v)| v[..].try_into().ok())
}

// Where daegun places a CFF outline, as it drew them before: in the Top DICT's units (its FontMatrix over its y scale),
// an FD's FontMatrix applied first (the em's, without the Top DICT's); None where that leaves font units as they are
fn placement(top: Option<[f64; 6]>, fd: Option<[f64; 6]>, upem: f64) -> Option<[f64; 6]> {
    let own = top.and_then(|t| {
        let k = if t[3] != 0.0 { t[3] } else { t[1] }.abs();
        (k != 0.0).then(|| t.map(|v| v / k))
    });
    let unit = own.unwrap_or([upem, 0.0, 0.0, upem, 0.0, 0.0]);
    let usable = |m: &[f64; 6]| m[0] * m[3] != m[2] * m[1];
    let m = match fd.map(|f| then(f, unit)).filter(usable) {
        Some(m) => m,
        None => own.filter(usable)?,
    };
    (m != [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]).then_some(m)
}

// `first`, then `after`
fn then([a, b, c, d, e, f]: [f64; 6], [p, q, r, s, t, u]: [f64; 6]) -> [f64; 6] {
    [p * a + r * b, q * a + s * b, p * c + r * d, q * c + s * d, p * e + r * f + t, q * e + s * f + u]
}

impl<'a> Cff2<'a> {
    fn parse(data: &'a [u8], upem: f64) -> Option<Self> {
        if *data.first()? != 2 {
            return None;
        }
        let header = usize::from(*data.get(2)?);
        let top_end = header + word(data, 3, 2)?;
        let top = dict(data.get(header..top_end)?, &[])?;
        let charstrings = index2(data, operand(&top, 17)?)?;
        // the variation store's ItemVariationData, after its own two-byte length
        let regions: Vec<usize> = operand(&top, 24).and_then(|at| {
            let store = at + 2;
            (0..word(data, store + 6, 2)?).map(|i| word(data, store + word(data, store + 8 + 4 * i, 4)? + 4, 2)).collect()
        }).unwrap_or_default();
        let fds = index2(data, operand(&top, 1236)?)?.into_iter().map(|fd| {
            let fd = dict(fd, &[])?;
            let place = placement(font_matrix(&top), font_matrix(&fd), upem);
            let hinting = hinting(place);
            let private = fd.into_iter().find(|(o, _)| *o == 18).map(|(_, v)| v);
            let Some(&[size, at]) = private.as_deref() else {
                return Some(Fd { locals: Vec::new(), vsindex: 0, place, hinting, hints: Vec::new() });
            };
            let (size, at) = (size as usize, at as usize);
            let private = dict(data.get(at..at.checked_add(size)?)?, &regions)?;
            let locals = operand(&private, 19).and_then(|subrs| index2(data, at.checked_add(subrs)?)).unwrap_or_default();
            let hints = hinting.map(|h| placed_hints(&private, h)).unwrap_or_default();
            Some(Fd { locals, vsindex: operand(&private, 22).unwrap_or(0), place, hinting, hints })
        }).collect::<Option<Vec<_>>>()?;
        let mut fd_of = vec![0u16; charstrings.len()];
        if let Some(at) = operand(&top, 1237) {
            // formats 0 (one byte a glyph), 3 (ranges of u16 glyphs, u8 FDs) and 4 (u32 glyphs, u16 FDs)
            let (count, glyph, fd) = match *data.get(at)? {
                0 => {
                    for (g, fd) in fd_of.iter_mut().enumerate() {
                        *fd = u16::from(*data.get(at + 1 + g)?);
                    }
                    (0, 0, 0)
                }
                3 => (word(data, at + 1, 2)?, 2, 1),
                4 => (word(data, at + 1, 4)?, 4, 2),
                _ => return None,
            };
            let ranges = at + 1 + glyph;
            for r in 0..count {
                let (at, next) = (ranges + r * (glyph + fd), ranges + (r + 1) * (glyph + fd));
                let (first, end) = (word(data, at, glyph)?, word(data, next, glyph)?.min(fd_of.len()));
                let which = u16::try_from(word(data, at + glyph, fd)?).ok()?;
                fd_of.get_mut(first..end).into_iter().flatten().for_each(|f| *f = which);
            }
        }
        Some(Cff2 { gsubrs: index2(data, top_end)?, charstrings, fd_of, fds, regions })
    }

    // Draws glyph `gid` onto `pen`, its hints too, charging its steps to `work`; false where it can't be read whole
    // within its own steps or what the subset has left
    fn outline(&self, gid: usize, work: &mut usize, pen: &mut dyn HintPen) -> bool {
        let (Some(code), Some(&fd)) = (self.charstrings.get(gid), self.fd_of.get(gid)) else { return false };
        let Some(fd) = self.fds.get(usize::from(fd)) else { return false };
        let mut run = Run { font: self, locals: &fd.locals, place: fd.place, hinting: fd.hinting, pen, stack: Vec::new(), at: (0.0, 0.0),
            open: false, start: (0.0, 0.0), line: None, held: Vec::new(), ended: false, hints: 0, vsindex: fd.vsindex, steps: 0,
            budget: MAX_GLYPH_WORK.min(MAX_WORK.saturating_sub(*work)) };
        let drawn = run.exec(code, 0).is_some();
        *work += run.steps;
        run.close();
        drawn
    }
}

// A pen that also takes a glyph's hints: a stem, hintmask or cntrmask operator, its operands and its mask
trait HintPen: OutlinePen {
    fn hint(&mut self, _op: u8, _args: &[f64], _mask: &[u8]) {}
}

struct Run<'a, 'f> {
    font: &'f Cff2<'a>,
    locals: &'f [&'a [u8]],
    place: Option<[f64; 6]>,
    hinting: Option<[f64; 4]>,
    pen: &'f mut dyn HintPen,
    stack: Vec<f64>,
    at: (f64, f64),
    open: bool,
    // where the contour started, and its last line, held until what follows shows it isn't the closing one, back at the
    // start, which Type 2 closes anyway and daegun leaves out
    start: (f32, f32),
    line: Option<(f32, f32)>,
    // hints met while a line is held, written once it is, so they keep their place in the path
    held: Vec<(u8, Vec<f64>, Vec<u8>)>,
    // an endchar ends the glyph, from a subroutine too
    ended: bool,
    hints: usize,
    vsindex: usize,
    steps: usize,
    budget: usize,
}

// A subroutine number's bias, by how many the INDEX holds
fn bias(count: usize) -> f64 {
    match count {
        0..1240 => 107.0,
        1240..33900 => 1131.0,
        _ => 32768.0,
    }
}

impl Run<'_, '_> {
    fn put(&self, (x, y): (f64, f64)) -> (f32, f32) {
        let (x, y) = self.place.map_or((x, y), |m| (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]));
        (x as f32, y as f32)
    }

    fn flush(&mut self) {
        if let Some((x, y)) = self.line.take() {
            self.pen.line_to(x, y);
        }
        self.release();
    }

    fn release(&mut self) {
        for (op, args, mask) in std::mem::take(&mut self.held) {
            self.pen.hint(op, &args, &mask);
        }
    }

    fn close(&mut self) {
        if self.open {
            if self.line != Some(self.start) {
                self.flush();
            }
            self.line = None;
            self.pen.close();
        }
        self.release();
    }

    // A stem operator's edges placed (each pair an edge and a width, the first edge from 0, the next from the last
    // one's end; a ghost's -20 and -21 kept as they are), or a mask after the hints before it
    fn hint(&mut self, op: u8, args: &[f64], mask: &[u8]) {
        // a glyph past Type 2's stems keeps those before them and no masks
        if self.hints > MAX_STEMS {
            self.hinting = None;
        }
        let Some([sx, sy, dx, dy]) = self.hinting else { return };
        let (k, offset) = if op == 1 || op == 18 { (sy, dy) } else { (sx, dx) };
        let args = args.iter().enumerate().map(|(i, &v)| match i {
            0 => v * k + offset,
            _ if i % 2 == 1 && (v == -20.0 || v == -21.0) => v,
            _ => v * k,
        }).collect();
        self.held.push((op, args, mask.to_vec()));
        if self.line.is_none() {
            self.release();
        }
    }

    fn move_to(&mut self, dx: f64, dy: f64) {
        self.close();
        self.at = (self.at.0 + dx, self.at.1 + dy);
        self.start = self.put(self.at);
        self.pen.move_to(self.start.0, self.start.1);
        self.open = true;
    }

    fn line_to(&mut self, dx: f64, dy: f64) {
        self.flush();
        self.at = (self.at.0 + dx, self.at.1 + dy);
        self.line = Some(self.put(self.at));
    }

    fn curve_to(&mut self, d: [f64; 6]) {
        self.flush();
        let a = (self.at.0 + d[0], self.at.1 + d[1]);
        let b = (a.0 + d[2], a.1 + d[3]);
        self.at = (b.0 + d[4], b.1 + d[5]);
        let ((ax, ay), (bx, by), (x, y)) = (self.put(a), self.put(b), self.put(self.at));
        self.pen.curve_to(ax, ay, bx, by, x, y);
    }

    // Type 2's operators, CFF2's blend and vsindex; None where the charstring is malformed or out of steps
    fn exec(&mut self, code: &[u8], depth: usize) -> Option<()> {
        let mut i = 0;
        while i < code.len() {
            self.steps += 1;
            if self.steps > self.budget {
                return None;
            }
            let b = code[i];
            let arg = match b {
                28 => Some((f64::from(i16::from_be_bytes(code.get(i + 1..i + 3)?.try_into().ok()?)), 3)),
                32..=246 => Some((f64::from(b) - 139.0, 1)),
                247..=250 => Some((f64::from((i32::from(b) - 247) * 256 + i32::from(*code.get(i + 1)?) + 108), 2)),
                251..=254 => Some((f64::from(-(i32::from(b) - 251) * 256 - i32::from(*code.get(i + 1)?) - 108), 2)),
                255 => Some((f64::from(i32::from_be_bytes(code.get(i + 1..i + 5)?.try_into().ok()?)) / 65536.0, 5)),
                _ => None,
            };
            if let Some((v, len)) = arg {
                if self.stack.len() == MAX_STACK {
                    return None;
                }
                self.stack.push(v);
                i += len;
                continue;
            }
            i += 1;
            let s = std::mem::take(&mut self.stack);
            match b {
                1 | 3 | 18 | 23 => {
                    self.hints += s.len() / 2;
                    self.hint(b, &s, &[]);
                }
                19 | 20 => {
                    // operands before the first mask are its vertical stems
                    if !s.is_empty() {
                        self.hints += s.len() / 2;
                        self.hint(23, &s, &[]);
                    }
                    let mask = code.get(i..i + self.hints.div_ceil(8))?;
                    // each mask byte a step, as what it writes
                    self.steps += mask.len();
                    if self.steps > self.budget {
                        return None;
                    }
                    self.hint(b, &[], mask);
                    i += mask.len();
                }
                21 if s.len() >= 2 => self.move_to(s[0], s[1]),
                22 if !s.is_empty() => self.move_to(s[0], 0.0),
                4 if !s.is_empty() => self.move_to(0.0, s[0]),
                5 => s.chunks_exact(2).for_each(|p| self.line_to(p[0], p[1])),
                6 | 7 => {
                    for (k, &d) in s.iter().enumerate() {
                        if (k % 2 == 0) == (b == 6) { self.line_to(d, 0.0) } else { self.line_to(0.0, d) }
                    }
                }
                8 => s.chunks_exact(6).for_each(|c| self.curve_to(c.try_into().unwrap())),
                24 if s.len() >= 8 => {
                    let curves = (s.len() - 2) / 6;
                    s[..curves * 6].chunks_exact(6).for_each(|c| self.curve_to(c.try_into().unwrap()));
                    self.line_to(s[curves * 6], s[curves * 6 + 1]);
                }
                25 if s.len() >= 8 => {
                    let lines = (s.len() - 6) / 2;
                    s[..lines * 2].chunks_exact(2).for_each(|p| self.line_to(p[0], p[1]));
                    self.curve_to(s[lines * 2..lines * 2 + 6].try_into().unwrap());
                }
                26 | 27 => {
                    // vvcurveto, hhcurveto: an odd count's first operand is the first curve's other coordinate
                    let (mut first, rest) = if s.len() % 2 == 1 { (s[0], &s[1..]) } else { (0.0, &s[..]) };
                    for c in rest.chunks_exact(4) {
                        self.curve_to(if b == 26 { [first, c[0], c[1], c[2], 0.0, c[3]] } else { [c[0], first, c[1], c[2], c[3], 0.0] });
                        first = 0.0;
                    }
                }
                30 | 31 => {
                    // vhcurveto, hvcurveto: curves alternating vertical and horizontal starts, the last one's final
                    // coordinate a fifth operand
                    let (mut horizontal, mut k) = (b == 31, 0);
                    while s.len() - k >= 4 {
                        let five = s.len() - k == 5;
                        let (c, last) = (&s[k..k + 4], if five { s[k + 4] } else { 0.0 });
                        self.curve_to(if horizontal { [c[0], 0.0, c[1], c[2], last, c[3]] } else { [0.0, c[0], c[1], c[2], c[3], last] });
                        k += 4 + usize::from(five);
                        horizontal = !horizontal;
                    }
                }
                10 | 29 => {
                    let subrs = if b == 10 { self.locals } else { &self.font.gsubrs[..] };
                    let n = *s.last()? + bias(subrs.len());
                    self.stack = s[..s.len() - 1].to_vec();
                    if depth == MAX_DEPTH || n < 0.0 {
                        return None;
                    }
                    let code = *subrs.get(n as usize)?;
                    self.exec(code, depth + 1)?;
                    if self.ended {
                        return Some(());
                    }
                }
                11 => {
                    self.stack = s;
                    return Some(());
                }
                14 => {
                    self.ended = true;
                    return Some(());
                }
                15 => self.vsindex = *s.last()? as usize,
                16 => {
                    // at the default location a blend's values are its defaults: n of them, then n deltas a region
                    let n = *s.last()? as usize;
                    let regions = *self.font.regions.get(self.vsindex)?;
                    let start = (s.len() - 1).checked_sub(n.checked_mul(regions + 1)?)?;
                    self.stack = s[..start + n].to_vec();
                }
                12 => {
                    let e = *code.get(i)?;
                    i += 1;
                    match e {
                        35 if s.len() >= 13 => {
                            self.curve_to(s[..6].try_into().unwrap());
                            self.curve_to(s[6..12].try_into().unwrap());
                        }
                        34 if s.len() >= 7 => {
                            self.curve_to([s[0], 0.0, s[1], s[2], s[3], 0.0]);
                            self.curve_to([s[4], 0.0, s[5], -s[2], s[6], 0.0]);
                        }
                        36 if s.len() >= 9 => {
                            self.curve_to([s[0], s[1], s[2], s[3], s[4], 0.0]);
                            self.curve_to([s[5], 0.0, s[6], s[7], s[8], -(s[1] + s[3] + s[7])]);
                        }
                        37 if s.len() >= 11 => {
                            let (dx, dy) = (s[0] + s[2] + s[4] + s[6] + s[8], s[1] + s[3] + s[5] + s[7] + s[9]);
                            let end = if dx.abs() > dy.abs() { (s[10], -dy) } else { (-dx, s[10]) };
                            self.curve_to(s[..6].try_into().unwrap());
                            self.curve_to([s[6], s[7], s[8], s[9], end.0, end.1]);
                        }
                        _ => return None,
                    }
                }
                _ => return None,
            }
        }
        Some(())
    }
}

// Relative moves, lines and curves from the point the charstring has reached, so rounding never drifts.
#[derive(Default)]
struct Charstring {
    bytes: Vec<u8>,
    at: (f64, f64),
}

impl Charstring {
    fn to(&mut self, points: &[(f64, f64)], op: u8) {
        for &(x, y) in points {
            self.at.0 += number(&mut self.bytes, x - self.at.0);
            self.at.1 += number(&mut self.bytes, y - self.at.1);
        }
        self.bytes.push(op);
    }
}

impl HintPen for Charstring {
    fn hint(&mut self, op: u8, args: &[f64], mask: &[u8]) {
        args.iter().for_each(|&v| { number(&mut self.bytes, v); });
        self.bytes.push(op);
        self.bytes.extend_from_slice(mask);
    }
}

impl OutlinePen for Charstring {
    fn move_to(&mut self, x: f32, y: f32) {
        self.to(&[(x.into(), y.into())], 21);
    }

    fn line_to(&mut self, x: f32, y: f32) {
        self.to(&[(x.into(), y.into())], 5);
    }

    // the cubic that is the same curve: each control point two thirds of the way to the quadratic's
    fn quad_to(&mut self, cx: f32, cy: f32, x: f32, y: f32) {
        let ((x0, y0), (cx, cy), (x, y)) = (self.at, (f64::from(cx), f64::from(cy)), (f64::from(x), f64::from(y)));
        let third = |a: f64, c: f64| a + (c - a) * 2.0 / 3.0;
        self.to(&[(third(x0, cx), third(y0, cy)), (third(x, cx), third(y, cy)), (x, y)], 8);
    }

    fn curve_to(&mut self, c1x: f32, c1y: f32, c2x: f32, c2y: f32, x: f32, y: f32) {
        self.to(&[(c1x.into(), c1y.into()), (c2x.into(), c2y.into()), (x.into(), y.into())], 8);
    }

    // Type 2 closes every contour at the next move or at endchar
    fn close(&mut self) {}
}

// A charstring operand, the shortest form that holds it exactly, else 16.16 fixed; returns the value written.
// Type 2 operands stop at ±32768, as a CFF2 source's own do, so nothing drawn from one is clamped.
fn number(out: &mut Vec<u8>, v: f64) -> f64 {
    let fixed = (v * 65536.0).round().clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32;
    if fixed % 65536 != 0 {
        out.push(255);
        out.extend(fixed.to_be_bytes());
        return f64::from(fixed) / 65536.0;
    }
    let i = fixed / 65536;
    match i {
        -107..=107 => out.push((i + 139) as u8),
        108..=1131 => out.extend([((i - 108) >> 8) as u8 + 247, (i - 108) as u8]),
        -1131..=-108 => out.extend([((-i - 108) >> 8) as u8 + 251, (-i - 108) as u8]),
        _ => {
            out.push(28);
            out.extend((i as i16).to_be_bytes());
        }
    }
    f64::from(i)
}

// A DICT integer in its five-byte form, so a DICT's length doesn't depend on the offsets in it
fn int5(v: usize) -> [u8; 5] {
    let [a, b, c, d] = (v as u32).to_be_bytes();
    [29, a, b, c, d]
}

// A DICT number: an integer whole, else a real
fn dict_number(v: f64) -> Vec<u8> {
    if v.fract() == 0.0 && v.abs() <= f64::from(i32::MAX) {
        let [a, b, c, d] = (v as i32).to_be_bytes();
        vec![29, a, b, c, d]
    } else {
        real(v)
    }
}

// A DICT real, as packed decimal nibbles
fn real(v: f64) -> Vec<u8> {
    let mut nibbles: Vec<u8> = format!("{v}").bytes().map(|c| match c {
        b'.' => 0xa,
        b'-' => 0xe,
        d => d - b'0',
    }).collect();
    nibbles.push(0xf);
    if nibbles.len() % 2 == 1 {
        nibbles.push(0xf);
    }
    let mut out = vec![30];
    out.extend(nibbles.chunks(2).map(|p| p[0] << 4 | p[1]));
    out
}

// An INDEX with the smallest offset size its data needs; none past a Card16 count
fn index(items: &[&[u8]]) -> Option<Vec<u8>> {
    let count = u16::try_from(items.len()).ok()?;
    if count == 0 {
        return Some(vec![0, 0]);
    }
    let last = 1 + items.iter().map(|i| i.len()).sum::<usize>();
    let size = (1..=4u8).find(|&s| (last as u64) < 1u64 << (8 * u32::from(s)))?;
    let mut out = count.to_be_bytes().to_vec();
    out.push(size);
    let mut at = 1usize;
    for offset in std::iter::once(1).chain(items.iter().map(|i| { at += i.len(); at })) {
        out.extend(&(offset as u32).to_be_bytes()[4 - usize::from(size)..]);
    }
    items.iter().for_each(|i| out.extend_from_slice(i));
    Some(out)
}

// A CID-keyed CFF of `charstrings`, glyph g CID g in Font DICT `fd_of[g]`, each Font DICT's Private DICT one of
// `privates`; a font of more than CFF's 256 is written in one, with no hint values
fn cid_cff(name: &[u8], scale: Option<f64>, charstrings: &[Vec<u8>], fd_of: &[u16], privates: &[Vec<u8>]) -> Option<Vec<u8>> {
    let n = charstrings.len();
    let one = [PRIVATE.to_vec()];
    let (fd_of, privates): (&[u16], &[Vec<u8>]) = if privates.is_empty() || privates.len() > 256 { (&[], &one) } else { (fd_of, privates) };
    let name_index = index(&[name])?;
    let strings = index(&[b"Adobe", b"Identity"])?;
    let global_subrs = index(&[])?;
    // identity: glyph g is CID g; format 0 with no entries when .notdef is all there is
    let charset = match u16::try_from(n.saturating_sub(2)).ok()? {
        _ if n < 2 => vec![0],
        left => [vec![2, 0, 1], left.to_be_bytes().to_vec()].concat(),
    };
    // format 3: a range where each run of glyphs in one Font DICT starts, then the glyph count
    let fd = |g: usize| fd_of.get(g).copied().unwrap_or(0);
    let starts: Vec<usize> = (0..n.max(1)).filter(|&g| g == 0 || fd(g) != fd(g - 1)).collect();
    let mut fd_select = vec![3];
    fd_select.extend(u16::try_from(starts.len()).ok()?.to_be_bytes());
    for &g in &starts {
        fd_select.extend(u16::try_from(g).ok()?.to_be_bytes());
        fd_select.push(u8::try_from(fd(g)).ok().filter(|&f| usize::from(f) < privates.len())?);
    }
    fd_select.extend(u16::try_from(n).ok()?.to_be_bytes());
    let charstrings = index(&charstrings.iter().map(Vec::as_slice).collect::<Vec<_>>())?;
    let top = |charset_at: usize, fd_select_at: usize, charstrings_at: usize, fd_array_at: usize| {
        // ROS in the short integer forms DICTs share with charstrings: readers such as veraPDF look for it at byte 5
        let mut t = Vec::new();
        for v in [ADOBE_SID, ADOBE_SID + 1, 0] {
            number(&mut t, f64::from(v));
        }
        t.extend([12, 30]);
        t.extend(int5(n));
        t.extend([12, 34]);
        if let Some(k) = scale {
            [real(k), vec![139, 139], real(k), vec![139, 139]].iter().for_each(|p| t.extend(p));
            t.extend([12, 7]);
        }
        t.extend(int5(charset_at));
        t.push(15);
        t.extend(int5(fd_select_at));
        t.extend([12, 37]);
        t.extend(int5(charstrings_at));
        t.push(17);
        t.extend(int5(fd_array_at));
        t.extend([12, 36]);
        t
    };
    let font_dicts = |private_at: usize| {
        let mut at = private_at;
        privates.iter().map(|p| {
            let d = [&int5(p.len())[..], &int5(at), &[18]].concat();
            at += p.len();
            d
        }).collect::<Vec<_>>()
    };
    let fd_array = |private_at: usize| index(&font_dicts(private_at).iter().map(Vec::as_slice).collect::<Vec<_>>());
    let start = 4 + name_index.len() + index(&[&top(0, 0, 0, 0)])?.len() + strings.len() + global_subrs.len();
    let fd_select_at = start + charset.len();
    let charstrings_at = fd_select_at + fd_select.len();
    let fd_array_at = charstrings_at + charstrings.len();
    let private_at = fd_array_at + fd_array(0)?.len();
    let mut out = vec![1, 0, 4, 4];
    for part in [
        name_index,
        index(&[&top(start, fd_select_at, charstrings_at, fd_array_at)])?,
        strings,
        global_subrs,
        charset,
        fd_select,
        charstrings,
        fd_array(private_at)?,
        privates.concat(),
    ] {
        out.extend(part);
    }
    Some(out)
}

// The PostScript name as CFF's Name INDEX takes it: printable ASCII without spaces or delimiters
fn ps_name(name: &str) -> Vec<u8> {
    let kept: Vec<u8> = name.bytes().filter(|b| b.is_ascii_graphic() && !b"[](){}<>/%".contains(b)).take(127).collect();
    if kept.is_empty() { b"Font".to_vec() } else { kept }
}

// The sfnt with only the tables `keep` names (all when None) and `cff` as its CFF table in place of its CFF2: the
// directory rewritten in tag order, each table padded to four bytes, and head's checksum adjustment set for the result
pub fn rewrite(sfnt: &[u8], keep: Option<&[&[u8; 4]]>, cff: Option<&[u8]>) -> Option<Vec<u8>> {
    let read = |at: usize, n: usize| sfnt.get(at..at + n);
    let u32_at = |at: usize| read(at, 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
    let count = usize::from(u16::from_be_bytes(read(4, 2)?.try_into().ok()?));
    let mut tables: Vec<([u8; 4], Vec<u8>)> = Vec::with_capacity(count);
    for i in 0..count {
        let rec = 12 + 16 * i;
        let tag: [u8; 4] = read(rec, 4)?.try_into().ok()?;
        let (offset, length) = (u32_at(rec + 8)? as usize, u32_at(rec + 12)? as usize);
        let table = match cff {
            Some(data) if &tag == b"CFF2" => (*b"CFF ", data.to_vec()),
            _ => (tag, read(offset, length)?.to_vec()),
        };
        if keep.is_none_or(|k| k.contains(&&table.0)) {
            tables.push(table);
        }
    }
    tables.sort_by(|a, b| a.0.cmp(&b.0));
    let checksum = |b: &[u8]| b.chunks(4).fold(0u32, |s, c| {
        let mut w = [0u8; 4];
        w[..c.len()].copy_from_slice(c);
        s.wrapping_add(u32::from_be_bytes(w))
    });
    let n = tables.len() as u16;
    let pow = 1u16 << (15 - n.leading_zeros().min(15));
    let mut out = read(0, 4)?.to_vec();
    for v in [n, pow * 16, pow.trailing_zeros() as u16, n * 16 - pow * 16] {
        out.extend(v.to_be_bytes());
    }
    let mut at = 12 + 16 * tables.len();
    let mut head_at = None;
    for (tag, bytes) in &mut tables {
        if tag == b"head" && bytes.len() >= 12 {
            bytes[8..12].fill(0);
            head_at = Some(at);
        }
        out.extend(*tag);
        out.extend(checksum(bytes).to_be_bytes());
        out.extend((at as u32).to_be_bytes());
        out.extend((bytes.len() as u32).to_be_bytes());
        at += bytes.len().next_multiple_of(4);
    }
    for (_, bytes) in &tables {
        out.extend(bytes);
        out.resize(out.len().next_multiple_of(4), 0);
    }
    if let Some(h) = head_at {
        let adjust = 0xB1B0_AFBAu32.wrapping_sub(checksum(&out));
        out[h + 8..h + 12].copy_from_slice(&adjust.to_be_bytes());
    }
    Some(out)
}

// Whether the subset's outlines are CFF2's
pub fn is_cff2(font: &Font) -> bool {
    font.has_table(Tag::new(b"CFF2"))
}

#[cfg(test)]
mod tests {
    use super::*;

    // The operands and operators of a charstring this module writes, back as numbers and op codes, a mask operator's
    // bytes after its code (as many as the stems before it take)
    fn decode(cs: &[u8]) -> Vec<Result<f64, Vec<u8>>> {
        let (mut out, mut i, mut args, mut stems) = (Vec::new(), 0, 0, 0);
        while i < cs.len() {
            let b = cs[i];
            let (v, len) = match b {
                32..=246 => (Ok(f64::from(b) - 139.0), 1),
                247..=250 => (Ok(f64::from((i32::from(b) - 247) * 256 + i32::from(cs[i + 1]) + 108)), 2),
                251..=254 => (Ok(f64::from(-(i32::from(b) - 251) * 256 - i32::from(cs[i + 1]) - 108)), 2),
                28 => (Ok(f64::from(i16::from_be_bytes([cs[i + 1], cs[i + 2]]))), 3),
                255 => (Ok(f64::from(i32::from_be_bytes([cs[i + 1], cs[i + 2], cs[i + 3], cs[i + 4]])) / 65536.0), 5),
                1 | 3 | 18 | 23 => { stems += args / 2; (Err(vec![b]), 1) }
                19 | 20 => {
                    stems += args / 2;
                    let mask = 1 + usize::div_ceil(stems, 8);
                    (Err(cs[i..i + mask].to_vec()), mask)
                }
                op => (Err(vec![op]), 1),
            };
            args = if v.is_ok() { args + 1 } else { 0 };
            out.push(v);
            i += len;
        }
        out
    }

    // The least daegun opens as a font: head's unitsPerEm, maxp's glyph count, and a CFF2 table
    fn bare_cff2() -> Vec<u8> {
        sfnt(vec![2, 0, 5, 0, 0], 1)
    }

    fn sfnt(cff2: Vec<u8>, glyphs: u16) -> Vec<u8> {
        let mut head = vec![0u8; 54];
        head[18..20].copy_from_slice(&1000u16.to_be_bytes());
        let maxp = [&[0, 0, 0x50, 0][..], &glyphs.to_be_bytes()].concat();
        let tables: [(&[u8; 4], Vec<u8>); 3] = [(b"CFF2", cff2), (b"head", head), (b"maxp", maxp)];
        let mut out = [&b"OTTO"[..], &3u16.to_be_bytes(), &[0; 6]].concat();
        let mut at = 12 + 16 * tables.len();
        for (tag, data) in &tables {
            out.extend([&tag[..], &[0; 4], &(at as u32).to_be_bytes(), &(data.len() as u32).to_be_bytes()].concat());
            at += data.len().next_multiple_of(4);
        }
        for (_, data) in &tables {
            out.extend(data);
            out.resize(out.len().next_multiple_of(4), 0);
        }
        out
    }

    #[test]
    fn a_cff2_subset_that_cannot_be_read_back_fails_rather_than_going_out_as_cff2() {
        let source = Font::from_bytes(&bare_cff2()).unwrap();
        assert!(is_cff2(&source));
        assert_eq!(program(&source, None, b"not a font", "F", None), Err("daegun: a CFF2 subset could not be read back".into()));
    }

    #[test]
    fn a_rewrite_keeps_the_tables_asked_for_with_cff_for_cff2_and_balances_the_file() {
        let out = rewrite(&bare_cff2(), Some(&[b"CFF ", b"head"]), Some(&[1, 2, 3])).unwrap();
        let word = |at: usize| u32::from_be_bytes(out[at..at + 4].try_into().unwrap());
        let tags: Vec<&[u8]> = (0..usize::from(u16::from_be_bytes([out[4], out[5]]))).map(|i| &out[12 + 16 * i..16 + 16 * i]).collect();
        assert_eq!(tags, [&b"CFF "[..], b"head"]);
        assert_eq!(&out[word(20) as usize..][..word(24) as usize], [1, 2, 3]);
        assert_eq!((0..out.len()).step_by(4).fold(0u32, |s, at| s.wrapping_add(word(at))), 0xB1B0_AFBA);
        assert_eq!(rewrite(b"not a font", None, None), None);
    }

    #[test]
    fn every_operand_form_reads_back_as_written() {
        for v in [0.0, 107.0, -107.0, 108.0, -108.0, 1131.0, -1131.0, 1132.0, -1132.0, 32767.0, -32768.0, 0.5, -0.25, 1234.5] {
            let mut cs = Vec::new();
            let written = number(&mut cs, v);
            assert_eq!(decode(&cs), vec![Ok(written)], "{v}");
            assert!((written - v).abs() <= 1.0 / 65536.0, "{v} written as {written}");
        }
        assert_eq!(number(&mut Vec::new(), 40000.0), f64::from(i32::MAX) / 65536.0, "past the range, the largest operand");
    }

    #[derive(Default)]
    struct Points(Vec<(f32, f32)>);
    impl HintPen for Points {}
    impl OutlinePen for Points {
        fn move_to(&mut self, x: f32, y: f32) { self.0.push((x, y)) }
        fn line_to(&mut self, x: f32, y: f32) { self.0.push((x, y)) }
        fn quad_to(&mut self, _: f32, _: f32, x: f32, y: f32) { self.0.push((x, y)) }
        fn curve_to(&mut self, a: f32, b: f32, c: f32, d: f32, x: f32, y: f32) { self.0.extend([(a, b), (c, d), (x, y)]) }
        fn close(&mut self) {}
    }

    // A CFF2 INDEX of `items`, two-byte offsets
    fn index(items: &[Vec<u8>]) -> Vec<u8> {
        let mut out = [&(items.len() as u32).to_be_bytes()[..], &[2]].concat();
        let mut at = 1u16;
        out.extend(at.to_be_bytes());
        for item in items {
            at += item.len() as u16;
            out.extend(at.to_be_bytes());
        }
        out.extend(items.concat());
        out
    }

    // A CFF2 table: a Top DICT (`top` ahead of the CharStrings and FDArray offsets), the global subroutines, the
    // glyphs, one empty Font DICT, then `tail`
    fn table(top: &[u8], gsubrs: Vec<Vec<u8>>, glyphs: Vec<Vec<u8>>, tail: &[u8]) -> Vec<u8> {
        let offset = |v: usize| [&[29][..], &(v as i32).to_be_bytes()].concat();
        let top_len = top.len() + 13;
        let gsubrs = index(&gsubrs);
        let charstrings = 5 + top_len + gsubrs.len();
        let charstrings_index = index(&glyphs);
        let fds = charstrings + charstrings_index.len();
        let top = [top, &offset(charstrings), &[17], &offset(fds), &[12, 36]].concat();
        [&[2, 0, 5][..], &(top_len as u16).to_be_bytes(), &top, &gsubrs, &charstrings_index, &index(&[vec![]]), tail].concat()
    }

    // A crafted glyph calling a chain of subroutines, each calling the next 64 times, stops at its steps, and once a
    // subset has taken its own every glyph left stops at once
    #[test]
    fn a_crafted_cff2_glyph_stops_at_its_steps_and_a_subset_at_its_own() {
        let chain = (1..10).map(|next: u8| [33 + next - 1, 29].repeat(64)).chain([vec![139, 139, 5]]).collect();
        let data = table(&[], chain, vec![vec![32, 29]; 100], &[]);
        let cff2 = Cff2::parse(&data, 1000.0).unwrap();
        let mut work = 0;
        let started = std::time::Instant::now();
        for g in 0..100 {
            assert!(!cff2.outline(g, &mut work, &mut Points::default()), "glyph {g}");
        }
        assert!(work <= MAX_WORK + 100, "{work} steps");
        assert!(work >= MAX_WORK, "{work} steps");
        eprintln!("100 crafted glyphs: {work} steps in {:?}", started.elapsed());
        let mut one = 0;
        assert!(!cff2.outline(0, &mut one, &mut Points::default()));
        assert_eq!(one, MAX_GLYPH_WORK + 1);
    }

    // A sheared Top DICT FontMatrix places the outline as daegun does, and a blend's defaults are its values at the
    // default location
    #[test]
    fn a_crafted_cff2_glyph_draws_as_daegun_draws_it() {
        // FontMatrix 0.002 0 0.001 0.002 0 0, x moved by half of y; the glyph: 10 20 rmoveto, 30 (a delta of 5) 1 blend
        // hlineto, 0 40 rlineto
        let (two, one) = ([30, 0x0a, 0x00, 0x2f], [30, 0x0a, 0x00, 0x1f]);
        let top = [&two[..], &[139], &one, &two, &[139, 139, 12, 7]].concat();
        let glyph = vec![149, 159, 21, 169, 144, 140, 16, 6, 139, 179, 5];
        // a variation store: a region list of one axis, one ItemVariationData of one region
        let ivs = [&[0, 1][..], &12u32.to_be_bytes(), &[0, 1], &22u32.to_be_bytes(), &[0, 1, 0, 1], &[0, 0, 0x40, 0, 0x40, 0],
            &[0, 0, 0, 0, 0, 1, 0, 0]].concat();
        let store = [&(ivs.len() as u16).to_be_bytes()[..], &ivs].concat();
        let build = |at: usize| table(&[&top[..], &[29], &(at as i32).to_be_bytes(), &[24]].concat(), vec![vec![11]], vec![vec![], glyph.clone()], &store);
        let data = build(build(0).len() - store.len());
        let cff2 = Cff2::parse(&data, 1000.0).unwrap();
        let (mut ours, mut work) = (Points::default(), 0);
        assert!(cff2.outline(1, &mut work, &mut ours));
        assert_eq!(ours.0, [(20.0, 20.0), (50.0, 20.0), (70.0, 60.0)]);
        let font = Font::from_bytes(&sfnt(data, 2)).unwrap();
        let mut want = Points::default();
        font.outline(GlyphId(1), &Location::default(), &mut want).unwrap();
        assert_eq!(ours.0, want.0);
    }

    // Each glyph of a real CFF2 subset at an in-between weight, read here: its points and the charstring's are daegun's
    #[test]
    fn a_cff2_subset_draws_the_same_points_as_its_charstrings() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../daegun/engine/assets/test-fonts/source-serif/SourceSerif4Variable-Roman.otf");
        let Ok(bytes) = std::fs::read(path) else { return };
        let source = Font::from_bytes(&bytes).unwrap();
        let at = source.location(&[(Tag::new(b"wght"), 650.0)]);
        let glyphs: Vec<GlyphId> = (0..300).map(GlyphId).collect();
        let subset = source.subset(&glyphs, &at).unwrap();
        let font = Font::from_bytes(&subset.font).unwrap();
        assert!(is_cff2(&font));
        let here = Location::default();
        let cff2 = Cff2::parse(font.table(Tag::new(b"CFF2")).unwrap(), f64::from(font.units_per_em())).unwrap();
        let (mut checked, mut work) = (0, 0);
        for g in glyphs {
            let (mut cs, mut ours, mut want) = (Charstring::default(), Points::default(), Points::default());
            assert!(cff2.outline(g.0 as usize, &mut work, &mut cs), "glyph {}", g.0);
            cff2.outline(g.0 as usize, &mut work, &mut ours);
            font.outline(g, &here, &mut want).unwrap();
            assert_eq!(ours.0, want.0, "glyph {}", g.0);
            let (mut at, mut got, mut args) = ((0.0, 0.0), Vec::new(), Vec::new());
            for t in decode(&cs.bytes) {
                match t {
                    Ok(v) => args.push(v),
                    Err(op) if [1, 3, 18, 23, 19, 20].contains(&op[0]) => args.clear(),
                    Err(_) => {
                        for pair in args.chunks(2) {
                            at = (at.0 + pair[0], at.1 + pair[1]);
                            got.push(at);
                        }
                        args.clear();
                    }
                }
            }
            let want: Vec<(f64, f64)> = want.0.iter().map(|&(x, y)| (x.into(), y.into())).collect();
            assert_eq!(got, want, "glyph {}", g.0);
            checked += usize::from(!want.is_empty());
        }
        assert!(checked > 100, "{checked} glyphs drawn");
    }

    // A CFF INDEX's items (its count two bytes) and where it ends
    fn index1(data: &[u8], at: usize) -> (Vec<&[u8]>, usize) {
        let count = word(data, at, 2).unwrap();
        let size = usize::from(data[at + 2]);
        let base = at + 2 + (count + 1) * size;
        let offset = |i: usize| word(data, at + 3 + i * size, size).unwrap();
        ((0..count).map(|i| &data[base + offset(i)..base + offset(i + 1)]).collect(), base + offset(count))
    }

    // A converted CFF's charstrings, and each glyph's Private DICT, as its FDSelect gives it
    fn read_cff(cff: &[u8]) -> (Vec<&[u8]>, Vec<Vec<(u16, Vec<f64>)>>) {
        let top = dict(index1(cff, index1(cff, 4).1).0[0], &[]).unwrap();
        let charstrings = index1(cff, operand(&top, 17).unwrap()).0;
        let privates: Vec<Vec<(u16, Vec<f64>)>> = index1(cff, operand(&top, 1236).unwrap()).0.iter().map(|fd| {
            let v = &dict(fd, &[]).unwrap().into_iter().find(|(o, _)| *o == 18).unwrap().1;
            dict(&cff[v[1] as usize..(v[1] + v[0]) as usize], &[]).unwrap()
        }).collect();
        let at = operand(&top, 1237).unwrap();
        assert_eq!(cff[at], 3);
        let ranges = word(cff, at + 1, 2).unwrap();
        let of = |g: usize| (0..ranges).rev().find(|&r| word(cff, at + 3 + 3 * r, 2).unwrap() <= g).map(|r| usize::from(cff[at + 5 + 3 * r])).unwrap();
        (charstrings.clone(), (0..charstrings.len()).map(|g| privates[of(g)].clone()).collect())
    }

    // A crafted CFF2's hints come through as CFF's: its Private DICT's values, a blend's at the default location, and
    // its glyph's stems (a blended edge), masks and a hint replacement after a line, each where it was in the path
    #[test]
    fn a_crafted_cff2_glyphs_hints_come_through() {
        // BlueValues -15 0 500 (a delta of 7, one blend) 10, StdHW 50, BlueScale 0.04, StemSnapH 50 10, vsindex 0 first
        let private = [&[139, 22, 124, 139][..], &[248, 136, 146, 140, 23, 149, 6, 189, 10, 30, 0xa0, 0x4f, 12, 9, 189, 149, 12, 12]].concat();
        // 100 (a delta of 4, one blend) 50 hstemhm, 10 40 vstemhm, hintmask 11000000, cntrmask 10000000, 10 20 rmoveto,
        // 30 hlineto, hintmask 01000000, 0 40 rlineto; written after the glyph's width
        let glyph = vec![239, 143, 140, 16, 189, 18, 149, 179, 23, 19, 0xc0, 20, 0x80, 149, 159, 21, 169, 6, 19, 0x40, 139, 179, 5];
        let ivs = [&[0, 1][..], &12u32.to_be_bytes(), &[0, 1], &22u32.to_be_bytes(), &[0, 1, 0, 1], &[0, 0, 0x40, 0, 0x40, 0],
            &[0, 0, 0, 0, 0, 1, 0, 0]].concat();
        let store = [&(ivs.len() as u16).to_be_bytes()[..], &ivs].concat();
        let int = |v: usize| [&[29][..], &(v as i32).to_be_bytes()].concat();
        // the Font DICT names the Private DICT after the variation store; both offsets are five bytes, so lengths hold
        let build = |store_at: usize, private_at: usize| {
            let mut data = table(&[&int(store_at)[..], &[24]].concat(), vec![], vec![vec![], glyph.clone()], &store);
            // table()'s Font DICT INDEX: a four-byte count, an offset size and two offsets of two bytes
            let fds = data.len() - store.len() - 9;
            let fd = [&int(private.len())[..], &int(private_at), &[18]].concat();
            data.truncate(fds);
            data.extend([&[0, 0, 0, 1, 1, 1][..], &[1 + fd.len() as u8], &fd, &store, &private].concat());
            data
        };
        let first = build(0, 0);
        let (store_at, private_at) = (first.len() - private.len() - store.len(), first.len() - private.len());
        let data = build(store_at, private_at);
        let font = Font::from_bytes(&sfnt(data, 2)).unwrap();
        let mut widths = Vec::new();
        font.advances(&[GlyphId(1)], &Location::default(), Orientation::Horizontal, &mut widths);
        let cff = from_cff2(&font, "F").unwrap();
        let (charstrings, privates) = read_cff(&cff);
        assert_eq!(privates[1], [(20, vec![0.0]), (21, vec![0.0]), (6, vec![-15.0, 0.0, 500.0, 10.0]), (10, vec![50.0]), (1209, vec![0.04]),
            (1212, vec![50.0, 10.0])]);
        let (o, m) = (|v: f64| Ok(v), |b: &[u8]| Err(b.to_vec()));
        assert_eq!(decode(charstrings[1]), [o(f64::from(widths[0])), o(100.0), o(50.0), m(&[18]), o(10.0), o(40.0), m(&[23]), m(&[19, 0xc0]), m(&[20, 0x80]), o(10.0),
            o(20.0), m(&[21]), o(30.0), o(0.0), m(&[5]), m(&[19, 0x40]), o(0.0), o(40.0), m(&[5]), m(&[14])]);
    }

    // Past Type 2's 96 stems a glyph keeps those before them and its outline, and a hint value past f64's range is
    // left out
    #[test]
    fn hints_past_what_cff_holds_are_left_out() {
        let place = Some([1.0, 1.0, 0.0, 0.0]);
        let font = Cff2 { gsubrs: Vec::new(), charstrings: Vec::new(), fd_of: Vec::new(), fds: Vec::new(), regions: Vec::new() };
        let mut cs = Charstring::default();
        let mut run = Run { font: &font, locals: &[], place: None, hinting: place, pen: &mut cs, stack: Vec::new(), at: (0.0, 0.0), open: false,
            start: (0.0, 0.0), line: None, held: Vec::new(), ended: false, hints: 0, vsindex: 0, steps: 0, budget: MAX_GLYPH_WORK };
        // 50 stems, 50 more, a mask of 13 bytes, a line
        let stems: Vec<u8> = [139u8, 140].repeat(50);
        let code = [&stems[..], &[18], &stems, &[23], &[19], &[0xff; 13], &[149, 149, 21, 149, 139, 5]].concat();
        assert!(run.exec(&code, 0).is_some());
        run.close();
        let ops: Vec<Vec<u8>> = decode(&cs.bytes).into_iter().filter_map(Result::err).collect();
        assert_eq!(ops, [vec![18], vec![21], vec![5]], "the first 50 stems, then the outline");
        assert_eq!(placed_hints(&[(10, vec![f64::INFINITY]), (11, vec![80.0])], [1.0, 1.0, 0.0, 0.0]), [(11, vec![80.0])]);
        let private = dict(&[30, 0x1b, 0x99, 0x9f, 10], &[]).unwrap();
        assert_eq!(placed_hints(&private, [1.0, 1.0, 0.0, 0.0]), [], "1E999 reads as infinite");
    }

    // A real CFF2 subset's hints come through: each glyph's Private DICT values are its Font DICT's, as the subset has
    // them, and its stems and masks are there, in charstrings daegun reads back to the same outlines (below)
    #[test]
    fn a_cff2_subsets_hints_come_through() {
        for (path, weight) in [("source-serif/SourceSerif4Variable-Roman.otf", 650.0), ("source-han-sans/SourceHanSansJP-VF.otf", 500.0)] {
            let Ok(bytes) = std::fs::read(format!("{}/../../daegun/engine/assets/test-fonts/{path}", env!("CARGO_MANIFEST_DIR"))) else { return };
            let source = Font::from_bytes(&bytes).unwrap();
            let glyphs: Vec<GlyphId> = (0..300).map(GlyphId).collect();
            let font = Font::from_bytes(&source.subset(&glyphs, &source.location(&[(Tag::new(b"wght"), weight)])).unwrap().font).unwrap();
            let table = font.table(Tag::new(b"CFF2")).unwrap();
            let cff2 = Cff2::parse(table, f64::from(font.units_per_em())).unwrap();
            let (charstrings, privates) = read_cff(Box::leak(from_cff2(&font, "F").unwrap().into_boxed_slice()));
            let mut stems = 0;
            for (g, private) in privates.iter().enumerate() {
                let fd = &cff2.fds[usize::from(cff2.fd_of[g])];
                assert!(!fd.hints.is_empty(), "{path} glyph {g}");
                assert_eq!(private[2..], fd.hints[..], "{path} glyph {g}");
                stems += decode(charstrings[g]).iter().filter(|t| t.as_ref().is_err_and(|op| [1, 3, 18, 23].contains(&op[0]))).count();
            }
            if path.contains("serif") { assert!(stems > 200, "{stems} stem operators") }
        }
    }

    // ROS's operands in their short forms, where readers such as veraPDF look for it without reading the whole Top DICT
    #[test]
    fn the_top_dict_opens_with_ros_in_its_short_forms() {
        let data = table(&[], vec![], vec![vec![], vec![149, 159, 21, 169, 6]], &[]);
        let cff = from_cff2(&Font::from_bytes(&sfnt(data, 2)).unwrap(), "F").unwrap();
        assert_eq!(index1(&cff, index1(&cff, 4).1).0[0][..7], [248, 27, 248, 28, 139, 12, 30]);
    }

    #[test]
    fn the_converted_font_reads_back_with_cff_outlines() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../daegun/engine/assets/test-fonts/source-han-sans/SourceHanSansJP-VF.otf");
        let Ok(bytes) = std::fs::read(path) else { return };
        let source = Font::from_bytes(&bytes).unwrap();
        let glyphs: Vec<GlyphId> = (0..50).map(GlyphId).collect();
        let subset = source.subset(&glyphs, &source.location(&[(Tag::new(b"wght"), 500.0)])).unwrap();
        let font = Font::from_bytes(&subset.font).unwrap();
        let converted = Font::from_bytes(&program(&source, Some(&font), &subset.font, "SourceHanSansJP", None).unwrap().unwrap()).unwrap();
        assert!(converted.has_table(Tag::new(b"CFF ")) && !is_cff2(&converted));
        let here = Location::default();
        for g in glyphs {
            let (mut a, mut b) = (Points::default(), Points::default());
            font.outline(g, &here, &mut a).unwrap();
            converted.outline(g, &here, &mut b).unwrap();
            assert_eq!(a.0, b.0, "glyph {}", g.0);
        }
    }
}

