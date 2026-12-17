#[path = "../src/pairing_approval.rs"]
mod pairing_approval;

use browser_recall_daemon::pairing::{
    with_timeout, PairingDecision, PairingRequest, PairingTimeout,
};
use std::error::Error;
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow};
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};

type TestResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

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
    loaded: &mut mpsc::UnboundedReceiver<String>,
    label: &str,
) -> TestResult<WebviewWindow> {
    let window = timeout(Duration::from_secs(3), async {
        while let Some(current) = loaded.recv().await {
            if current == label {
                return app.get_webview_window(label);
            }
        }
        None
    })
    .await?
    .ok_or("pairing window did not load")?;
    timeout(Duration::from_secs(2), async {
        while !window.is_visible()? {
            sleep(Duration::from_millis(20)).await;
        }
        Ok::<_, tauri::Error>(())
    })
    .await??;
    Ok(window)
}

async fn wait_for_dismissal(app: &AppHandle, label: &str) -> TestResult<()> {
    timeout(Duration::from_secs(2), async {
        while app.get_webview_window(label).is_some() {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    Ok(())
}

async fn check_pairing_windows(
    app: &AppHandle,
    mut loaded: mpsc::UnboundedReceiver<String>,
) -> TestResult<()> {
    let approver =
        pairing_approval::pairing_approver(app.clone(), || async { Ok(Some("de".into())) });
    let expired = tauri::async_runtime::spawn({
        let approver = approver.clone();
        async move { with_timeout(&approver, request("expired"), Duration::from_secs(4)).await }
    });
    wait_for_prompt(app, &mut loaded, "pairing-expired").await?;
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
    let window = wait_for_prompt(app, &mut loaded, "pairing-retry").await?;
    window.eval(
        "function approveWhenPromptFits() {
             const message = document.getElementById('pairing-message').textContent;
             const contentHeight = document.querySelector('main').getBoundingClientRect().height;
             const approve = document.querySelector('button[value=approve]');
             if (document.documentElement.lang === 'de' &&
                 message.includes('Firefox') && message.includes('test-extension') &&
                 !approve.disabled && Math.abs(innerHeight - contentHeight) <= 2) {
                 approve.click();
                 return;
             }
             requestAnimationFrame(approveWhenPromptFits);
         }
         approveWhenPromptFits();",
    )?;
    if retry.await? != Ok(PairingDecision::Approve) {
        return Err("the retry prompt did not fit its contents and approve pairing".into());
    }
    wait_for_dismissal(app, "pairing-retry").await?;

    let closed = tauri::async_runtime::spawn(approver(request("closed")));
    let window = wait_for_prompt(app, &mut loaded, "pairing-closed").await?;
    window.close()?;
    if timeout(Duration::from_secs(2), closed).await?? != PairingDecision::Deny {
        return Err("closing the pairing window did not deny the request".into());
    }
    wait_for_dismissal(app, "pairing-closed").await
}

fn main() {
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let (page_loaded, loaded) = mpsc::unbounded_channel();
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            pairing_approval::fit_pairing_window
        ])
        .on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = page_loaded.send(webview.label().to_string());
            }
        })
        .build(context)
        .expect("build native pairing test application");
    let control = app.handle().clone();
    let (report_result, test_result) = std::sync::mpsc::sync_channel(1);
    tauri::async_runtime::spawn(async move {
        let code = match timeout(
            Duration::from_secs(25),
            check_pairing_windows(&control, loaded),
        )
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
