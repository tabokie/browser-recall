#[path = "../src/pairing_approval.rs"]
mod pairing_approval;

use browser_recall_daemon::pairing::{
    with_timeout, PairingDecision, PairingRequest, PairingTimeout,
};
use std::error::Error;
use std::time::Duration;
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep, timeout};

type TestResult<T> = Result<T, Box<dyn Error + Send + Sync>>;
enum PromptEvent {
    Navigating(String),
    Fitted(String, Result<(), String>),
}

mod prompt_sizing {
    use super::{mpsc, pairing_approval, PromptEvent};
    use tauri::{ipc::Invoke, State, WebviewWindow, Wry};

    #[tauri::command]
    fn fit_pairing_window(
        window: WebviewWindow,
        content_height: u32,
        viewport_height: u32,
        prompt_events: State<'_, mpsc::UnboundedSender<PromptEvent>>,
    ) -> Result<(), String> {
        let label = window.label().to_owned();
        let result = pairing_approval::fit_pairing_window(window, content_height, viewport_height);
        let _ = prompt_events.send(PromptEvent::Fitted(label, result.clone()));
        result
    }

    pub(super) fn handler() -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
        tauri::generate_handler![self::fit_pairing_window]
    }
}

fn request(id: &str) -> PairingRequest {
    PairingRequest {
        request_id: id.into(),
        browser_id: "test-browser".into(),
        browser_name: "Firefox".into(),
        extension_id: "test-extension".into(),
        browser_profile: None,
        origin: None,
    }
}

async fn wait_for_prompt(
    app: &AppHandle,
    events: &mut mpsc::UnboundedReceiver<PromptEvent>,
    label: &str,
) -> TestResult<WebviewWindow> {
    timeout(Duration::from_secs(3), async {
        let mut navigated = false;
        while let Some(event) = events.recv().await {
            match event {
                PromptEvent::Navigating(current) if current == label => navigated = true,
                PromptEvent::Fitted(current, result) if current == label => {
                    if !navigated {
                        return Err(format!("{label}: the approval page began loading before the webview was registered"));
                    }
                    return result.map_err(|error| format!("{label}: {error}"));
                }
                _ => {}
            }
        }
        Err(format!("{label}: the approval page sizing channel closed"))
    })
    .await
    .map_err(|_| format!("{label}: timed out waiting for the approval page's sizing request"))??;
    let window = app
        .get_webview_window(label)
        .ok_or_else(|| format!("{label}: the approval window was unavailable after sizing"))?;
    timeout(Duration::from_secs(2), async {
        while !window.is_visible()? {
            sleep(Duration::from_millis(20)).await;
        }
        Ok::<_, tauri::Error>(())
    })
    .await
    .map_err(|_| format!("{label}: timed out waiting for the approval window to show"))??;
    Ok(window)
}

async fn wait_for_dismissal(app: &AppHandle, label: &str) -> TestResult<()> {
    timeout(Duration::from_secs(2), async {
        while app.get_webview_window(label).is_some() {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .map_err(|_| format!("{label}: timed out waiting for the approval window to disappear"))?;
    Ok(())
}

async fn check_pairing_windows(
    app: &AppHandle,
    mut events: mpsc::UnboundedReceiver<PromptEvent>,
) -> TestResult<()> {
    let approver =
        pairing_approval::pairing_approver(app.clone(), || async { Ok(Some("de".into())) });
    let expired = tauri::async_runtime::spawn({
        let approver = approver.clone();
        async move { with_timeout(&approver, request("expired"), Duration::from_secs(4)).await }
    });
    wait_for_prompt(app, &mut events, "pairing-expired").await?;
    if expired.await? != Err(PairingTimeout) {
        return Err("pairing unexpectedly finished before timeout".into());
    }
    wait_for_dismissal(app, "pairing-expired").await?;

    let retry = tauri::async_runtime::spawn({
        let approver = approver.clone();
        let mut retry_request = request("retry");
        retry_request
            .extension_id
            .push_str(&"0123456789".repeat(15));
        async move { with_timeout(&approver, retry_request, Duration::from_secs(8)).await }
    });
    let window = wait_for_prompt(app, &mut events, "pairing-retry").await?;
    window.eval(
        "function approveWhenPromptFits() {
             const message = document.getElementById('pairing-message').textContent;
             const contentHeight = document.querySelector('main').getBoundingClientRect().height;
             const approve = document.querySelector('button[value=approve]');
             if (document.documentElement.lang === 'de' &&
                 message.includes('Firefox') && message.includes('test-extension') &&
                 !approve.disabled && Math.abs(innerHeight - contentHeight) <= 2) {
                 approve.click();
                 window.removeEventListener('resize', approveWhenPromptFits);
             }
         }
         window.addEventListener('resize', approveWhenPromptFits);
         approveWhenPromptFits();",
    )?;
    if retry.await? != Ok(PairingDecision::Approve) {
        return Err("the retry prompt did not fit its contents and approve pairing".into());
    }
    wait_for_dismissal(app, "pairing-retry").await?;

    let closed = tauri::async_runtime::spawn(approver(request("closed")));
    let window = wait_for_prompt(app, &mut events, "pairing-closed").await?;
    window.close()?;
    if timeout(Duration::from_secs(2), closed)
        .await
        .map_err(|_| "pairing-closed: timed out waiting for the close decision")??
        != PairingDecision::Deny
    {
        return Err("closing the pairing window did not deny the request".into());
    }
    wait_for_dismissal(app, "pairing-closed").await
}

fn main() {
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let (report_event, prompt_events) = mpsc::unbounded_channel::<PromptEvent>();
    let navigation_report = report_event.clone();
    let (ready, started) = oneshot::channel();
    let app = tauri::Builder::default()
        .manage(report_event)
        .invoke_handler(prompt_sizing::handler())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("pairing-test-navigation")
                .on_navigation(move |webview, url| {
                    // Tauri calls plugin navigation hooks only for registered webviews.
                    if url.path() == "/pairing-approval.html" && url.query().is_none() {
                        let _ = navigation_report
                            .send(PromptEvent::Navigating(webview.label().to_owned()));
                    }
                    true
                })
                .build(),
        )
        .setup(move |_| {
            let _ = ready.send(());
            Ok(())
        })
        .build(context)
        .expect("build native pairing test application");
    let control = app.handle().clone();
    let (report_result, test_result) = std::sync::mpsc::sync_channel(1);
    tauri::async_runtime::spawn(async move {
        let code = match timeout(Duration::from_secs(25), async {
            started
                .await
                .map_err(|_| "the native application did not start")?;
            check_pairing_windows(&control, prompt_events).await
        })
        .await
        {
            Ok(Ok(())) => {
                println!("Native pairing approval passed timeout, content sizing, retry, and window close");
                0
            }
            Ok(Err(error)) => {
                eprintln!("Native pairing approval test failed: {error}");
                1
            }
            Err(error) => {
                eprintln!("Native pairing approval test timed out: {error}");
                1
            }
        };
        let _ = report_result.send(code);
        control.exit(code);
    });
    app.run_return(|_, event| {
        if let RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
        }
    });
    std::process::exit(test_result.try_recv().unwrap_or(1));
}
