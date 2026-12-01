import AppKit
@testable import AutopodClient
@testable import AutopodDesktop
@testable import AutopodUI
import SwiftUI
import Testing

@MainActor @Suite(.serialized) struct EscalationsPresentationTests {
    @Test(arguments: [CGFloat(660), CGFloat(1500)], [false, true])
    func drillLayout(width: CGFloat, empty: Bool) async throws {
        NSApplication.shared.finishLaunching()
        let enhanced = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
        let previous = NSApplication.shared.accessibilityAttributeValue(enhanced)
        NSApplication.shared.accessibilitySetValue(true, forAttribute: enhanced)
        defer { NSApplication.shared.accessibilitySetValue(previous ?? false, forAttribute: enhanced) }
        let base = try DesktopAnalyticsFixtures.escalations(30)
        let longName = "release-engineering-canary-integration-verification-and-regression-suite"
        let profiles = (1...14).map { i in
            PerProfileEscalation(profile: i == 1 ? longName : "release-variant-\(i)",
                podCount: 20, escalatedCount: 15 - i, rate: Double(15 - i) / 20)
        }
        let ask = base.askHumanTtr
        let response = EscalationsAnalyticsResponse(summary: base.summary,
            askHumanTtr: empty ? AskHumanTtr(buckets: ask.buckets.map { .init(label: $0.label, count: 0) },
                resolvedCount: 0, openCount: 4, maxSeconds: 0) : ask,
            perProfile: empty ? [] : profiles, blockerPatterns: empty ? [] : base.blockerPatterns)
        let workspace = DesktopAnalyticsWorkspace(selected: .constant(.escalations), days: .constant(30),
            isConnected: true, viewHistory: {}, overview: { _ in AnyView(EmptyView()) }, detail: { _, _ in
                AnyView(EscalationsDrillView(load: { _ in response }, onSelectPod: { _ in }))
            })
        let height: CGFloat = 960
        let host = NSHostingView(rootView: workspace.environment(\.desktopRedesign, true)
            .environment(\.colorScheme, .dark).tint(DesktopTheme.accent).frame(width: width, height: height))
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: width, height: height),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.appearance = NSAppearance(named: .darkAqua)
        window.orderFront(nil)
        defer { window.contentView = nil; window.close() }

        func value(_ node: NSObject, _ key: String) -> Any? {
            node.responds(to: NSSelectorFromString(key)) ? node.value(forKey: key) : nil
        }
        func nodes(_ node: NSObject) -> [NSObject] {
            [node] + (value(node, "accessibilityChildren") as? [NSObject] ?? []).flatMap { nodes($0) }
        }
        func find(_ string: String) -> NSObject? {
            nodes(host).first { node in ["accessibilityValue", "accessibilityLabel"].contains {
                value(node, $0) as? String == string
            } }
        }
        func frame(_ string: String) throws -> CGRect {
            let node = try #require(find(string))
            return try #require(value(node, "accessibilityFrame") as? NSValue).rectValue
        }
        func settle() async throws {
            try await Task.sleep(for: .milliseconds(300))
            window.layoutIfNeeded(); host.layoutSubtreeIfNeeded(); host.displayIfNeeded()
        }
        func capture(_ state: String) throws {
            guard let dir = ProcessInfo.processInfo.environment["AUTOPOD_ESCALATIONS_RENDER_DIR"] else { return }
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let png = try #require(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(Int(width))-\(state).png"))
        }
        try await settle()
        let ttr = try frame("ask_human Response Time")
        let blockers = try frame("Top Blocker Patterns")
        let rates = try frame("Per-Profile Escalation Rate")
        #expect(abs(ttr.minX - blockers.minX) < 1)
        if width == 1500 {
            #expect(abs(ttr.midY - rates.midY) < 2)
            #expect(rates.minX > ttr.maxX)
            // Screen coordinates rise upwards. Blockers start right below the chart,
            // not after all fourteen ranking rows.
            #expect((0..<330).contains(ttr.midY - blockers.midY))
        } else {
            #expect(abs(ttr.minX - rates.minX) < 1)
            #expect(ttr.midY > blockers.midY && blockers.midY > rates.midY)
        }
        if empty {
            #expect(find("No terminal pods in last 30 days.") != nil)
            #expect(find("No report_blocker escalations in last 30 days.") != nil)
            #expect(find("0 resolved · 4 open") != nil)
            try capture("empty")
        } else {
            // Even the first profile's name wraps instead of truncating to one line.
            let longRow = try frame(longName)
            let shortRow = try frame("release-variant-2")
            #expect(longRow.height > shortRow.height)
            #expect(find("release-variant-14") != nil)
            try capture("rankings")
            let description = base.blockerPatterns[0].description
            let disclosure = try #require(nodes(host).first {
                value($0, "accessibilityIdentifier") as? String == "escalations-blocker-\(description)"
                    && $0.responds(to: NSSelectorFromString("accessibilityPerformPress"))
            })
            _ = value(disclosure, "accessibilityPerformPress")
            // NSHostingView's cached display can include an in-flight disclosure animation.
            try await Task.sleep(for: .seconds(1))
            try await settle()
            let lastChip = try frame("pod9abc1")
            let overflow = try frame("+ 15 more")
            #expect(lastChip.minY >= overflow.maxY)
            // Accessibility frames use screen coordinates. A window taller than
            // the runner display can have a negative bottom edge.
            let hostBounds = window.convertToScreen(host.convert(host.bounds, to: nil))
            #expect(overflow.minY > hostBounds.minY)
            try capture("expanded")
        }
    }
}
