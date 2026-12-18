use browser_recall_daemon::pairing::{ApprovalFuture, PairingApprover, PairingDecision};
use std::sync::Arc;
use tauri::AppHandle;
use tokio::sync::oneshot;
use tracing::warn;

#[cfg(target_os = "linux")]
#[path = "pairing_approval/linux.rs"]
mod native;
#[cfg(target_os = "macos")]
#[path = "pairing_approval/macos.rs"]
mod native;
#[cfg(target_os = "windows")]
#[path = "pairing_approval/windows.rs"]
mod native;

const TITLE: &str = "Allow browsing activity recording?";
#[cfg(not(target_os = "macos"))]
const APPROVE: &str = "Allow recording";
#[cfg(not(target_os = "macos"))]
const DENY: &str = "Deny";

pub(crate) fn pairing_approver(app: AppHandle) -> PairingApprover {
    Arc::new(move |request| -> ApprovalFuture {
        let app = app.clone();
        Box::pin(async move {
            let message = format!(
                "Allow {} (extension ID: {}) to record browsing visits in your local Browser Recall library. You can pause recording from the Browser Recall toolbar popup.",
                request.browser_name, request.extension_id
            )
            .replace('\0', "\u{fffd}");
            let (respond, response) = oneshot::channel();
            // The daemon drops this future on timeout, disconnect, or shutdown.
            let _prompt = match Prompt::show(app, request.request_id, message, respond) {
                Ok(prompt) => prompt,
                Err(error) => {
                    warn!(%error, "could not open browser pairing approval");
                    return PairingDecision::Deny;
                }
            };
            response.await.unwrap_or(PairingDecision::Deny)
        })
    })
}

#[cfg(target_os = "windows")]
use native::Prompt;

#[cfg(not(target_os = "windows"))]
struct Prompt {
    app: AppHandle,
    id: String,
    cancelled: Arc<std::sync::atomic::AtomicBool>,
}

#[cfg(not(target_os = "windows"))]
impl Prompt {
    fn show(
        app: AppHandle,
        id: String,
        message: String,
        respond: oneshot::Sender<PairingDecision>,
    ) -> Result<Self, tauri::Error> {
        use std::sync::atomic::Ordering;

        let prompt = Self {
            app,
            id,
            cancelled: Arc::default(),
        };
        let id = prompt.id.clone();
        let cancelled = prompt.cancelled.clone();
        prompt.app.run_on_main_thread(move || {
            if cancelled.load(Ordering::Acquire) {
                return;
            }
            match native::open(id.clone(), &message, respond) {
                Ok(()) => {
                    #[cfg(test)]
                    test_events::send(test_events::Event::Opened(test_events::Opened { id }));
                }
                Err(error) => warn!(%error, "could not open browser pairing approval"),
            }
        })?;
        Ok(prompt)
    }
}

#[cfg(not(target_os = "windows"))]
impl Drop for Prompt {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering;

        self.cancelled.store(true, Ordering::Release);
        let id = self.id.clone();
        if let Err(error) = self.app.run_on_main_thread(move || {
            let result = native::cancel(&id);
            #[cfg(test)]
            if let Some(result) = &result {
                test_events::send(test_events::Event::Dismissed(id, result.clone()));
            }
            if let Some(Err(error)) = result {
                warn!(%error, "could not dismiss browser pairing approval");
            }
        }) {
            warn!(%error, "could not schedule dismissal of browser pairing approval");
        }
    }
}

#[cfg(test)]
pub(crate) mod test_events {
    use std::sync::OnceLock;
    use tokio::sync::mpsc;

    #[derive(Debug, PartialEq, Eq)]
    #[allow(dead_code)]
    pub(crate) enum Event {
        Opened(Opened),
        Dismissed(String, Result<(), String>),
    }

    #[derive(Debug, PartialEq, Eq)]
    pub(crate) struct Opened {
        pub id: String,
        #[cfg(target_os = "windows")]
        pub window: isize,
    }

    static EVENTS: OnceLock<mpsc::UnboundedSender<Event>> = OnceLock::new();

    #[allow(dead_code)]
    pub(crate) fn subscribe() -> mpsc::UnboundedReceiver<Event> {
        let (sender, receiver) = mpsc::unbounded_channel();
        EVENTS.set(sender).expect("install native dialog observer");
        receiver
    }

    pub(super) fn send(event: Event) {
        if let Some(sender) = EVENTS.get() {
            let _ = sender.send(event);
        }
    }

    #[cfg(target_os = "macos")]
    #[allow(dead_code)]
    pub(crate) async fn post_macos_key(
        app: &tauri::AppHandle,
        id: String,
        character: char,
        key_code: u16,
    ) -> Result<(), String> {
        let (sent, result) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = sent.send(super::native::post_test_key(&id, character, key_code));
        })
        .map_err(|error| error.to_string())?;
        result.await.map_err(|error| error.to_string())?
    }
}
