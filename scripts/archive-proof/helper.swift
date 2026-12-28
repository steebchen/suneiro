// Screen helpers for run.py: read text from a screenshot, list windows, click, quit an app.
import AppKit
import Vision

func out(_ value: Any) {
    let data = try! JSONSerialization.data(withJSONObject: value)
    print(String(data: data, encoding: .utf8)!)
}

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "ocr":
    guard let image = NSImage(contentsOfFile: args[1])?.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        fatalError("cannot read \(args[1])")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    out((request.results ?? []).compactMap { r -> [String: Any]? in
        guard let text = r.topCandidates(1).first?.string else { return nil }
        // Fractions of the screen, from the top left.
        return ["text": text, "x": r.boundingBox.midX, "y": 1 - r.boundingBox.midY]
    })
case "windows":
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    out(all.map { ["owner": $0[kCGWindowOwnerName as String] as? String ?? "", "layer": $0[kCGWindowLayer as String] as? Int ?? 0] as [String: Any] })
case "click":
    let screen = CGDisplayBounds(CGMainDisplayID())
    let point = CGPoint(x: Double(args[1])! * screen.width, y: Double(args[2])! * screen.height)
    for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(100_000)
    }
case "rightclick":
    let screen = CGDisplayBounds(CGMainDisplayID())
    let point = CGPoint(x: Double(args[1])! * screen.width, y: Double(args[2])! * screen.height)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(100_000)
    for type in [CGEventType.rightMouseDown, .rightMouseUp] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .right)?.post(tap: .cghidEventTap)
        usleep(100_000)
    }
case "key":  // key <virtual key code> [cmd] [shift]
    var flags: CGEventFlags = []
    if args.contains("cmd") { flags.insert(.maskCommand) }
    if args.contains("shift") { flags.insert(.maskShift) }
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(args[1])!, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
        usleep(100_000)
    }
case "type":
    for unit in Array(args[1].utf16) {
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
            var one = unit
            event?.flags = []
            event?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &one)
            event?.post(tap: .cghidEventTap)
            usleep(15_000)
        }
    }
case "quit":
    NSRunningApplication.runningApplications(withBundleIdentifier: args[1]).forEach { $0.terminate() }
    RunLoop.current.run(until: Date().addingTimeInterval(1))
default:
    fatalError("ocr <png> | windows | click <x> <y> | rightclick <x> <y> | key <code> [cmd] [shift] | type <text> | quit <bundle id>")
}
