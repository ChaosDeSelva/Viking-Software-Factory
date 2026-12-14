import AppKit

@main @MainActor
struct FactoryGuidePanelTests {
    static func controls<T: NSView>(_ type: T.Type, in view: NSView) -> [T] {
        (view as? T).map { [$0] } ?? view.subviews.flatMap { controls(type, in: $0) }
    }

    static func check(width: CGFloat, height: CGFloat, appearance: NSAppearance.Name, preview: URL?) throws {
        let panel = FactoryGuidePanel(frame: NSRect(x: 0, y: 0, width: width, height: height))
        let window = NSWindow(contentRect: panel.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: appearance)
        window.contentView = panel
        let ports = FactoryPorts()
        let url = URL(string: "http://localhost:\(ports.port(.heimdall))/pipeline")!
        let topic = FactoryGuide.topic(tab: .heimdall, url: url, ports: ports)
        panel.setPage(topic, tab: .heimdall, docsAvailable: true)
        let search = controls(NSSearchField.self, in: panel).first!
        func rect(_ view: NSView) -> NSRect { panel.convert(view.bounds, from: view) }
        func field(_ text: String) -> NSTextField { controls(NSTextField.self, in: panel).first { $0.stringValue == text && !$0.isHiddenOrHasHiddenAncestor }! }
        func button(_ title: String) -> NSButton { controls(NSButton.self, in: panel).first { $0.title == title }! }
        func belowSearch(_ first: NSView) {
            panel.layoutSubtreeIfNeeded()
            let gap = rect(search).minY - rect(first).maxY
            precondition((20...52).contains(gap), "Content starts \(gap) points below search at \(width) × \(height)")
        }
        belowSearch(field("Heimdall"))
        let pageTitle = rect(field("Pipeline"))
        precondition(rect(search).minY - pageTitle.maxY < 83)
        let overview = rect(field(topic.overview))
        precondition(overview.width > width - 70 && overview.height >= 30)
        let question = button(topic.question)
        precondition(rect(question).height >= 38 && rect(question).width >= width - 70)
        question.performClick(nil)
        panel.layoutSubtreeIfNeeded()
        let answer = rect(field(topic.answer))
        precondition(rect(question).minY >= answer.maxY && answer.height > 45)
        precondition(answer.minY - rect(button("Open related guide")).maxY >= 8)
        var opened = ""
        panel.onDocument = { opened = $0 }
        button("Open related guide").performClick(nil)
        precondition(opened == topic.document)
        panel.displayIfNeeded()
        let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(width * 2), pixelsHigh: Int(height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        image.size = panel.bounds.size
        panel.cacheDisplay(in: panel.bounds, to: image)
        // An AppKit subview can receive a dirty rect outside its bounds. A divider must never overpaint the header.
        let heading = rect(field("Page Guide"))
        let crop = CGRect(x: 2 * heading.minX, y: 2 * (height - heading.maxY), width: 2 * heading.width, height: 2 * heading.height)
        let pixels = NSBitmapImageRep(cgImage: image.cgImage!.cropping(to: crop)!)
        var darkest: CGFloat = 1, brightest: CGFloat = 0
        for y in stride(from: 0, to: pixels.pixelsHigh, by: 2) {
            for x in stride(from: 0, to: pixels.pixelsWide, by: 2) {
                let shade = pixels.colorAt(x: x, y: y)!.usingColorSpace(.genericGray)!.whiteComponent
                darkest = min(darkest, shade)
                brightest = max(brightest, shade)
            }
        }
        precondition(brightest - darkest > 0.3, "Page Guide header is obscured in the rendered panel")
        if let preview { try image.representation(using: .png, properties: [:])!.write(to: preview) }
        question.performClick(nil)
        panel.layoutSubtreeIfNeeded()
        precondition(rect(button("Open related guide")).maxY > answer.minY)
        search.stringValue = "QA"
        panel.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        belowSearch(field("Search results"))
        button("Heimdall · Quality & approvals").performClick(nil)
        belowSearch(button("Back to search results"))
        button("Back to search results").performClick(nil)
        search.stringValue = "zzyzx"
        panel.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        belowSearch(field("No matching topics"))
    }

    static func checkTaskNavigation() {
        let panel = FactoryGuidePanel(frame: NSRect(x: 0, y: 0, width: 312, height: 540))
        let window = NSWindow(contentRect: panel.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = panel
        let ports = FactoryPorts()
        let overview = FactoryGuide.topic(tab: .heimdall, url: ports.startURL(.heimdall), ports: ports)
        let docs = FactoryGuide.topic(tab: .docs, url: ports.startURL(.docs), ports: ports)
        let search = controls(NSSearchField.self, in: panel).first!
        func button(_ title: String) -> NSButton { controls(NSButton.self, in: panel).first { $0.title == title }! }
        func shows(_ text: String) -> Bool { controls(NSTextField.self, in: panel).contains { $0.stringValue.contains(text) && !$0.isHiddenOrHasHiddenAncestor } }
        func ask(_ query: String) {
            search.stringValue = query
            panel.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        }
        var opened: URL?
        panel.onDocument = { document in
            opened = FactoryGuide.documentURL(document, ports: ports)
            panel.setPage(docs, tab: .docs, docsAvailable: true)
        }
        var returned: FactoryTab?
        panel.onReturnToPage = { tab in
            returned = tab
            panel.setPage(overview, tab: tab, docsAvailable: true)
        }
        panel.setPage(overview, tab: .heimdall, docsAvailable: true)
        func key(_ characters: String) -> Bool {
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: 0)!
            return panel.handleGuideKey(event)
        }
        panel.focus()
        ask("My QA test failed. How do I find what went wrong and fix it?")
        precondition(key("\u{F701}") && window.firstResponder === button("Mimir · A QA test failed"))
        precondition(key("\r") && shows("exit code") && shows("Restart run"))
        precondition(key("\t") && window.firstResponder === button("Open related guide"))
        precondition(key("\r") && opened?.fragment == "a-qa-test-failed")
        precondition(window.firstResponder === button("Back to previous answer"))
        precondition(key(" ") && shows("exit code"))
        precondition(key("\u{F700}") && window.firstResponder === button("Back to search results"))
        precondition(key("\r") && shows("Search results"))
        var closed = false
        panel.onClose = { closed = true }
        precondition(key("\u{1B}") && closed)
        ask("")
        button("Register your first project").performClick(nil)
        precondition(shows("Repository path") && shows("Bootstrap"))
        button("Back to this page").performClick(nil)
        button("Run your first request").performClick(nil)
        precondition(shows("Add to inbox") && shows("Execute plan"))
        button("Back to this page").performClick(nil)
        let questions = [
            ("Why is my run stuck waiting for approval?", "Sindri · Find a waiting approval", "Approvals awaiting you", "find-your-next-action"),
            ("Which commit did QA actually test?", "Mimir · Check the commit QA tested", "sourceTree", "check-what-qa-tested"),
            ("Where can I see my local branch?", "Sindri · Find or create a local branch", "Verified result", "find-the-verified-commit-and-create-a-local-branch"),
        ]
        for (query, title, evidence, anchor) in questions {
            ask(query)
            button(title).performClick(nil)
            precondition(shows(evidence))
            button("Open related guide").performClick(nil)
            precondition(opened?.path == "/docs/operator-guide" && opened?.fragment == anchor)
            button("Back to previous answer").performClick(nil)
            precondition(returned == .heimdall && search.stringValue == query && shows(evidence))
            button("Back to search results").performClick(nil)
            precondition(shows("Search results"))
        }
        let stopped = FactoryGuideTopic("The factory is stopped", "Start it to open Heimdall.", "What can I do here?", "Choose Start factory.", "troubleshooting")
        panel.setPage(stopped, tab: .heimdall, docsAvailable: false, isPlaceholder: true)
        button("Get the factory running").performClick(nil)
        precondition(shows("Check health") && !button("Open related guide").isEnabled)
        ask("How do I start my first project?")
        button("Sindri · Register your first project").performClick(nil)
        precondition(shows("Repository path") && !button("Open related guide").isEnabled)
        ask("Can you find an office branch for me?")
        precondition(shows("No matching topics"))
    }

    static func main() throws {
        _ = NSApplication.shared
        checkTaskNavigation()
        let previews = CommandLine.arguments.dropFirst().first.map { URL(fileURLWithPath: $0, isDirectory: true) }
        for (mode, name) in [(NSAppearance.Name.aqua, "light"), (.darkAqua, "dark")] {
            try check(width: 312, height: 895, appearance: mode, preview: previews?.appendingPathComponent("factory-page-guide-\(name).png"))
            try check(width: 312, height: 440, appearance: mode, preview: nil)
        }
        print("Page Guide panel tests passed in tall and compact windows, in light and dark appearances.")
    }
}
