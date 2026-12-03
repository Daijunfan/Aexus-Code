//! Read-only preview of local and SSH raster images in the regular editor tab.

use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{DocumentId, ResourceId};
use aexus_doc::RasterImageFormat;
use gpui::prelude::*;
use gpui::{AnyElement, Context, Image, ImageFormat, MouseButton, ObjectFit, RenderImage, Task, Window, div, img, px};

use super::EditorView;
use crate::state::FocusTarget;
use crate::theme::{ThemePalette, rgba_color, sp, ui_font};

const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;

pub(super) struct ImagePreview {
    doc_id: DocumentId,
    image: Option<Result<Arc<RenderImage>, String>>,
    actual_size: bool,
    _load: Task<()>,
}

impl EditorView {
    pub(super) fn active_image_document(&self) -> Option<(DocumentId, ResourceId, RasterImageFormat)> {
        let doc_id = self.active_doc_id()?;
        let document = self.ctx.doc_store.get(&doc_id)?;
        let document = document.read().ok()?;
        Some((doc_id, document.resource().clone(), document.image_format()?))
    }

    pub(super) fn render_image_preview(
        &mut self,
        doc_id: DocumentId,
        resource: ResourceId,
        format: RasterImageFormat,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.stop_blink_timer();
        self.last_observed_focused = false;
        self.ctx.bounds_registry.remove_bounds("editor-canvas");
        self.ctx.bounds_registry.remove_bounds("editor-breadcrumbs");
        self.ctx.bounds_registry.remove_bounds("editor-find-overlay");
        let focus_seq = self.ctx.focus_editor_seq();
        if focus_seq != self.last_focus_seq {
            self.last_focus_seq = focus_seq;
            if self.is_editor_center_active() && !self.is_overlay_input_focused(window, cx) {
                window.focus(&self.focus_handle);
            }
        }

        if self.image_preview.as_ref().is_none_or(|preview| preview.doc_id != doc_id) {
            let preview_id = doc_id.clone();
            let runtime = self.ctx.tokio_rt.clone();
            let remote = Arc::clone(&self.ctx.remote_service);
            let renderer = cx.svg_renderer();
            let load = cx.spawn(async move |view, cx| {
                let result = runtime.spawn(async move {
                    let bytes = if resource.is_local() {
                        if tokio::fs::metadata(&resource.path).await.map_err(|err| err.to_string())?.len()
                            > MAX_IMAGE_BYTES as u64
                        {
                            return Err("This image is larger than 64 MB.".to_owned());
                        }
                        tokio::fs::read(&resource.path).await.map_err(|err| err.to_string())?
                    } else {
                        tokio::time::timeout(Duration::from_secs(20), remote.read_bytes(&resource))
                            .await.map_err(|_| "The remote image did not load in time.".to_owned())?
                            .map_err(|err| err.to_string())?
                    };
                    if bytes.len() > MAX_IMAGE_BYTES {
                        return Err("This image is larger than 64 MB.".to_owned());
                    }
                    let format = match format {
                        RasterImageFormat::Png => ImageFormat::Png,
                        RasterImageFormat::Jpeg => ImageFormat::Jpeg,
                        RasterImageFormat::Webp => ImageFormat::Webp,
                        RasterImageFormat::Gif => ImageFormat::Gif,
                        RasterImageFormat::Bmp => ImageFormat::Bmp,
                        RasterImageFormat::Tiff => ImageFormat::Tiff,
                    };
                    tokio::task::spawn_blocking(move || {
                        Image::from_bytes(format, bytes).to_image_data(renderer).map_err(|err| err.to_string())
                    }).await.map_err(|err| err.to_string())?
                }).await.map_err(|err| err.to_string()).and_then(|result| result);
                let _ = view.update(cx, |view, cx| {
                    if let Some(preview) = view.image_preview.as_mut().filter(|p| p.doc_id == preview_id) {
                        preview.image = Some(result);
                        cx.notify();
                    }
                });
            });
            self.image_preview = Some(ImagePreview {
                doc_id,
                image: None,
                actual_size: false,
                _load: load,
            });
        }

        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let root = div()
            .id("image-preview")
            .track_focus(&self.focus_handle)
            .size_full().min_h_0().min_w_0().flex().flex_col().overflow_hidden()
            .bg(palette.editor_bg()).font(ui_font()).text_size(sp(12.0))
            .on_mouse_down(MouseButton::Left, cx.listener(|view, _, window, _| {
                window.focus(&view.focus_handle);
                view.ctx.set_focused_target(FocusTarget::Editor);
            }))
            .child(crate::chrome::bounds_probe("image-preview", &self.ctx.bounds_registry));
        let preview = self.image_preview.as_ref().expect("preview is active");
        let image = match &preview.image {
            Some(Ok(image)) => image,
            result => {
                let message = match result {
                    Some(Err(err)) => format!("Unable to preview image. {err}"),
                    _ => "Loading image…".to_owned(),
                };
                return root.child(div().size_full().flex().items_center().justify_center()
                    .px(sp(16.0)).text_color(palette.text_muted()).child(message)).into_any_element();
            }
        };
        let dimensions = image.size(0);
        let (width, height) = (i32::from(dimensions.width), i32::from(dimensions.height));
        let hover = rgba_color(palette.tokens.toolbar_hover_bg);
        let toolbar = div().h(sp(30.0)).px(sp(12.0)).flex_shrink_0()
            .flex().items_center().justify_between().border_b_1().border_color(palette.border_subtle())
            .text_color(palette.text_muted()).child(format!("{width} × {height}"))
            .child(div().id("image-preview-scale").px(sp(7.0)).py(sp(3.0)).rounded(px(3.0))
                .cursor_pointer().hover(move |style| style.bg(hover))
                .child(if preview.actual_size { "Fit" } else { "Actual Size" })
                .on_click(cx.listener(|view, _, _, cx| {
                    if let Some(preview) = view.image_preview.as_mut() {
                        preview.actual_size = !preview.actual_size;
                        cx.notify();
                    }
                })));
        let image = img(Arc::clone(image)).object_fit(ObjectFit::Contain).flex_shrink_0();
        let body = div().id("image-preview-canvas").flex_1().min_h_0().min_w_0().p(sp(12.0));
        let body = if preview.actual_size {
            body.overflow_scroll().child(image.w(px(width as f32)).h(px(height as f32)))
        } else {
            body.flex().items_center().justify_center()
                .child(image.size_full().max_w(px(width as f32)).max_h(px(height as f32)))
        };
        root.child(toolbar).child(body).into_any_element()
    }
}
