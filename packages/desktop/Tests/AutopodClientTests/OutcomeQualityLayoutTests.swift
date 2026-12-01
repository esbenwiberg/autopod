import AppKit
import SwiftUI
import Testing
@testable import AutopodClient
@testable import AutopodDesktop
@testable import AutopodUI

@MainActor @Suite(.serialized) struct OutcomeQualityLayoutTests {
    @Test func legacyNoteTakesOnlyOneLine() {
        let note = NSHostingView(rootView: QualityImpactSectionView(impact: nil)
            .environment(\.desktopRedesign, true).frame(width: 440))
        #expect(note.fittingSize.height > 0)
        #expect(note.fittingSize.height < 24)
    }

    @Test(arguments: [CGFloat(600), CGFloat(1280)], [false, true])
    func matrixScrollsOnlyWhenItCannotFit(width: CGFloat, legacy: Bool) throws {
        let fixture = try DesktopAnalyticsFixtures.reliability(30)
        // Older daemons omit impact. Retain the same pod/stage samples for comparison.
        let response = legacy ? ReliabilityAnalyticsResponse(firstPassRate: fixture.firstPassRate,
            firstPassRateSparkline: fixture.firstPassRateSparkline, firstPassRateDelta: fixture.firstPassRateDelta,
            funnel: fixture.funnel, stageFailures: fixture.stageFailures, profileHeatmap: fixture.profileHeatmap,
            summary: fixture.summary, qualityImpact: nil) : fixture
        let content = ReliabilityDetailContent(data: response, onSelectPod: nil)
            .padding(24).background(DesktopAnalyticsBackground())
            .environment(\.desktopRedesign, true).environment(\.colorScheme, .dark)
            .frame(width: width).fixedSize(horizontal: false, vertical: true)
        let host = NSHostingView(rootView: content)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.appearance = NSAppearance(named: .darkAqua)
        window.layoutIfNeeded(); host.layoutSubtreeIfNeeded(); host.displayIfNeeded()
        let overflow = scrollViews(host).contains { ($0.documentView?.frame.width ?? 0) > $0.contentSize.width + 1 }
        #expect(overflow == (width == 600))
        if let directory = ProcessInfo.processInfo.environment["AUTOPOD_OUTCOME_RENDER_DIR"] {
            try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let png = try #require(bitmap.representation(using: .png, properties: [:]))
            let name = "\(legacy ? "legacy" : "current")-\(Int(host.bounds.width))x\(Int(host.bounds.height)).png"
            try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent(name))
        }
    }

    private func scrollViews(_ view: NSView) -> [NSScrollView] {
        (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap { scrollViews($0) }
    }
}
