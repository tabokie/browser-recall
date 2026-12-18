use browser_recall_daemon::pairing::{
    ApprovalFuture, PairingApprover, PairingDecision, PairingRequest,
};
use std::future::Future;
use std::sync::Arc;
#[cfg(not(target_os = "macos"))]
use tauri::LogicalSize;
use tauri::{AppHandle, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tokio::sync::mpsc;
use tracing::warn;

const APPROVAL_PAGE: &str = "pairing-approval.html";
const BLANK_PAGE: &str = "about:blank";
const APP_ORIGIN: &str = if cfg!(windows) {
    "http://tauri.localhost/"
} else {
    "tauri://localhost/"
};
const MIN_PROMPT_HEIGHT: u32 = 200;

#[tauri::command]
pub(crate) fn fit_pairing_window(
    window: WebviewWindow,
    content_height: u32,
    viewport_height: u32,
) -> Result<(), String> {
    if !window.label().starts_with("pairing-") {
        return Err("Only a pairing approval window can resize to fit this prompt".into());
    }
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    let viewport_height = f64::from(viewport_height);
    let mut height = f64::from(content_height.max(MIN_PROMPT_HEIGHT));
    if let Some(monitor) = window
        .current_monitor()
        .map_err(|error| error.to_string())?
    {
        let outer = window.outer_size().map_err(|error| error.to_string())?;
        let insets = (f64::from(outer.height) / scale - viewport_height).max(0.0);
        let available = f64::from(monitor.work_area().size.height) / scale - insets;
        height = height.min(available.max(f64::from(MIN_PROMPT_HEIGHT)));
    }
    let height_change = height - viewport_height;

    #[cfg(not(target_os = "macos"))]
    let result = {
        let size = window.inner_size().map_err(|error| error.to_string())?;
        let size = size.to_logical::<f64>(scale);
        window.set_size(LogicalSize::new(size.width, size.height + height_change))
    };
    #[cfg(target_os = "macos")]
    let result = {
        let prompt = window.clone();
        // The native window and the web viewport can have different heights.
        // Change the outer frame by the viewport delta to retain the inset.
        window.run_on_main_thread(move || match prompt.ns_window() {
            Ok(native) => {
                // The retained prompt owns the NSWindow on this main thread.
                let native = unsafe { native.cast::<objc2_app_kit::NSWindow>().as_ref() };
                if let Some(native) = native {
                    let mut frame = native.frame();
                    frame.size.height += height_change;
                    frame.origin.y -= height_change / 2.0;
                    native.setFrame_display(frame, true);
                }
            }
            Err(error) => warn!(%error, "could not resize the native pairing window"),
        })
    };
    result.map_err(|error| error.to_string())
}

pub(crate) fn pairing_approver<Locale>(
    app: AppHandle,
    load_locale_override: impl Fn() -> Locale + Send + Sync + 'static,
) -> PairingApprover
where
    Locale: Future<Output = Result<Option<String>, String>> + Send + 'static,
{
    Arc::new(move |request| -> ApprovalFuture {
        let app = app.clone();
        let locale_override = load_locale_override();
        Box::pin(async move {
            let locale_override = match locale_override.await {
                Ok(locale) => locale,
                Err(error) => {
                    warn!(%error, "could not read the desktop language for pairing");
                    None
                }
            };
            let (decide, mut decision) = mpsc::unbounded_channel();
            // Window creation must run outside a Windows WebView event handler.
            let prompt = tauri::async_runtime::spawn_blocking(move || {
                if decide.is_closed() {
                    return Ok(None);
                }
                open_prompt(&app, request, locale_override, decide).map(Some)
            })
            .await;
            match prompt {
                Ok(Ok(Some(_prompt))) => decision.recv().await.unwrap_or(PairingDecision::Deny),
                Ok(Ok(None)) => PairingDecision::Deny,
                Ok(Err(error)) | Err(error) => {
                    warn!(%error, "could not open browser pairing approval");
                    PairingDecision::Deny
                }
            }
        })
    })
}

fn open_prompt(
    app: &AppHandle,
    request: PairingRequest,
    locale_override: Option<String>,
    decide: mpsc::UnboundedSender<PairingDecision>,
) -> tauri::Result<PairingPrompt> {
    let blank = Url::parse(BLANK_PAGE).map_err(tauri::Error::InvalidUrl)?;
    let approval = Url::parse(APP_ORIGIN)
        .and_then(|url| url.join(APPROVAL_PAGE))
        .map_err(tauri::Error::InvalidUrl)?;
    let browser = serde_json::json!([request.browser_name, request.extension_id]);
    let locale =
        serde_json::json!({ "selected": locale_override, "system": sys_locale::get_locale() });
    let submit = decide.clone();
    let window = WebviewWindowBuilder::new(
        app,
        format!("pairing-{}", request.request_id),
        WebviewUrl::External(blank),
    )
    .title("Browser Recall")
    .inner_size(460.0, 260.0)
    .min_inner_size(460.0, f64::from(MIN_PROMPT_HEIGHT))
    .maximizable(false)
    .minimizable(false)
    .center()
    .visible(false)
    .initialization_script(format!("window.browserRecallPairingBrowser = {browser};\nwindow.browserRecallPairingLocale = {locale};"))
    .on_navigation(move |url| {
        if url.as_str() == BLANK_PAGE {
            return true;
        }
        // The local form posts no data outside this window and needs no IPC permissions.
        if !matches!(url.host_str(), Some("localhost" | "tauri.localhost"))
            || url.path().strip_prefix('/') != Some(APPROVAL_PAGE)
        {
            return false;
        }
        match url.query() {
            None => return true,
            Some("decision=approve") => {
                let _ = submit.send(PairingDecision::Approve);
            }
            Some("decision=deny") => {
                let _ = submit.send(PairingDecision::Deny);
            }
            _ => {}
        }
        false
    })
    .build()?;
    let prompt = PairingPrompt(window);
    let close = decide.clone();
    prompt.0.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = close.send(PairingDecision::Deny);
        }
    });
    if !decide.is_closed() {
        // Once build() returns, Tauri can dispatch the page's sizing command.
        prompt.0.navigate(approval)?;
        prompt.0.show()?;
        if let Err(error) = prompt.0.set_focus() {
            warn!(%error, "could not focus browser pairing approval");
        }
    }
    Ok(prompt)
}

// The daemon drops the approval future on timeout, disconnect, or shutdown.
// Destroy the request's own window even if cancellation races window creation.
struct PairingPrompt(WebviewWindow);

impl Drop for PairingPrompt {
    fn drop(&mut self) {
        if let Err(error) = self.0.destroy() {
            warn!(%error, "could not dismiss browser pairing approval");
        }
    }
}
