import AppKit
import Testing
@testable import AutopodUI

@Suite(.serialized) @MainActor struct LogStreamViewTests {
    @Test func activitySearchAndFilterKeepOutputWithTheCallUntilRawIsEnabled() async throws {
        let events = try [
            logTool(11, "Bash", #"{"call_id":"item_225","command":"git status"}"#),
            logTool(12, "Bash", #"{"call_id":"item_225"}"#, output: "Distinct result content"),
        ]
        let host = LaunchComposerHost(LogStreamView(events: events, sessionBranch: "fixture"), width: 900)
        defer { host.close() }
        try await host.wait { host.containsText("1 events") && host.has("log-event-11") }
        try host.pressLabel("Git")
        try host.editField(placeholder: "Filter logs…", text: "Distinct result")
        try await host.wait { host.has("log-event-11") && !host.has("log-event-12") }
        try host.press("log-event-11")
        try await host.wait { host.containsText("Distinct result content") && host.containsText("Result event 12") }
        try host.pressLabel("Raw events")
        try await host.wait { host.has("log-event-12") && !host.has("log-event-11") }
        try host.press("log-event-12")
        try await host.wait { host.containsText("Event ID: 12") && host.containsText("item_225") }
    }

    @Test func startsAtNewestEventAndRetainsSearchFilteringAndExpansion() async throws {
        var events = DesktopPerformanceFixtures.events
        events[299] = AgentEvent(id: 300, timestamp: DesktopPerformanceFixtures.date,
            type: .status, summary: "Newest fixture event 299", detail: "Expanded newest event detail")
        let host = LaunchComposerHost(LogStreamView(events: events, sessionBranch: "fixture"), width: 1_200)
        defer { host.close() }
        func value(_ node: NSObject, _ key: String) -> Any? {
            guard node.responds(to: NSSelectorFromString(key)) else { return nil }
            return node.value(forKey: key)
        }
        func newest() -> NSObject? {
            host.nodes.first {
                (value($0, "accessibilityLabel") as? String ?? "").contains("Newest fixture event 299")
                    && $0.responds(to: NSSelectorFromString("accessibilityPerformPress"))
            }
        }
        try await host.wait { newest() != nil }
        let row = try #require(newest())
        #expect((value(row, "accessibilityLabel") as? String ?? "").contains(events[299].timeString))
        let frame = try #require(value(row, "accessibilityFrame") as? NSValue).rectValue
        #expect(frame.height > 0 && host.window.frame.intersects(frame), "Newest row must start inside the visible window")
        try host.pressLabel(try #require(value(row, "accessibilityLabel") as? String))
        try await host.wait { host.containsText("Expanded newest event detail") }
        try host.editField(placeholder: "Filter logs…", text: "299")
        try await host.wait { host.containsText("1 events") }
        try host.pressLabel("Tool")
        try await host.wait { host.containsText("No matching events") && host.containsText("0 events") }
        try host.pressLabel("Tool")
        try await host.wait { newest() != nil && host.containsText("1 events") }
    }
}
