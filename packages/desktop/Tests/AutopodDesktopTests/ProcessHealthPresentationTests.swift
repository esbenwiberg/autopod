import AppKit
import AutopodClient
@testable import AutopodDesktop
@testable import AutopodUI
import SwiftUI
import Testing

@Suite @MainActor struct ProcessHealthPresentationTests {
    @Test func currentCoverageIncludesDifferentRuntimeProfiles() throws {
        let response = try DesktopAnalyticsFixtures.quality(30)
        #expect(response.coverageHeadline == "45 of 65 eligible pods have comparable scores")
        let coverage = try #require(response.coverage)
        let claude = try #require(coverage.byRuntime.first { $0.runtime == "claude" }).counts
        let codex = try #require(coverage.byRuntime.first { $0.runtime == "codex" }).counts
        let claudeCounts = [claude.eligible, claude.scored, claude.unrecorded, claude.legacy, claude.unavailable]
        let codexCounts = [codex.eligible, codex.scored, codex.unrecorded, codex.legacy, codex.unavailable]
        #expect(claudeCounts == [48, 45, 2, 1, 0])
        #expect(codexCounts == [17, 0, 2, 11, 4])
        #expect(codex.unavailableReasons.first?.reason == "unresolved_write")
    }

    @Test func olderPayloadDoesNotInventDenominator() throws {
        let response = try olderPayload()
        #expect(response.coverageHeadline == "6 comparable score rows · 251 unavailable")
        #expect(response.coverage == nil)
    }

    // Reconstruct the reference counts with six fictional pod IDs, never live daemon data.
    private func olderPayload() throws -> QualityAnalyticsResponse {
        let sample = try DesktopAnalyticsFixtures.quality(30).scores[0]
        let template = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(sample)) as? [String: Any])
        let scores = (1...6).map { index in
            var row = template
            row["podId"] = "fixture-0000000\(index)"
            row["score"] = index == 6 ? 95 : 100
            row["userInterrupts"] = index == 6 ? 1 : 0
            row["editChurnCount"] = 0
            return row
        }
        let payload: [String: Any] = [
            "summary": ["algorithmVersion": 3, "totalPodsScored": 6, "unavailableRows": 251, "legacyRowsExcluded": 0, "avgScore": 99.17, "greenCount": 6, "yellowCount": 0, "redCount": 0, "deltaVsPrior": ["direction": "flat", "value": 0]] as [String: Any],
            "distribution": (0..<10).map { i in ["bucket": "\(10*i)-\(i == 9 ? 100 : 10*i+9)", "count": i == 9 ? 6 : 0] as [String: Any] },
            "sparkline": [], "scores": scores,
            "reasons": ["lowReadEditRatio": 0, "editsWithoutPriorRead": 0, "userInterrupts": 1, "validationFailed": 0, "prFixAttempts": 0, "editChurn": 0, "tells": 0]
        ]
        return try JSONDecoder().decode(QualityAnalyticsResponse.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["AUTOPOD_PROCESS_HEALTH_RENDER_DIR"] != nil))
    func captureNativeFixturesWhenRequested() async throws {
        let directory = try #require(ProcessInfo.processInfo.environment["AUTOPOD_PROCESS_HEALTH_RENDER_DIR"])
        NSApplication.shared.finishLaunching()
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        for (name, fixture) in [("current", try DesktopAnalyticsFixtures.quality(30)), ("older", try olderPayload())] {
            for width in [680.0, 1320.0] {
                let height = 1100.0
                let view = QualityDrillView(load: { _ in fixture }, onSelectPod: nil)
                    .environment(\.desktopAnalyticsWindow, 30).environment(\.desktopRedesign, true)
                    .environment(\.colorScheme, .dark).frame(width: width, height: height)
                let host = NSHostingView(rootView: view)
                let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height), styleMask: [.titled], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = host
                defer { window.contentView = nil; window.close() }
                host.appearance = NSAppearance(named: .darkAqua)
                window.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(350))
                host.layoutSubtreeIfNeeded()
                let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                let url = URL(fileURLWithPath: directory).appendingPathComponent("\(name)-\(Int(width)).png")
                try #require(bitmap.representation(using: .png, properties: [:])).write(to: url)
            }
        }
    }
}
