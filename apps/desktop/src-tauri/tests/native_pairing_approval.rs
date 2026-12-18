#[path = "../src/pairing_approval.rs"]
mod pairing_approval;

use browser_recall_daemon::pairing::{with_timeout, PairingRequest, PairingTimeout};
use pairing_approval::test_events::{self, Event, Opened};
use std::error::Error;
use std::time::Duration;
use tauri::{AppHandle, RunEvent};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::timeout;

type TestResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

fn request(id: &str) -> PairingRequest {
    PairingRequest {
        request_id: id.into(),
        browser_id: "test-browser".into(),
        browser_name: "Firefox (test dialog, no action needed)".into(),
        extension_id: format!("browser-recall-test-{id}"),
        browser_profile: None,
        origin: None,
    }
}

async fn next_event(events: &mut mpsc::UnboundedReceiver<Event>, id: &str) -> TestResult<Event> {
    Ok(timeout(Duration::from_secs(3), events.recv())
        .await
        .map_err(|_| format!("{id}: timed out waiting for the native dialog"))?
        .ok_or("native dialog event channel closed")?)
}

async fn wait_for_open(
    events: &mut mpsc::UnboundedReceiver<Event>,
    id: &str,
) -> TestResult<Opened> {
    match next_event(events, id).await? {
        Event::Opened(dialog) if dialog.id == id => Ok(dialog),
        event => Err(format!("{id}: expected the dialog to open, received {event:?}").into()),
    }
}

async fn wait_for_dismissal(
    events: &mut mpsc::UnboundedReceiver<Event>,
    id: &str,
) -> TestResult<()> {
    match next_event(events, id).await? {
        Event::Dismissed(dialog, result) if dialog == id => {
            result.map_err(|error| format!("{id}: {error}").into())
        }
        event => Err(format!("{id}: expected the dialog to close, received {event:?}").into()),
    }
}

async fn check_pairing_dialogs(
    app: &AppHandle,
    mut events: mpsc::UnboundedReceiver<Event>,
) -> TestResult<()> {
    let approver = pairing_approval::pairing_approver(app.clone());
    let mut requests = JoinSet::new();
    requests.spawn({
        let approver = approver.clone();
        async move { with_timeout(&approver, request("expired"), Duration::from_secs(4)).await }
    });
    wait_for_open(&mut events, "expired").await?;
    let outcome = requests
        .join_next()
        .await
        .ok_or("expiry request missing")??;
    if outcome != Err(PairingTimeout) {
        return Err(format!("pairing returned {outcome:?} before timeout").into());
    }
    wait_for_dismissal(&mut events, "expired").await?;

    let pending = approver(request("disconnected"));
    let disconnected = requests.spawn(async move { Ok(pending.await) });
    wait_for_open(&mut events, "disconnected").await?;
    let pending = approver(request("retry"));
    let retry = requests.spawn(async move { Ok(pending.await) });
    let _retry_dialog = wait_for_open(&mut events, "retry").await?;

    disconnected.abort();
    if !matches!(requests.join_next().await, Some(Err(error)) if error.is_cancelled()) {
        return Err("the disconnected browser's request unexpectedly completed".into());
    }
    wait_for_dismissal(&mut events, "disconnected").await?;
    if retry.is_finished() {
        return Err("cancelling a request completed another browser's request".into());
    }

    #[cfg(target_os = "windows")]
    {
        use browser_recall_daemon::pairing::PairingDecision;
        use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
        use windows::Win32::UI::Controls::TDM_CLICK_BUTTON;
        use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, IDOK};

        // Send the native Allow recording button action to this test's own dialog.
        unsafe {
            PostMessageW(
                Some(HWND(_retry_dialog.window as *mut _)),
                TDM_CLICK_BUTTON.0 as u32,
                WPARAM(IDOK.0 as usize),
                LPARAM(0),
            )?;
        }
        let decision = timeout(Duration::from_secs(3), requests.join_next())
            .await?
            .ok_or("retry request missing")??;
        if decision != Ok(PairingDecision::Approve) {
            return Err("Allow recording did not approve pairing".into());
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        retry.abort();
        if !matches!(requests.join_next().await, Some(Err(error)) if error.is_cancelled()) {
            return Err("the final pairing request unexpectedly completed".into());
        }
    }
    wait_for_dismissal(&mut events, "retry").await?;

    Ok(())
}

#[cfg(target_os = "macos")]
async fn request_native_input(
    input: &mut tokio::io::BufReader<tokio::io::Stdin>,
    extension_id: &str,
    action: &str,
) -> TestResult<()> {
    use tokio::io::AsyncBufReadExt;

    println!(
        "PAIRING_INPUT {}",
        serde_json::json!({ "extensionId": extension_id, "action": action })
    );
    let mut reply = String::new();
    input.read_line(&mut reply).await?;
    if reply.trim() != "ok" {
        return Err(format!("Native input driver failed to deliver {action}: {reply:?}").into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
async fn post_focused_macos_key(
    app: &AppHandle,
    id: &str,
    character: char,
    key_code: u16,
) -> TestResult<()> {
    timeout(Duration::from_secs(3), async {
        loop {
            match test_events::post_macos_key(app, id.to_owned(), character, key_code).await {
                // Accessibility focus can precede AppKit's key-window transition.
                Err(error) if error == "Pairing test alert is not the key window" => {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                result => return result.map_err(Into::into),
            }
        }
    })
    .await
    .map_err(|_| "Pairing test alert did not receive keyboard focus")?
}

#[cfg(target_os = "macos")]
async fn check_macos_pairing_permissions(
    app: &AppHandle,
    events: &mut mpsc::UnboundedReceiver<Event>,
) -> TestResult<()> {
    use browser_recall_daemon::protocol::{
        ConnectorMessage, DaemonMessage, CONNECTOR_PROTOCOL_VERSION,
    };
    use browser_recall_daemon::ws_server::{start_server, ServerStartOptions};
    use browser_recall_daemon::ConfigStore;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

    let temp = objc2_foundation::NSTemporaryDirectory().to_string();
    let directory = tempfile::tempdir_in(temp)?;
    let store = ConfigStore::new(directory.path());
    let mut config = store.load_or_create()?;
    config.select_data_directory(directory.path().join("library"))?;
    config.complete_setup()?;
    store.save(&config)?;
    let mut options = ServerStartOptions::phase1_defaults(
        store.clone(),
        pairing_approval::pairing_approver(app.clone()),
    );
    options.port_candidates = vec![0];
    let server = start_server(options).await?;
    let mut input = tokio::io::BufReader::new(tokio::io::stdin());
    let result = timeout(Duration::from_secs(15), async {
        for (browser_id, action) in [
            ("cancel-button", "cancel"),
            ("return-key", "escape"),
            ("allow-button", "allow"),
        ] {
            let extension_id = format!(
                "browser-recall-pairing-test-{}-{browser_id}",
                std::process::id()
            );
            let mut socket_request =
                format!("ws://127.0.0.1:{}/", server.port()).into_client_request()?;
            socket_request
                .headers_mut()
                .insert("Origin", "chrome-extension://abcdefghijklmnop".parse()?);
            let (mut socket, _) = tokio_tungstenite::connect_async(socket_request).await?;
            socket
                .send(Message::Text(serde_json::to_string(
                    &ConnectorMessage::PairRequest {
                        protocol_version: Some(CONNECTOR_PROTOCOL_VERSION),
                        browser_id: browser_id.into(),
                        browser_name: "Chrome".into(),
                        extension_id: extension_id.clone(),
                        browser_profile: None,
                    },
                )?))
                .await?;

            let pending = socket
                .next()
                .await
                .ok_or("pairing socket closed before pending")??;
            if !matches!(
                serde_json::from_str(pending.to_text()?)?,
                DaemonMessage::PairPending
            ) {
                return Err::<(), Box<dyn Error + Send + Sync>>(
                    "daemon did not request approval".into(),
                );
            }
            let Event::Opened(dialog) = next_event(events, browser_id).await? else {
                return Err("the daemon's native pairing dialog did not open".into());
            };
            if browser_id == "return-key" {
                request_native_input(&mut input, &extension_id, "focus").await?;
                // Exercise the AppKit event queue in the test process. The
                // Accessibility driver outside App Sandbox presses the actual buttons.
                post_focused_macos_key(app, &dialog.id, '\r', 36).await?;
                if timeout(Duration::from_millis(350), socket.next())
                    .await
                    .is_ok()
                {
                    return Err("Return closed the native pairing dialog".into());
                }
                request_native_input(&mut input, &extension_id, "focus").await?;
                post_focused_macos_key(app, &dialog.id, '\u{1b}', 53).await?;
            } else {
                request_native_input(&mut input, &extension_id, action).await?;
            }
            let message = timeout(Duration::from_secs(3), socket.next())
                .await
                .map_err(|_| format!("No pairing decision after native {action} input"))?
                .ok_or("pairing socket closed before decision")??;
            let result: DaemonMessage = serde_json::from_str(message.to_text()?)?;
            let config = store.load_or_create()?;
            match result {
                DaemonMessage::PairApproved { token, .. }
                    if action == "allow"
                        && config.connectors.len() == 1
                        && config.connectors[0].browser_id == browser_id
                        && !token.is_empty() => {}
                DaemonMessage::PairDenied if action != "allow" && config.connectors.is_empty() => {}
                response => {
                    return Err(format!(
                        "{browser_id}: unexpected pairing result {response:?} or saved credentials"
                    )
                    .into());
                }
            }
        }
        Ok(())
    })
    .await;
    let shutdown = server.shutdown().await;
    result??;
    shutdown?;
    Ok(())
}

fn main() {
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let prompt_events = test_events::subscribe();
    #[cfg(target_os = "macos")]
    let permissions_only = std::env::args().nth(1).as_deref() == Some("--permissions-only");
    let (report_result, test_result) = std::sync::mpsc::sync_channel(1);
    let app = tauri::Builder::default()
        .setup(move |app| {
            let control = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let result = timeout(Duration::from_secs(20), async {
                    #[cfg(target_os = "macos")]
                    if permissions_only {
                        let mut events = prompt_events;
                        check_macos_pairing_permissions(&control, &mut events).await?;
                        return Ok(
                            "Native pairing permission responses and saved credentials verified",
                        );
                    }
                    check_pairing_dialogs(&control, prompt_events).await?;
                    Ok::<_, Box<dyn Error + Send + Sync>>(
                        "Native pairing approval passed expiry, cancellation, and response checks",
                    )
                })
                .await;
                let code = match result {
                    Ok(Ok(message)) => {
                        println!("{message}");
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
            Ok(())
        })
        .build(context)
        .expect("build native pairing test application");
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
