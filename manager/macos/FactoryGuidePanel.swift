import AppKit

private enum GuideColor {
    // Match the factory-ui canvas, text, border, forest and accent tokens in both appearances.
    private static func pair(_ light: Int, _ dark: Int) -> NSColor {
        NSColor(name: nil) { appearance in
            let value = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat(value >> 16) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
        }
    }
    static let canvas = pair(0xfffefa, 0x171b1e)
    static let card = pair(0xf6f5ef, 0x1e2327)
    static let hover = pair(0xedece3, 0x242a2e)
    static let ink = pair(0x232821, 0xe6e9e6)
    static let muted = pair(0x565b51, 0xa7b0aa)
    static let line = pair(0xd5d6c9, 0x30383c)
    static let forest = pair(0x275642, 0x8fd1a8)
    static let forestSoft = pair(0xe3ece3, 0x18291f)
    static let link = pair(0xa03a18, 0xef9b78)
}

private final class GuideSurface: NSView {
    let fill: NSColor
    let radius: CGFloat
    let outlined: Bool

    init(_ fill: NSColor, radius: CGFloat = 0, outlined: Bool = false) {
        self.fill = fill
        self.radius = radius
        self.outlined = outlined
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { fatalError("not used") }
    override func draw(_ dirtyRect: NSRect) {
        fill.setFill()
        if radius == 0 && !outlined { bounds.fill(); return }
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: radius, yRadius: radius)
        path.fill()
        if outlined {
            GuideColor.line.setStroke()
            path.stroke()
        }
    }
}

// Both origins must be at the top so a short document stays beside the search field in a tall window.
private final class GuideClip: NSClipView { override var isFlipped: Bool { true } }
private final class GuideDocument: NSView { override var isFlipped: Bool { true } }

private func guideLabel(_ text: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor = GuideColor.ink, lineSpacing: CGFloat = 0) -> NSTextField {
    let label = NSTextField(wrappingLabelWithString: text)
    let style = NSMutableParagraphStyle()
    style.lineSpacing = lineSpacing
    label.attributedStringValue = NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color, .paragraphStyle: style])
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return label
}

private func guideIcon(_ symbol: String, color: NSColor, size: CGFloat, weight: NSFont.Weight = .medium) -> NSImageView {
    let icon = NSImageView()
    icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
    icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: size, weight: weight)
    icon.contentTintColor = color
    icon.setAccessibilityElement(false)
    return icon
}

private final class GuideButton: NSButton {
    private let caption: NSTextField
    private let symbol: NSImageView
    private var tracking: NSTrackingArea?
    private var hovering = false

    init(_ text: String, symbolName: String, prefix: Bool = false, color: NSColor, inset: CGFloat, target: AnyObject, action: Selector) {
        caption = guideLabel(text, size: 13, weight: .semibold, color: color, lineSpacing: 1)
        symbol = guideIcon(symbolName, color: color, size: prefix ? 13 : 11)
        super.init(frame: .zero)
        title = text
        isBordered = false
        setButtonType(.momentaryPushIn)
        setAccessibilityLabel(text)
        self.target = target
        self.action = action
        for subview in [caption, symbol] as [NSView] {
            subview.translatesAutoresizingMaskIntoConstraints = false
            subview.setAccessibilityElement(false)
            addSubview(subview)
        }
        NSLayoutConstraint.activate([
            caption.topAnchor.constraint(equalTo: topAnchor, constant: prefix ? 7 : 12),
            caption.bottomAnchor.constraint(equalTo: bottomAnchor, constant: prefix ? -7 : -12),
            symbol.widthAnchor.constraint(equalToConstant: prefix ? 15 : 12), symbol.heightAnchor.constraint(equalToConstant: 16),
            symbol.centerYAnchor.constraint(equalTo: centerYAnchor),
            prefix ? symbol.leadingAnchor.constraint(equalTo: leadingAnchor, constant: inset) : caption.leadingAnchor.constraint(equalTo: leadingAnchor, constant: inset),
            prefix ? caption.leadingAnchor.constraint(equalTo: symbol.trailingAnchor, constant: 8) : symbol.leadingAnchor.constraint(equalTo: caption.trailingAnchor, constant: 8),
            prefix ? caption.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -inset) : symbol.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -inset),
        ])
    }
    required init?(coder: NSCoder) { fatalError("not used") }
    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric) }
    override var acceptsFirstResponder: Bool { isEnabled }
    override var isEnabled: Bool {
        didSet { alphaValue = isEnabled ? 1 : 0.55 }
    }
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override func updateTrackingAreas() {
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area)
        tracking = area
        super.updateTrackingAreas()
    }
    override func mouseEntered(with event: NSEvent) { hovering = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovering = false; needsDisplay = true }
    override func draw(_ dirtyRect: NSRect) {
        if isEnabled && (hovering || isHighlighted) {
            GuideColor.hover.setFill()
            NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 6, yRadius: 6).fill()
        }
    }
    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 2), xRadius: 6, yRadius: 6).fill()
    }
    func setExpanded(_ expanded: Bool) {
        symbol.image = NSImage(systemSymbolName: expanded ? "chevron.up" : "chevron.down", accessibilityDescription: nil)
        setAccessibilityValue(expanded ? "Expanded" : "Collapsed")
    }
}

final class FactoryGuidePanel: NSView, NSSearchFieldDelegate {
    var onClose: () -> Void = {}
    var onDocument: (String) -> Void = { _ in }
    var onReturnToPage: (FactoryTab) -> Void = { _ in }
    private let content = NSStackView()
    private let scroll = NSScrollView()
    private let search = NSSearchField()
    private let closeButton = NSButton()
    private var actions: [NSButton] = []
    private var keyMonitor: Any?
    private var questionButton: GuideButton?
    private var answer: NSTextField?
    private var topic: FactoryGuideTopic?
    private var tab: FactoryTab = .heimdall
    private var matches: [FactoryGuide.Match] = []
    private var reading: FactoryGuide.Match?
    private var expanded = false
    private var docsAvailable = true
    private var isPlaceholder = false
    private var beforeDocument: (tab: FactoryTab, query: String, match: FactoryGuide.Match?, expanded: Bool)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        let emblem = GuideSurface(GuideColor.forestSoft, radius: 7)
        let book = guideIcon("book.pages", color: GuideColor.forest, size: 15)
        if book.image == nil { book.image = NSImage(systemSymbolName: "book", accessibilityDescription: nil) }
        emblem.addSubview(book)
        let heading = guideLabel("Page Guide", size: 17, weight: .semibold)
        closeButton.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close Page Guide")
        closeButton.target = self
        closeButton.action = #selector(close)
        closeButton.isBordered = false
        closeButton.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 12, weight: .medium)
        closeButton.contentTintColor = GuideColor.muted
        closeButton.setAccessibilityLabel("Close Page Guide")
        closeButton.toolTip = "Close Page Guide"
        search.placeholderString = "Search help topics"
        search.font = .systemFont(ofSize: 13)
        search.setAccessibilityLabel("Search help topics")
        search.delegate = self
        let separator = GuideSurface(GuideColor.line)
        let body = GuideDocument()
        scroll.contentView = GuideClip()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = body
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 0
        body.addSubview(content)
        for view in [emblem, heading, closeButton, search, separator, scroll] as [NSView] { addSubview(view) }
        for view in [emblem, book, heading, closeButton, search, separator, scroll, body, content] as [NSView] { view.translatesAutoresizingMaskIntoConstraints = false }
        NSLayoutConstraint.activate([
            emblem.topAnchor.constraint(equalTo: topAnchor, constant: 18), emblem.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 19),
            emblem.widthAnchor.constraint(equalToConstant: 30), emblem.heightAnchor.constraint(equalTo: emblem.widthAnchor),
            book.centerXAnchor.constraint(equalTo: emblem.centerXAnchor), book.centerYAnchor.constraint(equalTo: emblem.centerYAnchor),
            heading.leadingAnchor.constraint(equalTo: emblem.trailingAnchor, constant: 9), heading.centerYAnchor.constraint(equalTo: emblem.centerYAnchor),
            closeButton.leadingAnchor.constraint(greaterThanOrEqualTo: heading.trailingAnchor, constant: 8), closeButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -13),
            closeButton.centerYAnchor.constraint(equalTo: emblem.centerYAnchor), closeButton.widthAnchor.constraint(equalToConstant: 28), closeButton.heightAnchor.constraint(equalToConstant: 28),
            search.leadingAnchor.constraint(equalTo: emblem.leadingAnchor), search.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
            search.topAnchor.constraint(equalTo: emblem.bottomAnchor, constant: 14), search.heightAnchor.constraint(equalToConstant: 28),
            separator.topAnchor.constraint(equalTo: search.bottomAnchor, constant: 17), separator.leadingAnchor.constraint(equalTo: leadingAnchor), separator.trailingAnchor.constraint(equalTo: trailingAnchor), separator.heightAnchor.constraint(equalToConstant: 1),
            scroll.topAnchor.constraint(equalTo: separator.bottomAnchor), scroll.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 1), scroll.trailingAnchor.constraint(equalTo: trailingAnchor), scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            body.topAnchor.constraint(equalTo: scroll.contentView.topAnchor), body.leadingAnchor.constraint(equalTo: scroll.contentView.leadingAnchor), body.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
            content.topAnchor.constraint(equalTo: body.topAnchor, constant: 22), content.bottomAnchor.constraint(equalTo: body.bottomAnchor, constant: -24),
            content.leadingAnchor.constraint(equalTo: body.leadingAnchor, constant: 18), content.trailingAnchor.constraint(equalTo: body.trailingAnchor, constant: -18),
        ])
    }
    required init?(coder: NSCoder) { fatalError("not used") }
    override func draw(_ dirtyRect: NSRect) {
        GuideColor.canvas.setFill()
        bounds.fill()
        GuideColor.line.setFill()
        NSRect(x: bounds.minX, y: bounds.minY, width: 1, height: bounds.height).fill()
    }
    func setPage(_ new: FactoryGuideTopic, tab: FactoryTab, docsAvailable: Bool, isPlaceholder: Bool = false) {
        guard topic != new || self.tab != tab || self.docsAvailable != docsAvailable || self.isPlaceholder != isPlaceholder else { return }
        if self.tab == .docs && tab != .docs { beforeDocument = nil }
        if topic != new || self.tab != tab {
            search.stringValue = ""
            expanded = false
            reading = nil
        }
        topic = new
        self.tab = tab
        self.docsAvailable = docsAvailable
        self.isPlaceholder = isPlaceholder
        render()
    }
    func focus() { window?.makeFirstResponder(search) }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor); self.keyMonitor = nil }
        guard window != nil else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleGuideKey(event) == true ? nil : event
        }
    }
    // A search field's editor is owned by the window. Only handle events for the guide's own editor or buttons.
    func handleGuideKey(_ event: NSEvent) -> Bool {
        guard let window, event.window === window, let responder = window.firstResponder,
              event.modifierFlags.intersection([.command, .option, .control]).isEmpty else { return false }
        let inSearch = responder === search || responder === search.currentEditor()
        let buttons = actions.filter(\.isEnabled)
        let current = buttons.firstIndex { $0 === responder }
        guard inSearch || current != nil || responder === closeButton else { return false }
        if inSearch, let editor = search.currentEditor() as? NSTextView, editor.hasMarkedText() { return false }
        let character = event.charactersIgnoringModifiers
        switch character {
        case "\u{1B}":
            close()
        case "\r", "\u{3}", " ":
            if let button = responder as? NSButton { button.performClick(nil) }
            else if character != " ", !search.stringValue.isEmpty, reading == nil,
                    let first = buttons.first(where: { $0.action == #selector(selectResult(_:)) }) { first.performClick(nil) }
            else { return false }
        case "\t", "\u{19}", "\u{F700}", "\u{F701}":
            let backward = character == "\u{F700}" || character == "\u{19}" || (character == "\t" && event.modifierFlags.contains(.shift))
            let controls: [NSView] = [search] + buttons + [closeButton]
            let index = inSearch ? 0 : current.map { $0 + 1 } ?? (controls.count - 1)
            let next = index + (backward ? -1 : 1)
            guard controls.indices.contains(next) else { return false }
            let target = controls[next]
            window.makeFirstResponder(target)
            target.scrollToVisible(target.bounds)
        default: return false
        }
        return true
    }
    @objc private func close() { onClose() }
    func controlTextDidChange(_ obj: Notification) {
        reading = nil
        render()
    }

    private func add(_ view: NSView, gap: CGFloat = 0) {
        if let button = view as? NSButton { actions.append(button) }
        if let last = content.arrangedSubviews.last { content.setCustomSpacing(gap, after: last) }
        content.addArrangedSubview(view)
        view.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
    }
    private func render() {
        actions.removeAll(keepingCapacity: true)
        for view in content.arrangedSubviews { content.removeArrangedSubview(view); view.removeFromSuperview() }
        questionButton = nil
        answer = nil
        scroll.contentView.scroll(to: .zero)
        let query = search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if tab == .docs && beforeDocument != nil {
            add(GuideButton("Back to previous answer", symbolName: "arrow.uturn.backward", prefix: true, color: GuideColor.link, inset: 2, target: self, action: #selector(returnFromDocument)))
        }
        if !query.isEmpty && reading == nil {
            matches = FactoryGuide.find(query, on: tab)
            if matches.isEmpty {
                add(guideLabel("No matching topics", size: 18, weight: .semibold))
                add(guideLabel("Try the task in a few words, such as “first project”, “waiting for approval” or “QA commit”.", size: 14, color: GuideColor.muted, lineSpacing: 2), gap: 8)
            } else {
                add(guideLabel("Search results", size: 18, weight: .semibold))
                for (index, match) in matches.enumerated() {
                    let result = GuideButton("\(match.app) · \(match.topic.title)", symbolName: "chevron.right", color: GuideColor.ink, inset: 5, target: self, action: #selector(selectResult(_:)))
                    result.tag = index
                    result.toolTip = match.topic.question
                    add(result, gap: index == 0 ? 9 : 0)
                    let rule = GuideSurface(GuideColor.line)
                    add(rule)
                    rule.heightAnchor.constraint(equalToConstant: 1).isActive = true
                }
            }
            return
        }
        guard let item = reading?.topic ?? topic else { return }
        if reading != nil {
            let back = query.isEmpty ? "Back to this page" : "Back to search results"
            add(GuideButton(back, symbolName: "arrow.left", prefix: true, color: GuideColor.link, inset: 2, target: self, action: #selector(backToResults)))
        }
        add(guideLabel(reading?.app ?? tab.title, size: 12, weight: .semibold, color: GuideColor.forest), gap: 16)
        add(guideLabel(item.title, size: 26, weight: .bold), gap: 4)
        let overview = guideLabel(item.overview, size: 14, color: GuideColor.muted, lineSpacing: 2)
        overview.isSelectable = true
        add(overview, gap: 9)
        let card = GuideSurface(GuideColor.card, radius: 8, outlined: true)
        let question = GuideButton(item.question, symbolName: "chevron.down", color: GuideColor.ink, inset: 13, target: self, action: #selector(toggleAnswer))
        actions.append(question)
        question.setExpanded(expanded)
        let response = guideLabel(item.answer, size: 13, lineSpacing: 2)
        response.isSelectable = true
        let rows = NSStackView(views: [question, response])
        rows.orientation = .vertical
        rows.alignment = .centerX
        rows.spacing = 0
        card.addSubview(rows)
        rows.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            rows.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 1), rows.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -1),
            rows.topAnchor.constraint(equalTo: card.topAnchor, constant: 1), rows.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -1),
            question.widthAnchor.constraint(equalTo: rows.widthAnchor), response.widthAnchor.constraint(equalTo: rows.widthAnchor, constant: -26),
        ])
        response.isHidden = !expanded
        rows.edgeInsets.bottom = expanded ? 13 : 0
        questionButton = question
        answer = response
        add(card, gap: 20)
        let guide = GuideButton("Open related guide", symbolName: "book", prefix: true, color: GuideColor.link, inset: 2, target: self, action: #selector(openDocument))
        guide.isEnabled = docsAvailable
        guide.toolTip = docsAvailable ? "Open the related section in the local Docs tab." : "Available when the local Docs service is ready."
        add(guide, gap: 9)
        if reading == nil {
            matches = FactoryGuide.suggestions(for: item, isPlaceholder: isPlaceholder)
            if !matches.isEmpty { add(guideLabel("Getting started", size: 13, weight: .semibold), gap: 20) }
            for (index, match) in matches.enumerated() {
                let shortcut = GuideButton(match.topic.title, symbolName: "chevron.right", color: GuideColor.ink, inset: 4, target: self, action: #selector(selectResult(_:)))
                shortcut.tag = index
                add(shortcut)
            }
        }
    }
    @objc private func selectResult(_ sender: NSButton) {
        guard matches.indices.contains(sender.tag) else { return }
        reading = matches[sender.tag]
        expanded = true
        render()
        window?.makeFirstResponder(questionButton)
    }
    @objc private func backToResults() {
        reading = nil
        render()
        focus()
    }
    @objc private func toggleAnswer() {
        expanded.toggle()
        questionButton?.setExpanded(expanded)
        (questionButton?.superview as? NSStackView)?.edgeInsets.bottom = expanded ? 13 : 0
        answer?.isHidden = !expanded
    }
    @objc private func openDocument() {
        guard docsAvailable, let item = reading?.topic ?? topic else { return }
        beforeDocument = (tab, search.stringValue, reading, expanded)
        if tab == .docs {
            search.stringValue = ""
            reading = nil
            expanded = false
            render()
        }
        onDocument(item.document)
        if let back = actions.first(where: { $0.action == #selector(returnFromDocument) }) { window?.makeFirstResponder(back) }
    }
    @objc private func returnFromDocument() {
        guard let previous = beforeDocument else { return }
        beforeDocument = nil
        onReturnToPage(previous.tab)
        search.stringValue = previous.query
        reading = previous.match
        expanded = previous.expanded
        render()
        window?.makeFirstResponder(questionButton)
    }
}
