// macOS-only draft driver. Semantic accessibility actions; no global keyboard/mouse.
import AppKit
import ApplicationServices

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}
func text(_ element: AXUIElement, _ key: String) -> String {
    return attribute(element, key) as? String ?? ""
}
// AXValue descriptions contain allocation addresses; use only geometric values in snapshots.
func geometry(_ value: CFTypeRef?) -> String {
    guard let value = value, CFGetTypeID(value) == AXValueGetTypeID() else { return "" }
    let ax = value as! AXValue
    switch AXValueGetType(ax) {
    case .cgPoint:
        var point = CGPoint.zero
        guard AXValueGetValue(ax, .cgPoint, &point) else { return "" }
        return "\(point.x),\(point.y)"
    case .cgSize:
        var size = CGSize.zero
        guard AXValueGetValue(ax, .cgSize, &size) else { return "" }
        return "\(size.width),\(size.height)"
    default: return ""
    }
}
func protected(_ element: AXUIElement) -> Bool {
    let hints = [text(element, kAXRoleAttribute), text(element, kAXSubroleAttribute), text(element, kAXTitleAttribute), text(element, kAXDescriptionAttribute), text(element, kAXIdentifierAttribute)].joined(separator: " ").lowercased()
    return ["secure", "password", "passwd", "secret", "token", "one-time", "otp", "credit", "api key"].contains { hints.contains($0) }
}
struct Entry {
    let element: AXUIElement
    let role: String
    let name: String
    let signature: String
    let actions: [String]
}
struct DriverError: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}
final class Controller: NSObject {
    let bundle: String
    var snapshot: String?
    var entries: [Entry] = []
    var approved = false
    var status: NSStatusItem!
    init(bundle: String) {
        self.bundle = bundle
        super.init()
        status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        status.button?.title = "Suneiro CUA"
        let menu = NSMenu()
        menu.addItem(withTitle: "Computer use: " + bundle, action: nil, keyEquivalent: "")
        let stop = NSMenuItem(title: "Stop computer use", action: #selector(stopNow), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)
        status.menu = menu
    }
    @objc func stopNow() { exit(0) }
    func confirm(_ title: String, _ message: String) throws {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "Allow once")
        alert.addButton(withTitle: "Stop computer use")
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() != .alertFirstButtonReturn { stopNow() }
    }
    func root() throws -> AXUIElement {
        guard AXIsProcessTrusted() else { throw DriverError("Accessibility access is not granted. Enable this helper in System Settings > Privacy & Security > Accessibility; no automatic permission request.") }
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else { throw DriverError("Granted application is not running") }
        return AXUIElementCreateApplication(app.processIdentifier)
    }
    func collect(_ root: AXUIElement) -> [Entry] {
        var result: [Entry] = []
        func walk(_ element: AXUIElement, _ depth: Int) {
            if depth > 12 || result.count >= 400 || protected(element) { return }
            let role = text(element, kAXRoleAttribute)
            let name = String((text(element, kAXTitleAttribute).isEmpty ? text(element, kAXDescriptionAttribute) : text(element, kAXTitleAttribute)).prefix(200))
            var actionNames: CFArray?
            AXUIElementCopyActionNames(element, &actionNames)
            let actions = actionNames as? [String] ?? []
            let position = geometry(attribute(element, kAXPositionAttribute))
            let size = geometry(attribute(element, kAXSizeAttribute))
            let signature = [role, name, position, size, String(describing: attribute(element, kAXEnabledAttribute))].joined(separator: "|")
            result.append(Entry(element: element, role: role, name: name, signature: signature, actions: actions))
            for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { walk(child, depth + 1) }
        }
        walk(root, 0)
        return result
    }
    func handle(_ request: [String: Any]) throws -> [String: Any] {
        guard let method = request["method"] as? String else { throw DriverError("Missing method") }
        if method == "permissions" {
            return ["accessibility": AXIsProcessTrusted(), "app": bundle, "actions": ["click", "fill"], "screenshots": false, "clipboard": false, "arbitraryExecution": false, "approval": "Every mutation is approved in a native dialog; Stop is in the menu bar"]
        }
        if method == "stop" { DispatchQueue.main.async { self.stopNow() }; return ["stopped": true] }
        if method == "observe" {
            if !approved {
                try confirm("Share application controls with Suneiro?", "Target: \(bundle)\nControl labels will be sent to your selected agent/model. Field values, screenshots and clipboard are not read. Every mutation requires a separate approval. Use Suneiro CUA in the menu bar to stop.")
                approved = true
            }
            entries = collect(try root())
            snapshot = UUID().uuidString
            return ["snapshot": snapshot!, "app": bundle, "elements": entries.enumerated().map { index, entry in ["element": String(index + 1), "role": entry.role, "name": entry.name, "actions": entry.actions] as [String: Any] }, "truncated": entries.count == 400]
        }
        guard method == "act", let params = request["params"] as? [String: Any], let action = params["action"] as? String else { throw DriverError("Unsupported operation") }
        guard approved, let expected = snapshot, params["snapshot"] as? String == expected else { throw DriverError("Stale snapshot; observe again") }
        snapshot = nil
        guard let id = params["element"] as? String, let index = Int(id), index > 0, index <= entries.count else { throw DriverError("Unknown element") }
        let entry = entries[index - 1]
        guard !protected(entry.element), ["click", "fill"].contains(action) else { throw DriverError("Unsupported or protected action") }
        if action == "click" && !entry.actions.contains(kAXPressAction) { throw DriverError("Control does not advertise AXPress") }
        if action == "fill" {
            guard [kAXTextFieldRole, kAXTextAreaRole].contains(entry.role), let value = params["text"] as? String, value.utf8.count <= 8192 else { throw DriverError("Only ordinary text fields can be filled") }
        }
        let preview = action == "fill" ? "\nNew text: \(params["text"] as? String ?? "")" : ""
        try confirm("Allow Suneiro to \(action)?", "Application: \(bundle)\nControl: \(entry.role) \(entry.name)\(preview)\nThis action may have consequences. Allow only if you understand and approve it.")
        let current = collect(try root())
        guard current.map(\.signature) == entries.map(\.signature), zip(current, entries).allSatisfy({ CFEqual($0.element, $1.element) }), !protected(entry.element) else { throw DriverError("Application changed during approval; observe again") }
        let result: AXError
        if action == "click" {
            result = AXUIElementPerformAction(entry.element, kAXPressAction as CFString)
        } else {
            var settable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(entry.element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { throw DriverError("Field is not editable") }
            result = AXUIElementSetAttributeValue(entry.element, kAXValueAttribute as CFString, (params["text"] as! String) as CFString)
        }
        entries = []
        guard result == .success else { throw DriverError("Accessibility action failed; do not retry without observing") }
        return ["performed": true, "requiresObservation": true]
    }
}
// Keep the pipe reader free to observe EOF while the main thread asks for consent.
final class FrameGate {
    private let lock = NSLock()
    private var busy = false
    func begin() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if busy { return false }
        busy = true
        return true
    }
    func finish() {
        lock.lock()
        busy = false
        lock.unlock()
    }
}
func respond(_ object: [String: Any]) {
    do {
        let bytes = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        FileHandle.standardOutput.write(bytes)
        FileHandle.standardOutput.write(Data([10]))
    } catch { exit(1) }
}
if CommandLine.arguments == [CommandLine.arguments[0], "--self-test"] {
    var point = CGPoint(x: 1, y: 2)
    let a = AXValueCreate(.cgPoint, &point)!
    let b = AXValueCreate(.cgPoint, &point)!
    precondition(geometry(a) == geometry(b))
    point.x = 3
    precondition(geometry(a) != geometry(AXValueCreate(.cgPoint, &point)!))
    let gate = FrameGate()
    precondition(gate.begin())
    precondition(!gate.begin())
    gate.finish()
    precondition(gate.begin())
    respond(["geometrySnapshots": "passed", "singleRequestGate": "passed"])
    exit(0)
}
if CommandLine.arguments == [CommandLine.arguments[0], "--check"] {
    respond(["accessibility": AXIsProcessTrusted(), "platform": "macOS", "nativeActions": ["click", "fill"], "screenshots": false])
    exit(0)
}
guard CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--app", !CommandLine.arguments[2].isEmpty else {
    FileHandle.standardError.write(Data("Usage: suneiro-computer-helper --app bundle.id | --check\n".utf8))
    exit(1)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = Controller(bundle: CommandLine.arguments[2])
let frameGate = FrameGate()
DispatchQueue.global().async {
    // Bound frames before parsing. A partial or oversized frame terminates the helper.
    var frame = Data()
    while true {
        let byte = FileHandle.standardInput.readData(ofLength: 1)
        if byte.isEmpty { exit(0) } // Revoke even while a native approval dialog is open.
        if byte[0] == 10 {
            let requestData = frame
            frame.removeAll(keepingCapacity: true)
            guard frameGate.begin() else { exit(1) }
            DispatchQueue.main.async {
                let response: [String: Any]
                do {
                    guard let request = try JSONSerialization.jsonObject(with: requestData) as? [String: Any] else { throw DriverError("Invalid request") }
                    response = ["result": try controller.handle(request)]
                } catch { response = ["error": String(describing: error)] }
                frameGate.finish()
                respond(response)
            }
        } else {
            frame.append(byte)
            if frame.count > 1024 * 1024 { exit(1) }
        }
    }
}
app.run()
