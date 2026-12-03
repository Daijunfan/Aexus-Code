//! Keystroke spec parser, BGRA8->RGBA8 converter with blank/uniform metrics, and lossless PNG
//! writer with SHA-256 hashing for `--visual-harness`.

use std::fmt::Write as _;
use std::fs::File;
use std::io::BufWriter;
use std::path::Path;

use aexus_contract::{UiInputModifiers, UiKeyInput};
use aexus_webview::CapturedWebviewFrame;
use sha2::{Digest, Sha256};

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct CapturedFrame {
    pub width_px: u32,
    pub height_px: u32,
    pub rgba: Vec<u8>,
    pub non_blank_ratio: f64,
    pub non_uniform_ratio: f64,
    pub capture_method: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedKeySpec {
    pub base_key: String,
    pub modifiers: UiInputModifiers,
    pub text_char: Option<String>,
}

/// Parses a [`UiKeyInput`] (supporting both structured `modifiers` and combined key strings like
/// `"shift-cmd-p"`, `"cmd-+"`, `"cmd--"`, `"ctrl+c"`, `"f2"`) into a normalized [`ParsedKeySpec`].
pub(crate) fn parse_key_spec(input: &UiKeyInput) -> ParsedKeySpec {
    let mut mods = input.modifiers;
    let raw = input.key.trim();

    let base_raw = if raw.len() == 1 {
        raw.to_owned()
    } else {
        // Support both `-` and `+` chord separators while preserving literal `-` / `+` key names
        // at the end (e.g. `cmd--`, `cmd-+`, `ctrl-+`).
        let mut rest = raw;
        loop {
            let lower = rest.to_ascii_lowercase();
            if let Some(after) =
                strip_mod_prefix(&lower, rest, &["cmd", "meta", "super", "platform"])
            {
                mods.platform = true;
                rest = after;
            } else if let Some(after) = strip_mod_prefix(&lower, rest, &["ctrl", "control"]) {
                mods.control = true;
                rest = after;
            } else if let Some(after) = strip_mod_prefix(&lower, rest, &["alt", "opt", "option"]) {
                mods.alt = true;
                rest = after;
            } else if let Some(after) = strip_mod_prefix(&lower, rest, &["shift"]) {
                mods.shift = true;
                rest = after;
            } else {
                break;
            }
        }
        rest.to_owned()
    };

    let base_key = match base_raw.as_str() {
        " " => "space".to_owned(),
        s if s.len() == 1 && s.as_bytes()[0].is_ascii_uppercase() => {
            mods.shift = true;
            s.to_ascii_lowercase()
        }
        s if s.len() == 1 => s.to_owned(),
        s => s.to_ascii_lowercase(),
    };

    let text_char = input.text.clone().or_else(|| {
        if base_key == "space" {
            Some(" ".to_owned())
        } else if base_key.chars().count() == 1 && !mods.platform && !mods.control && !mods.alt {
            if mods.shift && base_key.as_bytes()[0].is_ascii_lowercase() {
                Some(base_key.to_ascii_uppercase())
            } else {
                Some(base_key.clone())
            }
        } else {
            None
        }
    });

    ParsedKeySpec {
        base_key,
        modifiers: mods,
        text_char,
    }
}

fn strip_mod_prefix<'a>(lower: &str, orig: &'a str, names: &[&str]) -> Option<&'a str> {
    for name in names {
        if let Some(after_name) = lower.strip_prefix(name)
            && (after_name.starts_with('-') || after_name.starts_with('+'))
            && after_name.len() > 1
        {
            return Some(&orig[name.len() + 1..]);
        }
    }
    None
}

/// Converts BGRA8 pixel bytes to RGBA8 and computes `(non_blank_ratio, non_uniform_ratio)`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn bgra_to_rgba_and_stats(bgra: &[u8]) -> (Vec<u8>, f64, f64) {
    let pixel_count = bgra.len() / 4;
    let mut rgba = Vec::with_capacity(pixel_count * 4);
    let mut non_blank = 0usize;
    let mut non_uniform = 0usize;

    let ref_px = if bgra.len() >= 4 {
        [bgra[2], bgra[1], bgra[0], bgra[3]]
    } else {
        [0, 0, 0, 0]
    };

    for px_chunk in bgra.chunks_exact(4) {
        let r = px_chunk[2];
        let g = px_chunk[1];
        let b = px_chunk[0];
        let a = px_chunk[3];
        rgba.extend_from_slice(&[r, g, b, a]);

        if a > 0 && (r > 0 || g > 0 || b > 0) {
            non_blank += 1;
        }
        let diff = r.abs_diff(ref_px[0]) as u16
            + g.abs_diff(ref_px[1]) as u16
            + b.abs_diff(ref_px[2]) as u16;
        if diff > 4 {
            non_uniform += 1;
        }
    }

    let denom = pixel_count.max(1) as f64;
    (
        rgba,
        (non_blank as f64) / denom,
        (non_uniform as f64) / denom,
    )
}

/// Composites a captured native `WKWebView` RGBA8 frame over `dst` using `SrcOver` alpha blending
/// at destination backing rect `(wv.rect.x * scale, wv.rect.y * scale, wv.rect.width * scale, wv.rect.height * scale)`,
/// clamping safely to destination bounds and recomputing `non_blank_ratio` / `non_uniform_ratio`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn composite_rgba_over(dst: &mut CapturedFrame, wv: &CapturedWebviewFrame, scale: f32) {
    if dst.width_px == 0
        || dst.height_px == 0
        || wv.width_px == 0
        || wv.height_px == 0
        || !scale.is_finite()
        || scale <= 0.0
    {
        return;
    }
    let expected_src = (wv.width_px as usize)
        .saturating_mul(wv.height_px as usize)
        .saturating_mul(4);
    let expected_dst = (dst.width_px as usize)
        .saturating_mul(dst.height_px as usize)
        .saturating_mul(4);
    if wv.rgba.len() < expected_src || dst.rgba.len() < expected_dst {
        return;
    }

    let dst_x0 = (wv.rect.x * scale).round() as i32;
    let dst_y0 = (wv.rect.y * scale).round() as i32;
    let dst_w = (wv.rect.width * scale).round().max(1.0) as i32;
    let dst_h = (wv.rect.height * scale).round().max(1.0) as i32;

    let clip_x0 = dst_x0.max(0);
    let clip_y0 = dst_y0.max(0);
    let clip_x1 = dst_x0.saturating_add(dst_w).min(dst.width_px as i32);
    let clip_y1 = dst_y0.saturating_add(dst_h).min(dst.height_px as i32);
    if clip_x0 >= clip_x1 || clip_y0 >= clip_y1 {
        return;
    }

    let src_w = wv.width_px as u64;
    let src_h = wv.height_px as u64;
    let dst_w_u64 = dst_w as u64;
    let dst_h_u64 = dst_h as u64;
    let exact_1to1 = src_w == dst_w_u64 && src_h == dst_h_u64;
    let dst_stride = dst.width_px as usize;
    let src_stride = wv.width_px as usize;

    for y in clip_y0..clip_y1 {
        let local_y = (y - dst_y0) as u64;
        let sy = if exact_1to1 {
            (local_y as usize).min(src_stride_max(wv.height_px))
        } else {
            ((local_y * src_h) / dst_h_u64).min(src_h - 1) as usize
        };
        let dst_row = (y as usize) * dst_stride;
        let src_row = sy * src_stride;
        for x in clip_x0..clip_x1 {
            let local_x = (x - dst_x0) as u64;
            let sx = if exact_1to1 {
                (local_x as usize).min(src_stride_max(wv.width_px))
            } else {
                ((local_x * src_w) / dst_w_u64).min(src_w - 1) as usize
            };
            let s_idx = (src_row + sx) * 4;
            let d_idx = (dst_row + x as usize) * 4;

            let sr = wv.rgba[s_idx] as u32;
            let sg = wv.rgba[s_idx + 1] as u32;
            let sb = wv.rgba[s_idx + 2] as u32;
            let sa = wv.rgba[s_idx + 3] as u32;

            if sa == 255 {
                dst.rgba[d_idx] = sr as u8;
                dst.rgba[d_idx + 1] = sg as u8;
                dst.rgba[d_idx + 2] = sb as u8;
                dst.rgba[d_idx + 3] = 255;
            } else if sa > 0 {
                let inv = 255 - sa;
                let dr = dst.rgba[d_idx] as u32;
                let dg = dst.rgba[d_idx + 1] as u32;
                let db = dst.rgba[d_idx + 2] as u32;
                let da = dst.rgba[d_idx + 3] as u32;

                dst.rgba[d_idx] = ((sr * sa + dr * inv + 127) / 255) as u8;
                dst.rgba[d_idx + 1] = ((sg * sa + dg * inv + 127) / 255) as u8;
                dst.rgba[d_idx + 2] = ((sb * sa + db * inv + 127) / 255) as u8;
                dst.rgba[d_idx + 3] = (sa + (da * inv + 127) / 255).min(255) as u8;
            }
        }
    }

    let (non_blank, non_uniform) = compute_rgba_stats(&dst.rgba);
    dst.non_blank_ratio = non_blank;
    dst.non_uniform_ratio = non_uniform;
}

#[inline]
fn src_stride_max(dim: u32) -> usize {
    dim.saturating_sub(1) as usize
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn compute_rgba_stats(rgba: &[u8]) -> (f64, f64) {
    let pixel_count = rgba.len() / 4;
    let ref_px = if rgba.len() >= 4 {
        [rgba[0], rgba[1], rgba[2], rgba[3]]
    } else {
        [0, 0, 0, 0]
    };
    let mut non_blank = 0usize;
    let mut non_uniform = 0usize;
    for px_chunk in rgba.chunks_exact(4) {
        let (r, g, b, a) = (px_chunk[0], px_chunk[1], px_chunk[2], px_chunk[3]);
        if a > 0 && (r > 0 || g > 0 || b > 0) {
            non_blank += 1;
        }
        let diff = r.abs_diff(ref_px[0]) as u16
            + g.abs_diff(ref_px[1]) as u16
            + b.abs_diff(ref_px[2]) as u16;
        if diff > 4 {
            non_uniform += 1;
        }
    }
    let denom = pixel_count.max(1) as f64;
    ((non_blank as f64) / denom, (non_uniform as f64) / denom)
}

/// Writes an RGBA8 buffer to a lossless PNG file and returns its lowercase hex SHA-256 digest.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn write_rgba_png(
    path: &Path,
    width: u32,
    height: u32,
    rgba: &[u8],
) -> Result<String, String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create screenshot dir {}: {e}", parent.display()))?;
    }

    let file = File::create(path)
        .map_err(|e| format!("failed to create screenshot {}: {e}", path.display()))?;
    let mut writer = BufWriter::new(file);
    let mut encoder = png::Encoder::new(&mut writer, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut png_writer = encoder
        .write_header()
        .map_err(|e| format!("failed to write PNG header: {e}"))?;
    png_writer
        .write_image_data(rgba)
        .map_err(|e| format!("failed to write PNG image data: {e}"))?;
    png_writer
        .finish()
        .map_err(|e| format!("failed to finish PNG stream: {e}"))?;
    drop(writer);

    let png_bytes =
        std::fs::read(path).map_err(|e| format!("failed to read back PNG for sha256: {e}"))?;
    let digest = Sha256::digest(&png_bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_compound_shortcuts_and_plain_keys() {
        let k1 = parse_key_spec(&UiKeyInput {
            key: "shift-cmd-p".to_owned(),
            text: None,
            modifiers: UiInputModifiers::default(),
        });
        assert_eq!(k1.base_key, "p");
        assert!(k1.modifiers.platform && k1.modifiers.shift);
        assert_eq!(k1.text_char, None);

        let k2 = parse_key_spec(&UiKeyInput {
            key: "cmd--".to_owned(),
            text: None,
            modifiers: UiInputModifiers::default(),
        });
        assert_eq!(k2.base_key, "-");
        assert!(k2.modifiers.platform);

        let k3 = parse_key_spec(&UiKeyInput {
            key: "ctrl+c".to_owned(),
            text: None,
            modifiers: UiInputModifiers::default(),
        });
        assert_eq!(k3.base_key, "c");
        assert!(k3.modifiers.control);

        let k4 = parse_key_spec(&UiKeyInput {
            key: "A".to_owned(),
            text: None,
            modifiers: UiInputModifiers::default(),
        });
        assert_eq!(k4.base_key, "a");
        assert!(k4.modifiers.shift);
        assert_eq!(k4.text_char.as_deref(), Some("A"));
    }

    #[test]
    fn converts_bgra_to_rgba_and_writes_lossless_png_with_sha256() {
        let bgra = [10u8, 20, 30, 255, 0, 0, 0, 0];
        let (rgba, non_blank, non_uniform) = bgra_to_rgba_and_stats(&bgra);
        assert_eq!(rgba, vec![30, 20, 10, 255, 0, 0, 0, 0]);
        assert!((non_blank - 0.5).abs() < 1e-6);
        assert!((non_uniform - 0.5).abs() < 1e-6);

        let tmp =
            std::env::temp_dir().join(format!("aexus_harness_test_{}.png", std::process::id()));
        let sha = write_rgba_png(&tmp, 2, 1, &rgba).expect("write PNG");
        assert_eq!(sha.len(), 64);
        assert!(tmp.exists());
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn composites_webview_rgba_over_captured_frame_with_clamping_and_alpha() {
        use aexus_webview::WebviewViewportRect;

        let mut dst = CapturedFrame {
            width_px: 4,
            height_px: 4,
            rgba: [20, 20, 20, 255].repeat(16),
            non_blank_ratio: 1.0,
            non_uniform_ratio: 0.0,
            capture_method: "test",
        };
        // 2x2 webview placed at logical (1, 1) with size (2, 2) at scale=2.0 -> dest (2..6, 2..6),
        // clipped cleanly to (2..4, 2..4) without panicking.
        let wv = CapturedWebviewFrame {
            width_px: 2,
            height_px: 2,
            rect: WebviewViewportRect::new(1.0, 1.0, 2.0, 2.0),
            rgba: vec![
                200, 100, 50, 255, // (0,0) opaque
                200, 100, 50, 128, // (1,0) ~50% alpha
                0, 0, 0, 0, // (0,1) transparent
                255, 255, 255, 255, // (1,1) opaque white
            ],
        };
        composite_rgba_over(&mut dst, &wv, 2.0);
        // Pixel (0, 0) untouched
        assert_eq!(&dst.rgba[0..4], &[20, 20, 20, 255]);
        // Pixel (2, 2) mapped from src (0, 0) opaque
        let p22 = (2 * 4 + 2) * 4;
        assert_eq!(&dst.rgba[p22..p22 + 4], &[200, 100, 50, 255]);
        // Pixel (3, 2) mapped from src (0, 0) because local_x=1 -> (1*2)/4 = 0
        let p32 = (2 * 4 + 3) * 4;
        assert_eq!(&dst.rgba[p32..p32 + 4], &[200, 100, 50, 255]);
        assert!(dst.non_uniform_ratio > 0.0);
    }

    #[test]
    fn composites_2x_retina_webview_frame_1to1_without_resampling_blur() {
        use aexus_webview::WebviewViewportRect;

        let mut dst = CapturedFrame {
            width_px: 4,
            height_px: 4,
            rgba: [31, 31, 31, 255].repeat(16),
            non_blank_ratio: 1.0,
            non_uniform_ratio: 0.0,
            capture_method: "test_2x",
        };
        let mut src_rgba = Vec::with_capacity(16 * 4);
        for i in 0..16u8 {
            src_rgba.extend_from_slice(&[i * 10, i * 5, 255 - i * 10, 255]);
        }
        let wv = CapturedWebviewFrame {
            width_px: 4,
            height_px: 4,
            rect: WebviewViewportRect::new(0.0, 0.0, 2.0, 2.0),
            rgba: src_rgba.clone(),
        };
        composite_rgba_over(&mut dst, &wv, 2.0);
        assert_eq!(dst.rgba, src_rgba, "2x Retina snapshot must map 1:1 pixel-exact");
    }
}
