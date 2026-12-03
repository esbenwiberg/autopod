import AppKit
import SwiftUI
import Testing
@testable import AutopodUI

@Suite(.serialized) @MainActor struct OverviewRunDetailsTests {
    private static let reason = String(repeating: "The validation attempt stopped before checks ran. ", count: 36)

    private static func mixedPod() -> Pod {
        var pod = MockData.failed
        pod.completionPolicy = "accept-findings"
        pod.taskSummary = TaskSummary(actualSummary: "Recorded native qualification findings", deviations: [])
        pod.failureClosedAt = "2026-12-03T11:00:00Z"
        pod.failureDetail = .init(podID: pod.id, updatedAt: pod.updatedAt, status: pod.status, reason: reason)
        pod.artifactsPath = "/daemon/artifacts/mixed"
        func finding(_ title: String, _ severity: ReadinessSeverity) -> ReadinessFinding {
            .init(id: title, area: .validation, severity: severity, title: title, detail: title, sourceRefs: [])
        }
        pod.readinessReview = .init(status: .notAvailable, summary: "Review recovery", computedAt: pod.updatedAt,
            areas: [], findings: [finding("Runner compatibility", .warning), finding("Pod recovery unresolved", .error),
                                  finding("Additional checks", .warning), finding("Note only", .info)])
        return pod
    }

    private func inventory(_ pod: Pod, directQuestion: Bool = false, recovery: Bool = true) -> OverviewRunDetails {
        .init(pod: pod, hasDirectQuestion: directQuestion, hasRecoveryAction: recovery, hasFamily: false, hasMemory: false)
    }

    @Test func composedInventoryHasStableOrderAndNoStatusOnlyTemplate() {
        let details = inventory(Self.mixedPod())
        #expect(details.sections == [.failure, .readiness, .research, .artifacts, .recordedReason])
        #expect(details.subtitle == "Recovery options · Closed as failed · 3 readiness findings")
        #expect(details.findings.map(\.title) == ["Pod recovery unresolved", "Runner compatibility", "Additional checks"])
        #expect(inventory(Self.mixedPod(), recovery: false).subtitle.hasPrefix("Closed as failed"))
        #expect(inventory(MockData.running).sections.isEmpty)

        var question = MockData.awaitingInput
        question.artifactsPath = nil
        #expect(inventory(question, directQuestion: true).sections.isEmpty)
        #expect(inventory(question).sections == [.input])
        question.artifactsPath = "/daemon/artifacts/question"
        #expect(inventory(question, directQuestion: true).sections == [.artifacts])
    }

    @Test(arguments: [420.0, 960.0]) func mixedSheetShowsIndependentSectionsAndHandsOffRecovery(width: Double) async throws {
        var recoveryCalls = 0
        let host = LaunchComposerHost(OverviewTab(pod: Self.mixedPod(), events: [],
            onReviewRecovery: { recoveryCalls += 1 }), width: width, height: 680)
        defer { host.close() }
        try await host.wait { host.has("overview-actions") }
        #expect(host.containsText("Run details"))
        if width < 700 {
            try host.press("overview-next")
            try await host.wait { host.containsText("Details · 2 of") }
            #expect(host.has("overview-actions"))
        }
        try host.press("overview-actions")
        try await host.wait {
            host.window.attachedSheet?.contentView.map { host.containsText("Pod recovery unresolved", in: $0) } == true
        }
        let sheet = try #require(host.window.attachedSheet?.contentView)
        #expect(host.containsText("Run details", in: sheet))
        #expect(host.containsText("Closed as failed", in: sheet))
        #expect(host.containsText("Runner compatibility", in: sheet))
        #expect(host.containsText("+1 more in Readiness", in: sheet))
        #expect(host.containsText("Research findings", in: sheet))
        #expect(!host.matches("overview-run-details-artifacts", in: sheet).isEmpty)
        #expect(!host.matches("overview-run-details-reason", in: sheet).isEmpty)
        #expect(!host.containsText(Self.reason, in: sheet))
        #expect(recoveryCalls == 0)
        try host.press("overview-run-details-recovery", in: sheet)
        try await host.wait { host.window.attachedSheet == nil && recoveryCalls == 1 }
    }

    @Test func artifactOnlySheetIsCompactAndOpensEvidence() async throws {
        var pod = MockData.running
        pod.artifactsPath = "/daemon/artifacts/example"
        var destinations: [EvidenceSection] = []
        let host = LaunchComposerHost(OverviewTab(pod: pod, events: [], onOpenProof: { destinations.append($0) }), width: 800)
        defer { host.close() }
        try await host.wait { host.has("overview-actions") }
        try host.press("overview-actions")
        try await host.wait { host.window.attachedSheet != nil }
        let window = try #require(host.window.attachedSheet)
        let sheet = try #require(window.contentView)
        try await host.wait { !host.matches("overview-run-details-artifacts", in: sheet).isEmpty }
        #expect(window.frame.height < 270)
        #expect(!host.containsText("Reveal in Finder", in: sheet))
        try host.press("overview-run-details-artifacts", in: sheet)
        try await host.wait { host.window.attachedSheet == nil }
        #expect(destinations == [.artifacts])
    }
}
