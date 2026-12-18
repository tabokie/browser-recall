use super::{PairingDecision, APPROVE, DENY, TITLE};
use gtk::prelude::*;
use std::cell::RefCell;
use std::collections::HashMap;
use tokio::sync::oneshot;

struct Dialog {
    window: gtk::MessageDialog,
    respond: oneshot::Sender<PairingDecision>,
}

thread_local! {
    static DIALOGS: RefCell<HashMap<String, Dialog>> = RefCell::default();
}

pub(super) fn open(
    id: String,
    message: &str,
    respond: oneshot::Sender<PairingDecision>,
) -> Result<(), String> {
    if !gtk::is_initialized_main_thread() {
        return Err("GTK is unavailable on the main thread".into());
    }
    let window = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::empty(),
        gtk::MessageType::Info,
        gtk::ButtonsType::None,
        message,
    );
    window.set_title(TITLE);
    window.add_button(DENY, gtk::ResponseType::Cancel);
    window.add_button(APPROVE, gtk::ResponseType::Accept);
    window.set_default_response(gtk::ResponseType::Cancel);
    let response_id = id.clone();
    window.connect_response(move |_, response| {
        if let Some(dialog) = remove(&response_id) {
            let decision = if response == gtk::ResponseType::Accept {
                PairingDecision::Approve
            } else {
                PairingDecision::Deny
            };
            let _ = dialog.respond.send(decision);
        }
    });
    DIALOGS.with_borrow_mut(|dialogs| {
        dialogs.insert(
            id,
            Dialog {
                window: window.clone(),
                respond,
            },
        );
    });
    window.show();
    Ok(())
}

pub(super) fn cancel(id: &str) -> Option<Result<(), String>> {
    remove(id).map(|_| Ok(()))
}

fn remove(id: &str) -> Option<Dialog> {
    let dialog = DIALOGS.with_borrow_mut(|dialogs| dialogs.remove(id))?;
    // The registry owned this window and no callback will use it after removal.
    unsafe { dialog.window.destroy() };
    Some(dialog)
}
