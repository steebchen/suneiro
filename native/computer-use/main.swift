// macOS-only draft driver. Semantic accessibility actions; no global keyboard/mouse, no screenshots.
//
// Trust note: macOS attributes Accessibility to the *responsible* (launching) app, not to this binary.
// Started by Suneiro.app (or by Terminal during `pnpm dev`), it uses that app's Accessibility grant,
// and every agent shell command spawned by the same app inherits it and could drive the UI without
// this helper's dialogs. Never grant Accessibility to Terminal or Suneiro.app broadly; a signed helper
// app launched through LaunchServices is required before this is a real security boundary.
//
// Protocol: one JSON request per line on stdin ({"method", "params"}), one reply per line on stdout:
// {"result": ...} or {"error": string, "recoverable": bool}. After a non-recoverable error the helper
// exits (fail closed). Only one request may be in flight; a second one terminates the helper.
import AppKit
import ApplicationServices

let approvalSeconds: TimeInterval = 45
let allowDelaySeconds: TimeInterval = 1
let frameLimit = 1 << 20
let maxEntries = 400
let maxDepth = 25
let maxChildren = 200
let maxVisited = 5000
let walkBudgetSeconds: TimeInterval = 8
let fillLimit = 8192

struct DriverError: Error {
    let message: String
    let recoverable: Bool
    static func retry(_ message: String) -> DriverError { DriverError(message: message, recoverable: true) }
    static func fatal(_ message: String) -> DriverError { DriverError(message: message, recoverable: false) }
}

// App-provided text is untrusted: no control/format/separator characters (newlines, bidi overrides),
// whitespace collapsed, bounded length.
func sanitize(_ raw: String, limit: Int = 120) -> String {
    var out = String.UnicodeScalarView()
    var pendingSpace = false
    for scalar in raw.unicodeScalars {
        switch scalar.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator, .spaceSeparator, .surrogate, .privateUse, .unassigned:
            pendingSpace = !out.isEmpty
        default:
            if pendingSpace { out.append(" ") }
            pendingSpace = false
            out.append(scalar)
        }
    }
    let text = String(out)
    return text.count > limit ? String(text.prefix(limit - 1)) + "…" : text
}

// Targets that could grant permissions, run code, reveal secrets or control Suneiro itself.
let blockedBundles: Set<String> = [
    "com.apple.systempreferences", "com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable",
    "com.apple.keychainaccess", "com.apple.securityagent", "com.apple.loginwindow", "com.apple.scripteditor2",
    "com.apple.automator", "com.apple.shortcuts", "com.1password.1password", "com.agilebits.onepassword7",
    "com.bitwarden.desktop", "com.suneiro.desktop",
]
func isBlocked(_ bundle: String) -> Bool {
    let id = bundle.lowercased()
    if let own = Bundle.main.bundleIdentifier?.lowercased(), own == id { return true }
    return blockedBundles.contains(id) || id.contains("password")
}

// Element-level only: window/app/container names never hide their contents.
let containerRoles: Set<String> = [
    "AXApplication", "AXWindow", "AXSheet", "AXDrawer", "AXGroup", "AXScrollArea", "AXSplitGroup", "AXTabGroup",
    "AXLayoutArea", "AXLayoutItem", "AXWebArea", "AXList", "AXOutline", "AXTable", "AXBrowser", "AXMenuBar", "AXToolbar",
]
func protectedControl(role: String, subrole: String, title: String, description: String, identifier: String) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return true }
    if containerRoles.contains(role) { return false }
    let hints = [title, description, identifier].joined(separator: " ").lowercased()
    return ["secure", "password", "passwd", "secret", "token", "one-time", "otp", "credit", "api key"].contains { hints.contains($0) }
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

// Attribute values are read in one batched call; AXValue (field contents) is never read.
struct Info {
    var role = "", subrole = "", title = "", description = "", identifier = "", position = "", size = ""
    var enabled: Bool?
    var name: String { sanitize(title.isEmpty ? description : title) }
    var isProtected: Bool { protectedControl(role: role, subrole: subrole, title: title, description: description, identifier: identifier) }
    var signature: String { [role, subrole, name, enabled.map { "\($0)" } ?? "-", position, size].joined(separator: "|") }
}
func info(_ element: AXUIElement) -> Info {
    let keys = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute, kAXEnabledAttribute, kAXPositionAttribute, kAXSizeAttribute]
    var values: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, keys as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
          let list = values as? [CFTypeRef], list.count == keys.count else { return Info() }
    func string(_ i: Int) -> String { list[i] as? String ?? "" }
    return Info(role: string(0), subrole: string(1), title: string(2), description: string(3), identifier: string(4),
                position: geometry(list[6]), size: geometry(list[7]), enabled: list[5] as? Bool)
}
func actionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
    return (names as? [String] ?? []).prefix(10).map { sanitize($0, limit: 60) }
}
func elements(_ values: CFArray?) -> [AXUIElement] {
    (values as? [CFTypeRef] ?? []).compactMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
}
func children(_ element: AXUIElement) -> (items: [AXUIElement], truncated: Bool) {
    var count: CFIndex = 0
    guard AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count) == .success, count > 0 else { return ([], false) }
    var values: CFArray?
    guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, min(count, maxChildren), &values) == .success else { return ([], false) }
    return (elements(values), count > maxChildren)
}
func child(_ element: AXUIElement, at index: Int) -> AXUIElement? {
    var values: CFArray?
    guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, index, 1, &values) == .success else { return nil }
    let items = elements(values)
    return items.count == 1 ? items[0] : nil
}
func appElement(_ pid: pid_t) -> AXUIElement {
    let element = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(element, 0.5)
    return element
}

struct Entry {
    let element: AXUIElement
    let path: [Int]
    let role: String
    let name: String
    let window: String
    let signature: String
    let actions: [String]
}
let passiveContainers: Set<String> = ["AXGroup", "AXLayoutArea", "AXLayoutItem", "AXSplitGroup", "AXScrollArea", "AXUnknown"]
let passiveActions: Set<String> = ["AXShowMenu", "AXScrollToVisible"]

final class BoundPid {
    private let lock = NSLock()
    private var pid: pid_t?
    var value: pid_t? { lock.lock(); defer { lock.unlock() }; return pid }
    func set(_ new: pid_t) { lock.lock(); pid = new; lock.unlock() }
}

func activateForDialog() {
    if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
}

enum Decision { case allow, deny, timeout }
// Main thread only. Keyboard can never approve: Return/Enter/Escape deny, other keys are swallowed,
// Allow is enabled only after a short delay and the request auto-denies after approvalSeconds.
func ask(_ title: String, _ message: String, allow allowTitle: String) -> Decision {
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = title
    alert.informativeText = message
    let deny = alert.addButton(withTitle: "Deny and stop")
    let allow = alert.addButton(withTitle: allowTitle)
    deny.keyEquivalent = "\r"
    allow.keyEquivalent = ""
    allow.isEnabled = false
    alert.window.level = .floating
    activateForDialog()
    var timedOut = false
    let enable = Timer(timeInterval: allowDelaySeconds, repeats: false) { _ in allow.isEnabled = true }
    let expire = Timer(timeInterval: approvalSeconds, repeats: false) { _ in timedOut = true; NSApp.abortModal() }
    RunLoop.main.add(enable, forMode: .modalPanel)
    RunLoop.main.add(expire, forMode: .modalPanel)
    let monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
        if [36, 53, 76].contains(event.keyCode) { NSApp.stopModal(withCode: .alertFirstButtonReturn) }
        return nil
    }
    let response = alert.runModal()
    enable.invalidate()
    expire.invalidate()
    if let monitor = monitor { NSEvent.removeMonitor(monitor) }
    alert.window.orderOut(nil)
    if timedOut { return .timeout }
    return response == .alertSecondButtonReturn ? .allow : .deny
}

final class Controller: NSObject {
    let bundle: String
    let bound = BoundPid()
    var snapshot: String?
    var entries: [Entry] = []
    var approved = false
    var stopping = false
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
        // The grant is bound to one process: quitting it or launching another instance ends it.
        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [bound] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if let pid = bound.value, app?.processIdentifier == pid { _exit(0) }
        }
        center.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { [bound, bundle] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if let pid = bound.value, app?.bundleIdentifier == bundle, app?.processIdentifier != pid { _exit(0) }
        }
    }
    @objc func stopNow() { _exit(0) }

    func confirm(_ title: String, _ message: String, allow: String) throws {
        var decision = Decision.deny
        DispatchQueue.main.sync { decision = ask(title, message, allow: allow) }
        switch decision {
        case .allow: return
        case .deny: throw DriverError.fatal("The user denied the request; computer use stopped")
        case .timeout: throw DriverError.fatal("Approval timed out after \(Int(approvalSeconds))s; computer use stopped")
        }
    }
    // Exactly one running instance; the first observation binds its pid for the whole grant.
    func target() throws -> NSRunningApplication {
        guard AXIsProcessTrusted() else { throw DriverError.fatal("Accessibility access is not granted to the launching app; no automatic permission request.") }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter { !$0.isTerminated }
        if let pid = bound.value {
            guard running.count == 1, running[0].processIdentifier == pid else { throw DriverError.fatal("Target application quit, relaunched or another instance started; computer use stopped") }
            return running[0]
        }
        guard running.count == 1 else {
            throw DriverError.retry(running.isEmpty ? "Target application is not running" : "\(running.count) instances are running; exactly one is required")
        }
        guard !isBlocked(running[0].bundleIdentifier ?? bundle) else { throw DriverError.fatal("Target application is blocked for computer use") }
        bound.set(running[0].processIdentifier)
        return running[0]
    }
    func collect(_ pid: pid_t) -> (entries: [Entry], truncated: Bool) {
        var result: [Entry] = []
        var visited = 0
        var truncated = false
        let deadline = Date().addingTimeInterval(walkBudgetSeconds)
        func walk(_ element: AXUIElement, _ path: [Int], _ window: String) {
            if result.count >= maxEntries || visited >= maxVisited || Date() > deadline { truncated = true; return }
            visited += 1
            let item = info(element)
            if item.isProtected { return }
            let window = item.role == "AXWindow" ? item.name : window
            let actions = actionNames(element)
            let passive = passiveContainers.contains(item.role) && item.name.isEmpty && actions.allSatisfy(passiveActions.contains)
            if !passive {
                result.append(Entry(element: element, path: path, role: sanitize(item.role, limit: 60), name: item.name, window: window, signature: item.signature, actions: actions))
            }
            if path.count >= maxDepth { truncated = true; return }
            let (kids, cut) = children(element)
            if cut { truncated = true }
            for (index, kid) in kids.enumerated() { walk(kid, path + [index], window) }
        }
        walk(appElement(pid), [], "")
        return (result, truncated)
    }
    // Re-resolve only the target control from a fresh app element and require it to be unchanged.
    func revalidate(_ entry: Entry, _ pid: pid_t) throws {
        var node = appElement(pid)
        for index in entry.path {
            guard let next = child(node, at: index) else { throw DriverError.retry("Control changed; observe again") }
            node = next
        }
        var owner: pid_t = 0
        let now = info(node)
        guard CFEqual(node, entry.element), AXUIElementGetPid(node, &owner) == .success, owner == pid,
              !now.isProtected, now.signature == entry.signature else { throw DriverError.retry("Control changed; observe again") }
    }
    func handle(_ request: [String: Any]) throws -> [String: Any] {
        guard let method = request["method"] as? String else { throw DriverError.fatal("Missing method") }
        if method == "permissions" {
            return ["accessibility": AXIsProcessTrusted(), "app": bundle, "actions": ["click", "fill"], "screenshots": false, "clipboard": false, "arbitraryExecution": false,
                    "approvalTimeoutSeconds": Int(approvalSeconds), "approval": "Every mutation is approved in a native dialog; Stop is in the menu bar"]
        }
        if method == "stop" { stopping = true; return ["stopped": true] }
        if method == "observe" {
            let app = try target()
            let pid = app.processIdentifier
            if !approved {
                try confirm("Share application controls with Suneiro?", """
                    Application: \(sanitize(app.localizedName ?? "")) (\(bundle), pid \(pid))
                    Control names and window titles (text provided by the app) will be sent to your selected agent/model. Field values, screenshots and clipboard are not read. Every action needs a separate approval. Stop any time from "Suneiro CUA" in the menu bar.
                    """, allow: "Share controls")
                approved = true
                _ = try target()
            }
            let walk = collect(pid)
            entries = walk.entries
            snapshot = UUID().uuidString
            return ["snapshot": snapshot!, "app": bundle, "pid": Int(pid), "truncated": walk.truncated,
                    "elements": entries.enumerated().map { index, entry in ["element": String(index + 1), "role": entry.role, "name": entry.name, "actions": entry.actions] as [String: Any] }]
        }
        guard method == "act" else { throw DriverError.retry("Unsupported operation") }
        guard let params = request["params"] as? [String: Any], let action = params["action"] as? String else { throw DriverError.retry("Missing action") }
        guard approved, let expected = snapshot, params["snapshot"] as? String == expected else { throw DriverError.retry("Stale snapshot; observe again") }
        snapshot = nil
        let pid = try target().processIdentifier
        guard let id = params["element"] as? String, let index = Int(id), index > 0, index <= entries.count else { throw DriverError.retry("Unknown element; observe again") }
        let entry = entries[index - 1]
        guard ["click", "fill"].contains(action) else { throw DriverError.retry("Unsupported action") }
        var preview = ""
        if action == "click" {
            guard entry.actions.contains(kAXPressAction) else { throw DriverError.retry("Control does not advertise AXPress") }
        } else {
            guard [kAXTextFieldRole, kAXTextAreaRole].contains(entry.role), let value = params["text"] as? String, value.unicodeScalars.count <= fillLimit else {
                throw DriverError.retry("Only ordinary text fields can be filled, with at most \(fillLimit) characters")
            }
            var settable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(entry.element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { throw DriverError.retry("Field is not editable") }
            preview = "\nNew text (\(value.unicodeScalars.count) characters, line breaks shown as spaces): \"\(sanitize(value, limit: 300))\""
        }
        try revalidate(entry, pid)
        try confirm("Allow Suneiro to \(action)?", """
            Application: \(bundle) (pid \(pid))
            Window: "\(entry.window)"
            Control: \(entry.role) "\(entry.name)"
            Window and control text is provided by the app and may be misleading.\(preview)
            This action may have consequences. Allow only if you expected it.
            """, allow: "Allow once")
        _ = try target()
        try revalidate(entry, pid)
        entries = []
        let result: AXError
        if action == "click" {
            result = AXUIElementPerformAction(entry.element, kAXPressAction as CFString)
        } else {
            result = AXUIElementSetAttributeValue(entry.element, kAXValueAttribute as CFString, (params["text"] as! String) as CFString)
        }
        guard result == .success else { throw DriverError.retry("Accessibility action failed (\(result.rawValue)); observe again") }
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
// Splits newline-delimited frames; nil once any frame (complete or partial) exceeds the limit.
struct FrameReader {
    let limit: Int
    private var buffer = Data()
    init(limit: Int) { self.limit = limit }
    mutating func feed(_ chunk: Data) -> [Data]? {
        buffer.append(chunk)
        var frames: [Data] = []
        while let newline = buffer.firstIndex(of: 10) {
            let frame = buffer.subdata(in: buffer.startIndex..<newline)
            if frame.count > limit { return nil }
            frames.append(frame)
            buffer.removeSubrange(buffer.startIndex...newline)
        }
        return buffer.count > limit ? nil : frames
    }
}
func respond(_ object: [String: Any]) {
    guard var bytes = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { _exit(1) }
    bytes.append(10)
    bytes.withUnsafeBytes { raw in
        var offset = 0
        while offset < raw.count {
            let written = write(STDOUT_FILENO, raw.baseAddress! + offset, raw.count - offset)
            if written < 0 && errno == EINTR { continue }
            if written <= 0 { _exit(1) }
            offset += written
        }
    }
}

if CommandLine.arguments == [CommandLine.arguments[0], "--self-test"] {
    var point = CGPoint(x: 1, y: 2)
    let a = AXValueCreate(.cgPoint, &point)!
    let b = AXValueCreate(.cgPoint, &point)!
    precondition(geometry(a) == geometry(b) && geometry(a) == "1.0,2.0")
    point.x = 3
    precondition(geometry(a) != geometry(AXValueCreate(.cgPoint, &point)!))
    var size = CGSize(width: 4, height: 5)
    precondition(geometry(AXValueCreate(.cgSize, &size)!) == "4.0,5.0" && geometry(nil) == "")

    precondition(sanitize("Pay\nnow\u{202E}\t  ok\u{0}") == "Pay now ok")
    precondition(sanitize("  \r\n ") == "")
    let long = sanitize(String(repeating: "x", count: 500))
    precondition(long.count == 120 && long.hasSuffix("…"))

    precondition(isBlocked("com.apple.Terminal") && isBlocked("COM.APPLE.SYSTEMPREFERENCES") && isBlocked("com.apple.Passwords"))
    precondition(isBlocked("com.example.MyPasswordVault") && isBlocked("com.suneiro.desktop") && isBlocked("com.googlecode.iterm2"))
    precondition(!isBlocked("com.apple.TextEdit") && !isBlocked("com.apple.finder"))

    precondition(protectedControl(role: "AXTextField", subrole: "AXSecureTextField", title: "", description: "", identifier: ""))
    precondition(protectedControl(role: "AXTextField", subrole: "", title: "API key", description: "", identifier: ""))
    precondition(!protectedControl(role: "AXWindow", subrole: "", title: "Change Password", description: "", identifier: ""))
    precondition(!protectedControl(role: "AXButton", subrole: "", title: "Save", description: "", identifier: ""))

    let gate = FrameGate()
    precondition(gate.begin())
    precondition(!gate.begin())
    gate.finish()
    precondition(gate.begin())
    var frames = FrameReader(limit: 8)
    precondition(frames.feed(Data("ab".utf8)) == [])
    precondition(frames.feed(Data("c\nde\n".utf8)) == [Data("abc".utf8), Data("de".utf8)])
    precondition(frames.feed(Data("12345678\n".utf8)) == [Data("12345678".utf8)])
    precondition(frames.feed(Data("123456789".utf8)) == nil)
    var oversized = FrameReader(limit: 4)
    precondition(oversized.feed(Data("12345\n".utf8)) == nil)

    respond(["geometrySnapshots": "passed", "sanitizer": "passed", "blocklist": "passed", "protectedFields": "passed", "singleRequestGate": "passed", "frameLimit": "passed"])
    exit(0)
}
if CommandLine.arguments == [CommandLine.arguments[0], "--check"] {
    // Read-only: reports the launching app's Accessibility state without prompting.
    respond(["accessibility": AXIsProcessTrusted(), "platform": "macOS", "nativeActions": ["click", "fill"], "screenshots": false])
    exit(0)
}
guard CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--app", !CommandLine.arguments[2].isEmpty else {
    FileHandle.standardError.write(Data("Usage: suneiro-computer-helper --app bundle.id | --check | --self-test\n".utf8))
    exit(1)
}
guard !isBlocked(CommandLine.arguments[2]) else {
    FileHandle.standardError.write(Data("Refusing blocked target application \(sanitize(CommandLine.arguments[2]))\n".utf8))
    exit(2)
}
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.5)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = Controller(bundle: CommandLine.arguments[2])
let frameGate = FrameGate()
// Accessibility walks run here, off the main thread; main only shows dialogs and the menu-bar Stop.
let worker = DispatchQueue(label: "com.suneiro.computer-use.worker")
DispatchQueue.global().async {
    var reader = FrameReader(limit: frameLimit)
    var chunk = [UInt8](repeating: 0, count: 64 * 1024)
    while true {
        let count = read(STDIN_FILENO, &chunk, chunk.count)
        if count < 0 && errno == EINTR { continue }
        if count <= 0 { _exit(0) } // EOF revokes, even while a native approval dialog is open.
        guard let frames = reader.feed(Data(chunk[0..<count])) else { _exit(1) }
        for frame in frames {
            guard frameGate.begin() else { _exit(1) }
            worker.async {
                let reply: [String: Any]
                var fatal = false
                do {
                    guard let request = try? JSONSerialization.jsonObject(with: frame) as? [String: Any] else { throw DriverError.fatal("Invalid request") }
                    reply = ["result": try controller.handle(request)]
                } catch let error as DriverError {
                    reply = ["error": error.message, "recoverable": error.recoverable]
                    fatal = !error.recoverable
                } catch {
                    reply = ["error": "Internal error", "recoverable": false]
                    fatal = true
                }
                frameGate.finish()
                respond(reply)
                if fatal || controller.stopping { _exit(0) }
            }
        }
    }
}
app.run()
