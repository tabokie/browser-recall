import ApplicationServices
import AppKit
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func descendants(_ element: AXUIElement, depth: Int = 6) -> [AXUIElement] {
    guard depth > 0 else { return [element] }
    let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
    return [element] + children.flatMap { descendants($0, depth: depth - 1) }
}

let arguments = CommandLine.arguments
guard arguments.count == 4, let pid = Int32(arguments[1]),
      arguments[2].hasPrefix("browser-recall-pairing-test-\(pid)-")
else { fail("Expected a pairing test process and its dialog marker") }
guard AXIsProcessTrusted() else { fail("The native pairing test requires Accessibility permission") }

let marker = "(extension ID: \(arguments[2]))"
let deadline = Date().addingTimeInterval(3)
let app = AXUIElementCreateApplication(pid)
let runningApplication = NSRunningApplication(processIdentifier: pid)
AXUIElementSetMessagingTimeout(app, 0.25)
let title: String?
switch arguments[3] {
case "allow": title = "Allow Recording"
case "cancel": title = "Cancel"
case "focus": title = nil
default: fail("Unknown native pairing input: \(arguments[3])")
}
repeat {
    let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    for window in windows {
        let controls = descendants(window)
        guard controls.contains(where: {
            (attribute($0, kAXValueAttribute) as? String)?.contains(marker) == true
        }) else { continue }
        guard let title else {
            if runningApplication?.isActive == true,
               let focusedWindow = attribute(app, kAXFocusedWindowAttribute), CFEqual(focusedWindow, window) {
                exit(0)
            }
            if runningApplication?.isActive == false {
                _ = runningApplication?.activate(options: [])
            }
            _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            continue
        }
        guard let button = controls.first(where: {
            attribute($0, kAXRoleAttribute) as? String == kAXButtonRole &&
                attribute($0, kAXTitleAttribute) as? String == title
        }) else { fail("Pairing test dialog has no \(title) button") }
        let result = AXUIElementPerformAction(button, kAXPressAction as CFString)
        guard result == .success else { fail("Could not press \(title) in the pairing test dialog: \(result.rawValue)") }
        exit(0)
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.05))
} while Date() < deadline
fail(title == nil ? "Pairing test dialog did not become focused" : "Pairing test dialog did not appear in Accessibility")
