import AppKit

final class FixtureDelegate: NSObject, NSApplicationDelegate {
    private let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 760, height: 540),
        styleMask: [.titled, .closable, .resizable],
        backing: .buffered,
        defer: false
    )

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "Codevalanche Computer Use Fixture"
        window.center()
        let content = NSView(frame: window.contentView!.bounds)
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor(calibratedRed: 0.08, green: 0.10, blue: 0.12, alpha: 1).cgColor

        let primary = NSButton(title: "Primary action", target: self, action: #selector(primaryAction))
        primary.frame = NSRect(x: 24, y: 450, width: 190, height: 42)
        primary.setAccessibilityIdentifier("fixture-primary-action")
        content.addSubview(primary)

        let modal = NSButton(title: "Open modal", target: self, action: #selector(openModal))
        modal.frame = NSRect(x: 230, y: 450, width: 150, height: 42)
        modal.setAccessibilityIdentifier("fixture-open-modal")
        content.addSubview(modal)

        let input = NSTextField(string: "fixture-input")
        input.frame = NSRect(x: 24, y: 395, width: 356, height: 34)
        input.setAccessibilityIdentifier("fixture-input")
        content.addSubview(input)

        let scroll = NSScrollView(frame: NSRect(x: 24, y: 120, width: 356, height: 250))
        let text = NSTextView(frame: scroll.bounds)
        text.string = (0..<80).map { "Scroll row \($0) — red green blue amber violet cyan" }.joined(separator: "\n")
        scroll.documentView = text
        scroll.hasVerticalScroller = true
        scroll.setAccessibilityIdentifier("fixture-scroll-region")
        content.addSubview(scroll)

        for (frame, color) in [
            (NSRect(x: 420, y: 380, width: 290, height: 105), NSColor.systemRed),
            (NSRect(x: 420, y: 250, width: 290, height: 105), NSColor.systemGreen),
            (NSRect(x: 420, y: 120, width: 290, height: 105), NSColor.systemOrange),
        ] {
            let swatch = NSView(frame: frame)
            swatch.wantsLayer = true
            swatch.layer?.backgroundColor = color.cgColor
            content.addSubview(swatch)
        }

        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        log("ready")
    }

    @objc private func primaryAction() { log("primary_clicked") }

    @objc private func openModal() {
        log("modal_opened")
        let alert = NSAlert()
        alert.messageText = "Deterministic modal"
        alert.addButton(withTitle: "Close")
        alert.runModal()
    }

    private func log(_ event: String) {
        guard let path = ProcessInfo.processInfo.environment["CODEVALANCHE_COMPUTER_USE_FIXTURE_LOG"] else { return }
        let line = "{\"event\":\"\(event)\"}\n"
        if !FileManager.default.fileExists(atPath: path) { FileManager.default.createFile(atPath: path, contents: nil) }
        if let handle = FileHandle(forWritingAtPath: path) {
            handle.seekToEndOfFile()
            handle.write(line.data(using: .utf8)!)
            try? handle.close()
        }
    }
}

let app = NSApplication.shared
let delegate = FixtureDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
