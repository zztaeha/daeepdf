// daeepdf's engine: daegun behind the byte protocol of `src/daegun/wasm/daegun.ts` (little-endian, a u32
// length before every variable part, in through `arg_buffer`, out through `out_ptr`), fonts called by handle.

use daegun::color::BitmapImage;
use daegun::shape::{Direction, Feature, ShapeOptions};
use daegun::{Font, FontStyle, GlyphId, Location, NameId, Orientation, Tag};
use std::cell::RefCell;

mod cff;

const OK: u32 = 0;
const FAILED: u32 = 1;
const NONE: u32 = 2;

// A buffer past this is dropped after use rather than kept: a font registration can be 64 MB.
const KEEP_BYTES: usize = 1 << 20;

#[derive(Default)]
struct State {
    arg: Vec<u8>,
    out: Vec<u8>,
    err: Vec<u8>,
    fonts: Vec<Option<Font>>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

struct Args<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Args<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.at.checked_add(n).filter(|&e| e <= self.bytes.len()).ok_or("daegun: truncated arguments")?;
        let part = &self.bytes[self.at..end];
        self.at = end;
        Ok(part)
    }

    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().map_err(|_| "daegun: truncated arguments")?))
    }

    fn f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_le_bytes(self.take(8)?.try_into().map_err(|_| "daegun: truncated arguments")?))
    }

    fn bytes(&mut self) -> Result<&'a [u8], String> {
        let n = self.u32()? as usize;
        self.take(n)
    }

    fn string(&mut self) -> Result<&'a str, String> {
        std::str::from_utf8(self.bytes()?).map_err(|_| "daegun: text is not UTF-8".into())
    }

    fn glyphs(&mut self) -> Result<Vec<GlyphId>, String> {
        let n = self.u32()? as usize;
        let raw = self.take(n.checked_mul(2).ok_or("daegun: truncated arguments")?)?;
        Ok(raw.as_chunks::<2>().0.iter().map(|c| GlyphId(u32::from(u16::from_le_bytes(*c)))).collect())
    }
}

struct Out<'a>(&'a mut Vec<u8>);

impl Out<'_> {
    fn u32(&mut self, v: u32) -> &mut Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }

    fn f64(&mut self, v: f64) -> &mut Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }

    fn bytes(&mut self, v: &[u8]) -> &mut Self {
        self.u32(v.len() as u32);
        self.0.extend_from_slice(v);
        self
    }

    fn string(&mut self, v: &str) -> &mut Self {
        self.bytes(v.as_bytes())
    }

    fn u16s(&mut self, v: impl ExactSizeIterator<Item = u16>) -> &mut Self {
        self.u32(v.len() as u32);
        for x in v {
            self.0.extend_from_slice(&x.to_le_bytes());
        }
        self
    }

    fn u32s(&mut self, v: impl ExactSizeIterator<Item = u32>) -> &mut Self {
        self.u32(v.len() as u32);
        for x in v {
            self.u32(x);
        }
        self
    }

    fn f64s(&mut self, v: impl ExactSizeIterator<Item = f64>) -> &mut Self {
        self.u32(v.len() as u32);
        for x in v {
            self.f64(x);
        }
        self
    }
}

// Ok(true) answers, Ok(false) has nothing to say, Err fails with its message.
fn run(call: impl FnOnce(&mut Args, &mut Vec<Option<Font>>, &mut Out) -> Result<bool, String>) -> u32 {
    STATE.with_borrow_mut(|s| {
        let State { arg, out, err, fonts } = s;
        if out.capacity() > KEEP_BYTES {
            *out = Vec::new();
        }
        out.clear();
        let result = call(&mut Args { bytes: arg, at: 0 }, fonts, &mut Out(out));
        if arg.capacity() > KEEP_BYTES {
            *arg = Vec::new();
        }
        match result {
            Ok(true) => OK,
            Ok(false) => NONE,
            Err(e) => {
                *err = e.into_bytes();
                FAILED
            }
        }
    })
}

fn font<'a>(fonts: &'a [Option<Font>], args: &mut Args) -> Result<&'a Font, String> {
    let handle = args.u32()? as usize;
    fonts.get(handle).and_then(Option::as_ref).ok_or_else(|| "daegun: font handle is not open".into())
}

// daeepdf's weight and optical size as a location in the font; an optical size of 0 means none was asked for.
// A run's axis values as font-variation-settings lists them ("wght" 700, "opsz" 16): a tag the font lacks is ignored,
// a value is clamped to its axis, a tag named twice takes its last (Font::location), a pair that doesn't parse goes.
fn location(font: &Font, args: &mut Args) -> Result<Location, String> {
    Ok(font.location(&variations(args.string()?)))
}

fn variations(list: &str) -> Vec<(Tag, f64)> {
    list.split(',')
        .filter_map(|pair| {
            let (tag, value) = pair.trim().split_once(' ')?;
            let tag = tag.strip_prefix('"').and_then(|t| t.strip_suffix('"')).unwrap_or(tag);
            let tag: [u8; 4] = tag.as_bytes().try_into().ok()?;
            let value: f64 = value.trim().parse().ok()?;
            value.is_finite().then(|| (Tag::new(&tag), value))
        })
        .collect()
}

// daegun answers in font units; the protocol speaks PDF's 1000 units per em.
fn per_mille(font: &Font) -> f64 {
    1000.0 / f64::from(font.units_per_em().max(1))
}

fn gid16(glyph: GlyphId) -> u16 {
    u16::try_from(glyph.0).unwrap_or(0)
}

fn weight_class(font: &Font) -> u32 {
    match font.table(Tag::new(b"OS/2")).and_then(|t| t.get(4..6)) {
        Some(&[hi, lo]) if u16::from_be_bytes([hi, lo]) != 0 => u32::from(u16::from_be_bytes([hi, lo])),
        _ => 400,
    }
}

fn png_height(png: &[u8]) -> Option<i64> {
    let h = png.get(20..24)?;
    Some(i64::from(u32::from_be_bytes([h[0], h[1], h[2], h[3]])))
}

// Null when there is no room: a failed allocation aborts with the state still borrowed, and every later call traps.
#[unsafe(no_mangle)]
pub extern "C" fn arg_buffer(len: usize) -> *mut u8 {
    STATE.with_borrow_mut(|s| {
        s.arg.clear();
        if s.arg.try_reserve_exact(len).is_err() {
            return std::ptr::null_mut();
        }
        s.arg.resize(len, 0);
        s.arg.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn out_ptr() -> *const u8 {
    STATE.with_borrow(|s| s.out.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn out_len() -> usize {
    STATE.with_borrow(|s| s.out.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn err_ptr() -> *const u8 {
    STATE.with_borrow(|s| s.err.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn err_len() -> usize {
    STATE.with_borrow(|s| s.err.len())
}

// bytes, collection index (u32::MAX for a single font) -> handle, style, weight class, and each axis: tag, min,
// default, max.
// An oblique face counts as italic, as the renderer matches faces. Unexported in host tests, where libc owns the name.
#[cfg_attr(not(test), unsafe(no_mangle))]
pub extern "C" fn open() -> u32 {
    run(|args, fonts, out| {
        let bytes = args.bytes()?;
        let index = args.u32()?;
        let font = if index == u32::MAX { Font::from_bytes(bytes) } else { Font::from_collection(bytes, index as usize) }
            .map_err(|e| e.to_string())?;
        let axes = font.axes();
        let style = match font.style(&Location::default()) {
            FontStyle::Normal => "normal",
            _ => "italic",
        };
        let weight = weight_class(&font);
        // a closed font's slot is taken first, so the table stays as long as the most fonts open at once
        let handle = match fonts.iter().position(Option::is_none) {
            Some(free) => {
                fonts[free] = Some(font);
                free
            }
            None => {
                fonts.push(Some(font));
                fonts.len() - 1
            }
        };
        out.u32(handle as u32).string(style).u32(weight).u32(u32::try_from(axes.len()).unwrap_or(0));
        for axis in &axes {
            out.bytes(&axis.tag.to_bytes()).f64(axis.min).f64(axis.default).f64(axis.max);
        }
        Ok(true)
    })
}

// unexported in host tests, as open
#[cfg_attr(not(test), unsafe(no_mangle))]
pub extern "C" fn close() -> u32 {
    run(|args, fonts, _| {
        let handle = args.u32()? as usize;
        if let Some(slot) = fonts.get_mut(handle) {
            *slot = None;
        }
        Ok(true)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn has_glyph() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        out.u32(u32::from(char::from_u32(args.u32()?).is_some_and(|c| font.has_glyph(c))));
        Ok(true)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn glyph_ids() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let ids: Vec<u16> = font.glyph_ids(args.string()?).map(|g| g.map_or(0, gid16)).collect();
        out.u16s(ids.into_iter());
        Ok(true)
    })
}

// handle, an OpenType script tag ('' for none) -> the features GSUB and GPOS offer it, space-separated, as Chrome asks
// before setting caps; a script the font lacks takes the one shaping falls back to
#[unsafe(no_mangle)]
pub extern "C" fn feature_tags() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let asked = <[u8; 4]>::try_from(args.string()?.as_bytes()).ok().map(|t| Tag::new(&t));
        let script = asked.filter(|t| font.script_tags().contains(t));
        let tags: Vec<String> = font.feature_tags(script, None).into_iter().map(|t| String::from_utf8_lossy(&t.to_bytes()).into_owned()).collect();
        out.string(&tags.join(" "));
        Ok(true)
    })
}

// The features a run is shaped with, as CSS font-feature-settings lists them ("tnum", "liga" 0), any that doesn't
// parse left out.
fn features(list: &str) -> Vec<Feature> {
    list.split(',').filter_map(|f| f.parse().ok()).collect()
}

// How shape() and measure_width() shape: down a line where flags has 1, right to left where it has 2, left to right
// where it has 4 (a bidi override), else the way the text's own characters run, with these features.
fn shape_options(flags: u32, features: &[Feature]) -> ShapeOptions<'_> {
    let options = ShapeOptions::DEFAULT.with_features(features);
    if flags & 1 != 0 { return options.with_direction(Direction::TopToBottom) }
    if flags & 2 != 0 { return options.with_direction(Direction::RightToLeft) }
    if flags & 4 != 0 { options.with_direction(Direction::LeftToRight) } else { options }
}

// Clusters go back as character indices, which daeepdf reads them as; daegun gives byte offsets. Each glyph's offset
// from its pen goes too, in thousandths of the em, y up, as a mark sits over or under its letter.
#[unsafe(no_mangle)]
pub extern "C" fn shape() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let text = args.string()?;
        let at = location(font, args)?;
        let flags = args.u32()?;
        let features = features(args.string()?);
        let run = font.shape(text, &at, &shape_options(flags, &features));
        let k = per_mille(font);
        let starts: Vec<usize> = text.char_indices().map(|(i, _)| i).collect();
        let char_at = |byte: u32| starts.partition_point(|&s| s <= byte as usize).saturating_sub(1) as u32;
        out.u16s(run.glyphs.iter().map(|&g| gid16(g)))
            .f64s(run.advances.iter().map(|a| a * k))
            .u32s(run.clusters.iter().map(|&c| char_at(c)))
            .f64s(run.offsets.iter().map(|o| o.x * k))
            .f64s(run.offsets.iter().map(|o| o.y * k));
        Ok(true)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn advance_widths() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let at = location(font, args)?;
        let mut widths = Vec::new();
        font.advances(&args.glyphs()?, &at, Orientation::Horizontal, &mut widths);
        let k = per_mille(font);
        out.f64s(widths.iter().map(|w| w * k));
        Ok(true)
    })
}

// vmtx's advance, else daegun's fallback: the height from the descender to the ascender, as a browser steps upright
// text in a font without vmtx and as the shaper advances it.
#[unsafe(no_mangle)]
pub extern "C" fn vertical_advance() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let at = location(font, args)?;
        let gid = args.u32()?;
        out.f64((font.advance(GlyphId(gid), &at, Orientation::Vertical) * per_mille(font)).round());
        Ok(true)
    })
}

// post's underline thickness at a location (MVAR varying it), in thousandths of an em; -1 for a font without post.
#[unsafe(no_mangle)]
pub extern "C" fn underline_thickness() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let at = location(font, args)?;
        out.f64(font.typographic_metrics(&at).underline.map_or(-1.0, |u| u.thickness * per_mille(font)));
        Ok(true)
    })
}

// Six values a layer: glyph, red, green, blue, alpha, and 1 where it takes the text color.
#[unsafe(no_mangle)]
pub extern "C" fn colr_layers() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let Some(layers) = font.colr_layers(GlyphId(args.u32()?), 0) else { return Ok(false) };
        out.u32(layers.len() as u32);
        for layer in layers {
            let c = layer.color;
            out.u32(layer.glyph.0).u32(c.r.into()).u32(c.g.into()).u32(c.b.into()).u32(c.a.into()).u32(layer.foreground.into());
        }
        Ok(true)
    })
}

// The PNG and where its bottom-left corner sits, in pixels at its ppem from the glyph origin, y up.
// A coverage strike (EBDT) has no PNG to hand over and answers nothing.
#[unsafe(no_mangle)]
pub extern "C" fn glyph_bitmap() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let gid = GlyphId(args.u32()?);
        let ppem = u16::try_from(args.u32()?).unwrap_or(u16::MAX);
        let Some(bitmap) = font.bitmap(gid, ppem) else { return Ok(false) };
        let BitmapImage::Png(png) = bitmap.image else { return Ok(false) };
        let Some(height) = png_height(png) else { return Ok(false) };
        out.u32(u32::from(bitmap.ppem)).f64(f64::from(bitmap.left)).f64((i64::from(bitmap.top) - height) as f64).bytes(png);
        Ok(true)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn measure_width() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let text = args.string()?;
        let at = location(font, args)?;
        let size = args.f64()?;
        let features = features(args.string()?);
        let flags = args.u32()?;
        out.f64(font.shape(text, &at, &shape_options(flags, &features)).width() * per_mille(font) * size / 1000.0);
        Ok(true)
    })
}

// What a PDF reads from an embedded font (ISO 32000-1 9.9), plus what OpenType requires of a CFF font; layout,
// color and bitmap tables are dead weight there (an emoji font's sbix runs past 100 MB)
const TRUETYPE_TABLES: [&[u8; 4]; 14] =
    [b"head", b"hhea", b"hmtx", b"maxp", b"loca", b"glyf", b"cvt ", b"fpgm", b"prep", b"gasp", b"OS/2", b"post", b"vhea", b"vmtx"];
const CFF_TABLES: [&[u8; 4]; 12] = [b"head", b"hhea", b"hmtx", b"maxp", b"CFF ", b"cmap", b"name", b"OS/2", b"post", b"vhea", b"vmtx", b"VORG"];

// The subset at the instance, with the metrics and PostScript name of that instance: read back
// from the subset itself, so a bold instance reports its own cap height and box. For a PDF, only the
// tables a PDF reads; otherwise all, as a browser draws it.
#[unsafe(no_mangle)]
pub extern "C" fn subset() -> u32 {
    run(|args, fonts, out| {
        let font = font(fonts, args)?;
        let at = location(font, args)?;
        let glyphs = args.glyphs()?;
        let for_pdf = args.u32()? != 0;
        let subset = font.subset(&glyphs, &at).map_err(|e| e.to_string())?;
        let map_len = glyphs.iter().map(|g| g.0 + 1).max().unwrap_or(0);
        let reread = Font::from_bytes(&subset.font).ok();
        let metrics = reread.as_ref().unwrap_or(font);
        let here = Location::default();
        let name = reread.as_ref().and_then(|f| f.name(NameId::POSTSCRIPT_NAME, &here))
            .or_else(|| font.name(NameId::POSTSCRIPT_NAME, &here))
            .or_else(|| font.family_name(&here))
            .unwrap_or_default();
        let k = per_mille(metrics);
        let unit = |v: f64| (v * k).round();
        let bbox = metrics.bounds().map_or([0.0; 4], |b| [b.x_min, b.y_min, b.x_max, b.y_max].map(unit));
        let keep: &[&[u8; 4]] = if subset.font.starts_with(b"OTTO") { &CFF_TABLES } else { &TRUETYPE_TABLES };
        let converted = cff::program(font, reread.as_ref(), &subset.font, &name, for_pdf.then_some(keep))?;
        let program = converted.as_deref().unwrap_or(&subset.font);
        out.bytes(program)
            .u16s((0..map_len).map(|g| subset.renumbered(GlyphId(g)).map_or(0, gid16)))
            .u32(u32::from(program.starts_with(b"OTTO")))
            .f64(unit(metrics.ascender(&here))).f64(unit(metrics.descender(&here))).f64(unit(metrics.cap_height(&here)))
            .f64(bbox[0]).f64(bbox[1]).f64(bbox[2]).f64(bbox[3])
            .u32(metrics.pdf_flags(&here).bits()).f64(metrics.italic_angle(&here)).string(&name);
        Ok(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variations_read_tag_value_pairs_leaving_out_what_does_not_parse() {
        let got = variations("\"wght\" 700, opsz 16,bad, \"wdth\" x, \"slnt\"  -12.5, toolong 1, ital inf, \"ital 1");
        assert_eq!(got, vec![(Tag::new(b"wght"), 700.0), (Tag::new(b"opsz"), 16.0), (Tag::new(b"slnt"), -12.5)]);
        assert!(variations("").is_empty());
    }

    #[test]
    fn shape_options_shape_down_a_line_with_the_features_css_lists() {
        let set = features(r#""liga" 0, "tnum", 'ss01' 2, "kern" off, "frac" on"#);
        let tag = |t: &[u8; 4], v| Feature::new(Tag::new(t), v);
        assert_eq!(set, [tag(b"liga", 0), tag(b"tnum", 1), tag(b"ss01", 2), tag(b"kern", 0), tag(b"frac", 1)]);
        assert_eq!(features(""), []);
        assert_eq!(features(r#""tnum" 2x, "#), []);
        assert_eq!(shape_options(0, &[]), ShapeOptions::DEFAULT);
        assert_eq!(shape_options(1, &set), ShapeOptions::DEFAULT.with_features(&set).with_direction(Direction::TopToBottom));
        assert_eq!(shape_options(2, &set), ShapeOptions::DEFAULT.with_features(&set).with_direction(Direction::RightToLeft));
        assert_eq!(shape_options(4, &set), ShapeOptions::DEFAULT.with_features(&set).with_direction(Direction::LeftToRight));
        assert_eq!(shape_options(0, &set), ShapeOptions::DEFAULT.with_features(&set));
    }

    #[test]
    fn an_argument_buffer_with_no_room_is_null_and_later_calls_still_answer() {
        assert!(arg_buffer(usize::MAX).is_null());
        assert!(!arg_buffer(16).is_null());
        assert_eq!(out_len(), 0);
    }
}
