use super::{PairingDecision, APPROVE, DENY, TITLE};
use parking_lot::Mutex;
use std::sync::Arc;
use tauri::AppHandle;
use tokio::sync::oneshot;
use tracing::warn;
use windows::core::{HRESULT, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, S_OK, WPARAM};
use windows::Win32::UI::Controls::{
    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
    TASKDIALOG_NOTIFICATIONS, TDF_ALLOW_DIALOG_CANCELLATION, TDM_CLICK_BUTTON, TDN_CREATED,
    TDN_DESTROYED, TD_INFORMATION_ICON,
};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, IDCANCEL, IDOK};

#[derive(Default)]
struct State {
    // The handle is used only while the native dialog is registered by its callback.
    window: Option<isize>,
    cancelled: bool,
}

struct Dialog {
    state: Mutex<State>,
    #[cfg(test)]
    id: String,
}

pub(super) struct Prompt(Arc<Dialog>);

impl Prompt {
    pub(super) fn show(
        _app: AppHandle,
        id: String,
        message: String,
        respond: oneshot::Sender<PairingDecision>,
    ) -> std::io::Result<Self> {
        let dialog = Arc::new(Dialog {
            state: Mutex::default(),
            #[cfg(test)]
            id: id.clone(),
        });
        let running = dialog.clone();
        std::thread::Builder::new()
            .name(format!("pairing-{id}"))
            .spawn(move || {
                if running.state.lock().cancelled {
                    return;
                }
                let decision = match show_dialog(&running, &message) {
                    Ok(decision) => decision,
                    Err(error) => {
                        warn!(%error, "could not open browser pairing approval");
                        PairingDecision::Deny
                    }
                };
                let _ = respond.send(decision);
            })?;
        Ok(Self(dialog))
    }
}

impl Drop for Prompt {
    fn drop(&mut self) {
        let mut state = self.0.state.lock();
        state.cancelled = true;
        if let Some(window) = state.window {
            dismiss(HWND(window as *mut _));
        }
    }
}

fn dismiss(window: HWND) {
    // The owner thread handles the cancellation through the normal Deny button path.
    if let Err(error) = unsafe {
        PostMessageW(
            Some(window),
            TDM_CLICK_BUTTON.0 as u32,
            WPARAM(IDCANCEL.0 as usize),
            LPARAM(0),
        )
    } {
        warn!(%error, "could not dismiss browser pairing approval");
    }
}

unsafe extern "system" fn dialog_event(
    hwnd: HWND,
    event: TASKDIALOG_NOTIFICATIONS,
    _wparam: WPARAM,
    _lparam: LPARAM,
    dialog: isize,
) -> HRESULT {
    // TaskDialogIndirect only calls back while the creating thread owns this Dialog.
    let dialog = unsafe { &*(dialog as *const Dialog) };
    match event {
        TDN_CREATED => {
            let mut state = dialog.state.lock();
            state.window = Some(hwnd.0 as isize);
            #[cfg(test)]
            super::test_events::send(super::test_events::Event::Opened(
                super::test_events::Opened {
                    id: dialog.id.clone(),
                    window: hwnd.0 as isize,
                },
            ));
            if state.cancelled {
                dismiss(hwnd);
            }
        }
        TDN_DESTROYED => {
            dialog.state.lock().window = None;
            #[cfg(test)]
            super::test_events::send(super::test_events::Event::Dismissed(
                dialog.id.clone(),
                Ok(()),
            ));
        }
        _ => {}
    }
    S_OK
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn show_dialog(dialog: &Dialog, message: &str) -> windows::core::Result<PairingDecision> {
    let title = wide(TITLE);
    let text = wide(message);
    let approve = wide(APPROVE);
    let deny = wide(DENY);
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: IDOK.0,
            pszButtonText: PCWSTR(approve.as_ptr()),
        },
        TASKDIALOG_BUTTON {
            nButtonID: IDCANCEL.0,
            pszButtonText: PCWSTR(deny.as_ptr()),
        },
    ];
    let config = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION,
        pszWindowTitle: PCWSTR(title.as_ptr()),
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_INFORMATION_ICON,
        },
        pszContent: PCWSTR(text.as_ptr()),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: IDCANCEL.0,
        pfCallback: Some(dialog_event),
        lpCallbackData: dialog as *const Dialog as isize,
        ..Default::default()
    };
    let mut button = 0;
    // The dialog and its button and text buffers live until this call returns on the owner thread.
    unsafe { TaskDialogIndirect(&config, Some(&mut button), None, None) }?;
    Ok(if button == IDOK.0 {
        PairingDecision::Approve
    } else {
        PairingDecision::Deny
    })
}
