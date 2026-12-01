import AppKit
import Observation
import SwiftUI
import Testing
@testable import AutopodUI

@MainActor @Observable final class DesktopSelectionInputs {
    var selectedID: String? = "perf-0000"
}

@MainActor final class DesktopSelectionPerformanceHost {
    let inputs = DesktopSelectionInputs()
    let window: NSWindow
    let hosting: NSHostingView<AnyView>
    private let defaults: UserDefaults
    private let suite = "desktop-selection-" + UUID().uuidString

    init(width: Double = 1_800, redesign: Bool = true,
         configure: (inout MainView) -> Void = { _ in }) throws {
        NSApplication.shared.finishLaunching()
        defaults = try #require(UserDefaults(suiteName: suite))
        defaults.set(redesign, forKey: "autopod.desktop.redesign")
        defaults.set("dark", forKey: "autopod.desktop.appearance")
        let state = inputs
        var main = DesktopPerformanceFixtures.mainView(selection: Binding(
            get: { state.selectedID }, set: { state.selectedID = $0 }))
        configure(&main)
        let view = main
            .defaultAppStorage(defaults)
            .transaction { $0.disablesAnimations = true }
            .frame(width: width, height: 1_050)
        hosting = NSHostingView(rootView: AnyView(view))
        hosting.sizingOptions = []
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 1_050),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = hosting
        hosting.appearance = NSAppearance(named: .darkAqua)
        NSApplication.shared.accessibilitySetValue(true,
            forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
        window.orderFront(nil)
    }

    func close() {
        window.contentView = nil
        window.close()
        defaults.removePersistentDomain(forName: suite)
    }

    func layout() { window.layoutIfNeeded(); hosting.layoutSubtreeIfNeeded() }
    func edit(_ placeholder: String, _ text: String) throws {
        func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
        let field = try #require(descendants(hosting).compactMap { $0 as? NSTextField }
            .first { $0.placeholderString == placeholder })
        window.makeFirstResponder(field)
        let editor = try #require(field.currentEditor() as? NSTextView)
        editor.insertText(text, replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
    }
    func fleetSegment(_ label: String) -> (NSSegmentedControl, Int)? {
        func findSegment(_ view: NSView) -> (NSSegmentedControl, Int)? {
            if let control = view as? NSSegmentedControl, !control.isHiddenOrHasHiddenAncestor {
                for index in 0..<control.segmentCount {
                    if control.label(forSegment: index) == label
                        || control.image(forSegment: index)?.accessibilityDescription == label {
                        return (control, index)
                    }
                }
            }
            return view.subviews.lazy.compactMap(findSegment).first
        }
        return findSegment(hosting)
    }
    func selectFleetSegment(_ label: String) throws {
        layout()
        let (control, index) = try #require(fleetSegment(label))
        control.selectedSegment = index
        try #require(control.sendAction(control.action, to: control.target))
    }
    func fleetTable(rowCount: Int) -> NSTableView? {
        func findTable(_ view: NSView) -> NSTableView? {
            if let table = view as? NSTableView, !table.isHiddenOrHasHiddenAncestor,
               table.numberOfRows == rowCount { return table }
            return view.subviews.lazy.compactMap(findTable).first
        }
        return findTable(hosting)
    }
    func key(_ code: UInt16, characters: String, modifiers: NSEvent.ModifierFlags = []) throws {
        window.makeKeyAndOrderFront(nil)
        let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero,
            modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, characters: characters,
            charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
        if modifiers.contains(.command) { _ = window.performKeyEquivalent(with: event) }
        else { window.sendEvent(event) }
    }
    func value(_ node: NSObject, _ key: String) -> Any? {
        let alternate = "is" + key.prefix(1).uppercased() + key.dropFirst()
        guard node.responds(to: NSSelectorFromString(key))
            || node.responds(to: NSSelectorFromString(alternate)) else { return nil }
        return node.value(forKey: key)
    }
    private func descendants(_ node: NSObject) -> [NSObject] {
        [node] + (value(node, "accessibilityChildren") as? [NSObject] ?? []).flatMap(descendants)
    }
    var nodes: [NSObject] { descendants(hosting) }
    func label(_ node: NSObject) -> String { value(node, "accessibilityLabel") as? String ?? "" }
    func find(id: String) -> NSObject? { find(id: id, in: nodes) }
    func find(id: String, in candidates: [NSObject]) -> NSObject? {
        candidates.first { value($0, "accessibilityIdentifier") as? String == id
            && $0.responds(to: NSSelectorFromString("accessibilityPerformPress")) }
    }
    func find(label prefix: String) -> NSObject? {
        nodes.first { label($0).hasPrefix(prefix) && $0.responds(to: NSSelectorFromString("accessibilityPerformPress")) }
    }
    @discardableResult func press(_ node: NSObject) -> Bool {
        value(node, "accessibilityPerformPress") as? Bool == true
    }
    func contains(_ text: String) -> Bool {
        nodes.contains { label($0).contains(text)
            || (value($0, "accessibilityValue") as? String ?? "").contains(text) }
    }
    func wait(_ predicate: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        repeat {
            layout()
            guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
            if predicate() { return }
            try await Task.sleep(for: .milliseconds(1))
        } while true
    }
    func scope(_ scope: String) async throws {
        layout()
        press(try #require(find(label: scope == "active" ? "Active" : "All pods")))
        try await wait { self.contains(scope == "active" ? "10 pods" : "50 pods") }
        if scope == "repository" {
            press(try #require(find(label: "fixture/repository-0")))
            try await wait { self.contains("Showing 50 of 100") }
        }
    }
    func selectTab(_ tab: String) async throws {
        layout()
        if destination(tab) { return }
        try #require(press(try #require(find(id: "detail-tab-\(tab)"))),
            "Native tab control must acknowledge its press: \(tab)")
        try await wait { self.destination(tab) }
    }
    func destination(_ tab: String) -> Bool {
        let current = nodes
        guard let node = find(id: "detail-tab-\(tab)", in: current),
              value(node, "accessibilitySelected") as? Bool == true,
              let id = inputs.selectedID else { return false }
        // Work renders a unique summary for the current pod; the legacy
        // heading groups the pod ID under its copy gesture in AppKit.
        if tab != "work", !current.contains(where: { label($0) == id }) { return false }
        let marker: String
        switch tab {
        case "overview": marker = "Recent Activity"
        case "work": marker = "Fixture summary for \(id)"
        case "validation": marker = "Validation passed"
        case "readiness": marker = "Fixture readiness"
        case "evidence": marker = "Proof of Work"
        case "diff": marker = "fixture.txt"
        case "logs": marker = "Fixture event"
        default: return false
        }
        return current.contains { label($0).localizedCaseInsensitiveContains(marker)
            || (value($0, "accessibilityValue") as? String ?? "").localizedCaseInsensitiveContains(marker) }
    }
    func transition(tab: String?, podID: String) async throws -> Double {
        layout()
        let node: NSObject
        if let tab { node = try #require(find(id: "detail-tab-\(tab)")) }
        else { node = try #require(find(label: "Open Fixture pod \(podID)")) }
        let clock = ContinuousClock()
        let start = clock.now
        try #require(press(node), "Native selection control must acknowledge its press")
        try await wait { self.inputs.selectedID == podID && self.destination(tab ?? "overview") }
        let duration = start.duration(to: clock.now).components
        return Double(duration.attoseconds) / 1e15 + Double(duration.seconds) * 1_000
    }
}
