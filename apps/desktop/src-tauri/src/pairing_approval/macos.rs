use super::{PairingDecision, TITLE};
use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly, Message};
use objc2_app_kit::{
    NSAlert, NSAlertStyle, NSApplication, NSEventModifierFlags, NSWindow, NSWindowDelegate,
};
use objc2_foundation::{ns_string, NSString};
use std::cell::RefCell;
use std::collections::HashMap;
use tokio::sync::oneshot;

thread_local! {
    static DIALOGS: RefCell<HashMap<String, Dialog>> = RefCell::default();
}

struct Dialog {
    alert: Retained<NSAlert>,
    _actions: Retained<DialogActions>,
    respond: oneshot::Sender<PairingDecision>,
}

define_class!(
    // NSObject imposes no subclassing requirements. AppKit calls these methods on the main thread.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[ivars = String]
    struct DialogActions;

    impl DialogActions {
        #[unsafe(method(browserRecallAllowRecording:))]
        fn allow(&self, _sender: &NSObject) {
            self.finish(PairingDecision::Approve);
        }

        #[unsafe(method(browserRecallCancelPairing:))]
        fn cancel(&self, _sender: &NSObject) {
            self.finish(PairingDecision::Deny);
        }
    }

    unsafe impl NSObjectProtocol for DialogActions {}

    unsafe impl NSWindowDelegate for DialogActions {
        #[unsafe(method(windowShouldClose:))]
        fn window_should_close(&self, _window: &NSWindow) -> bool {
            self.finish(PairingDecision::Deny);
            false
        }
    }
);

impl DialogActions {
    fn new(mtm: MainThreadMarker, id: String) -> Retained<Self> {
        // NSObject's initializer is invoked after setting the Rust instance variables.
        unsafe { msg_send![super(Self::alloc(mtm).set_ivars(id)), init] }
    }

    fn finish(&self, decision: PairingDecision) {
        // Dismissing a dialog releases its retained button target and window delegate.
        let _target = self.retain();
        if let Some(respond) = dismiss(self.ivars()) {
            let _ = respond.send(decision);
        }
    }
}

pub(super) fn open(
    id: String,
    message: &str,
    respond: oneshot::Sender<PairingDecision>,
) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("Pairing dialogs require the macOS main thread")?;
    let alert = NSAlert::new(mtm);
    alert.setAlertStyle(NSAlertStyle::Informational);
    alert.setMessageText(&NSString::from_str(TITLE));
    alert.setInformativeText(&NSString::from_str(message));
    let allow = alert.addButtonWithTitle(ns_string!("Allow Recording"));
    let cancel = alert.addButtonWithTitle(ns_string!("Cancel"));
    let actions = DialogActions::new(mtm, id.clone());

    alert.layout();
    let window = alert.window();
    // Present the native alert without a modal event loop so each request can
    // close independently, even when the main window is hidden.
    // The registry retains the target and alert, including its window, until dismissal.
    unsafe {
        allow.setTarget(Some(&actions));
        allow.setAction(Some(sel!(browserRecallAllowRecording:)));
        cancel.setTarget(Some(&actions));
        cancel.setAction(Some(sel!(browserRecallCancelPairing:)));
        window.setReleasedWhenClosed(false);
    }
    window.setDelegate(Some(ProtocolObject::from_ref(&*actions)));
    // AppKit defaults the trailing button to Return. Pairing requires a deliberate choice.
    allow.setKeyEquivalent(ns_string!(""));
    window.setDefaultButtonCell(None);
    cancel.setKeyEquivalent(ns_string!("\u{1b}"));
    cancel.setKeyEquivalentModifierMask(NSEventModifierFlags::empty());
    window.center();
    DIALOGS.with_borrow_mut(|dialogs| {
        dialogs.insert(
            id,
            Dialog {
                alert,
                _actions: actions,
                respond,
            },
        );
    });
    window.makeKeyAndOrderFront(None);
    // Keep compatibility with macOS 13 and surface requests initiated from the browser.
    #[allow(deprecated)]
    NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
    Ok(())
}

pub(super) fn cancel(id: &str) -> Option<Result<(), String>> {
    dismiss(id).map(|_| Ok(()))
}

fn dismiss(id: &str) -> Option<oneshot::Sender<PairingDecision>> {
    let dialog = DIALOGS.with_borrow_mut(|dialogs| dialogs.remove(id))?;
    let window = dialog.alert.window();
    window.setDelegate(None);
    window.close();
    Some(dialog.respond)
}

#[cfg(test)]
pub(super) fn post_test_key(id: &str, character: char, key_code: u16) -> Result<(), String> {
    use objc2_app_kit::{NSEvent, NSEventType};
    use objc2_foundation::NSPoint;

    let mtm =
        MainThreadMarker::new().ok_or("Pairing dialog input requires the macOS main thread")?;
    let window = DIALOGS
        .with_borrow(|dialogs| dialogs.get(id).map(|dialog| dialog.alert.window()))
        .ok_or("Pairing test alert is no longer open")?;
    if !window.isKeyWindow() {
        return Err("Pairing test alert is not the key window".into());
    }
    let characters = NSString::from_str(&character.to_string());
    for event_type in [NSEventType::KeyDown, NSEventType::KeyUp] {
        let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
            event_type,
            NSPoint::ZERO,
            NSEventModifierFlags::empty(),
            0.0,
            window.windowNumber(),
            None,
            &characters,
            &characters,
            false,
            key_code,
        )
        .ok_or("Could not create native test key event")?;
        NSApplication::sharedApplication(mtm).postEvent_atStart(&event, false);
    }
    Ok(())
}
