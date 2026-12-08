import AppKit
import AutopodClient
import Observation
import SwiftUI
import Testing
@testable import AutopodUI

@MainActor @Observable private final class OverviewFixture {
    static let milestone = PhaseProgress(current: 3, total: 3, description: "Reviewing the updated import path.")
    var pod: Pod
    let history: [StoredValidationResponse]
    var events: [AgentEvent]
    let quality: PodQualitySignals
    var openedPreview = false
    var openedTask = false
    var openedDeviations = false

    init(milestones: Bool, validation: Bool) throws {
        let now = Date()
        var pod = MockData.runningWithWebUi
        pod.task = "## Task\nRestore the original import path and cover it with a regression test.\n## Checks\nRun the focused suite."
        pod.plan = nil
        pod.startedAt = now.addingTimeInterval(-4_260)
        pod.branch = "feat/restore-editor-import"
        pod.profileName = "Desktop development"
        pod.diffStats = DiffStats(added: 118, removed: 24, files: 8)
        pod.commitCount = 8
        pod.costUsd = 4.210
        pod.phase = milestones ? Self.milestone : nil
        pod.validationChecks = validation ? ValidationChecks(
            smoke: false, setup: true, build: true, tests: false, lint: true,
            correctionMessage: "Feedback was sent after the test failed."
        ) : nil
        if validation {
            var progress = ValidationProgress.initial(attempt: 2)
            progress.markStarted(.test)
            pod.validationProgress = progress
            let id = pod.id
            let json = """
            [{"id":"result-1","podId":"\(id)","attempt":1,"sequence":1,"cycle":0,
             "result":{"podId":"\(id)","attempt":1,"timestamp":"2026-12-01T17:08:25Z",
               "smoke":{"status":"fail","build":{"status":"pass","output":"","duration":4},
                 "health":{"status":"skip","url":"","duration":0},"pages":[]},
               "overall":"fail","duration":12},"createdAt":"2026-12-01T17:08:25Z"}]
            """
            history = try JSONDecoder().decode([StoredValidationResponse].self, from: Data(json.utf8))
        } else {
            history = []
        }
        let qualityJSON = """
        {"podId":"\(pod.id)","inspectionAvailability":"available","editCount":8,
         "userInterrupts":0,"editChurnCount":0,"tellsCount":0,"prFixAttempts":0,
         "tokens":{"input":90,"output":40,"costUsd":4.210},"grade":"green"}
        """
        quality = try JSONDecoder().decode(PodQualitySignals.self, from: Data(qualityJSON.utf8))
        self.pod = pod
        events = [
            AgentEvent(id: 1, timestamp: now.addingTimeInterval(-96), type: .status, summary: "Agent session ready"),
            AgentEvent(id: 2, timestamp: now.addingTimeInterval(-65), type: .status, summary: "Agent turn started"),
            AgentEvent(id: 3, timestamp: now.addingTimeInterval(-41), type: .fileChange, summary: "Modified ImportController.swift"),
            AgentEvent(id: 4, timestamp: now.addingTimeInterval(-19), type: .status, summary: "Unit test update reported"),
            AgentEvent(id: 5, timestamp: now.addingTimeInterval(-8), type: .fileChange,
                       summary: "Restored the original import path and updated the regression test.",
                       detail: "The complete event payload is available in this sheet.")
        ]
    }

    var view: some View {
        var actions = PodActions.preview
        actions.openLiveApp = { [weak self] _ in self?.openedPreview = true }
        let history = history, quality = quality
        return OverviewTab(pod: pod, events: events, actions: actions,
                           loadQuality: { _ in quality },
                           onOpenDeviations: { [weak self] in self?.openedDeviations = true },
                           onOpenTask: { [weak self] in self?.openedTask = true },
                           loadValidationHistory: { _ in history })
    }
}

@Suite(.serialized) @MainActor struct OverviewCheckSummaryTests {
    struct Scenario: Sendable {
        let name: String
        let milestones: Bool
        let validation: Bool

        static let all = [
            Scenario(name: "full", milestones: true, validation: true),
            Scenario(name: "nomile", milestones: false, validation: true),
            Scenario(name: "noval", milestones: true, validation: false),
            Scenario(name: "empty", milestones: false, validation: false)
        ]
    }

    struct Viewport: Sendable {
        let name: String
        let paneWidth: Double
        let paneHeight: Double

        // Full viewport minus the reference selector, header, tabs, and
        // comparison footer. The wide compact reference reclaims header space.
        static let all = [
            Viewport(name: "1000x1050", paneWidth: 998, paneHeight: 817),
            Viewport(name: "1100x768", paneWidth: 1058, paneHeight: 532),
            Viewport(name: "390x740", paneWidth: 388, paneHeight: 552)
        ]
    }

    @Test(arguments: Scenario.all, Viewport.all)
    func referenceMatrix(scenario: Scenario, viewport: Viewport) async throws {
        let fixture = try OverviewFixture(milestones: scenario.milestones, validation: scenario.validation)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: viewport.paneWidth, height: viewport.paneHeight)
        defer { host.close() }
        try await host.wait { host.has("overview-latest-change") }
        let compact = viewport.name == "390x740" || (viewport.name == "1100x768" && scenario.validation)
        #expect(host.has("overview-panel-position") == compact)
        #expect(host.containsText(scenario.milestones ? "Milestone 3 / 3" : "No milestones reported"))
        #expect(host.has("overview-milestone-plan") == scenario.milestones)
        #expect(host.containsText("Restore the original import path and cover it"))
        #expect(!host.has("overview-check-status"))

        let latestChange = try #require(host.accessibilityFrame("overview-latest-change"))
        let taskBrief = try #require(host.accessibilityFrame("overview-task-brief"))
        if viewport.paneWidth > 700 { #expect(taskBrief.maxX < latestChange.minX) }
        else { #expect(taskBrief.minY > latestChange.maxY) }
        fixture.pod.phase = scenario.milestones ? nil : OverviewFixture.milestone
        try await host.wait { host.containsText(scenario.milestones ? "No milestones reported" : "Milestone 3 / 3") }
        #expect(host.accessibilityFrame("overview-latest-change") == latestChange)
        #expect(host.accessibilityFrame("overview-task-brief") == taskBrief)
        #expect(host.has("overview-panel-position") == compact)
        fixture.pod.phase = scenario.milestones ? OverviewFixture.milestone : nil
        try await host.wait { host.containsText(scenario.milestones ? "Milestone 3 / 3" : "No milestones reported") }

        let prefix = "\(viewport.name)-\(scenario.name)"
        func capture(_ suffix: String) throws {
            try host.capture("\(prefix)-\(suffix)", outputDirectory: ProcessInfo.processInfo.environment["AUTOPOD_OVERVIEW_RENDER_DIR"])
        }

        if compact {
            let count = scenario.validation ? 4 : 3
            #expect(host.containsText("Run summary · 1 of \(count)"))
            #expect(!host.enabled("overview-previous"))
            try capture("1-run-summary")
            try host.press("overview-next")
            try await host.wait { host.containsText("Details · 2 of \(count)") && host.containsText("Green") }
            #expect(host.containsText("8 commits"))
            #expect(host.containsText("Start preview"))
            try capture("2-details")
            fixture.pod.phase = scenario.milestones ? nil : OverviewFixture.milestone
            #expect(host.containsText("Details · 2 of \(count)"))
            try host.press("overview-next")
            try await host.wait { host.containsText("Activity · 3 of \(count)") }
            #expect(host.containsText("Recent activity"))
            try capture("3-activity")
            if scenario.validation {
                try host.press("overview-next")
                try await host.wait { host.containsText("Validation · 4 of 4") && host.containsText("Attempt 1") }
                #expect(host.containsText("Failed"))
                #expect(!host.containsText("Attempt 2 in progress"))
                try capture("4-validation")
            }
            #expect(!host.enabled("overview-next"))
            try host.press("overview-previous")
            try await host.wait { host.containsText(scenario.validation ? "Activity · 3 of 4" : "Details · 2 of 3") }
        } else {
            if scenario.validation {
                try await host.wait { host.containsText("Attempt 1") }
                #expect(host.containsText("Failed"))
            } else {
                #expect(!host.containsText("Validation detail"))
            }
            try await host.wait { host.containsText("Recent activity") && host.containsText("Green") }
            #expect(host.containsText("8 commits"))
            try capture("1-overview")
        }
    }

    @Test(arguments: [388.0, 850.0])
    func detailsKeepLongValuesAndActionsInBothLayouts(width: Double) async throws {
        let fixture = try OverviewFixture(milestones: true, validation: false)
        let profileID = "agent-pods-local"
        let profile = "Agent Pods - local first slice and integration checks"
        let branch = "fix/home-route-logs-and-create-conflict-diagnostics"
        fixture.pod.profileDisplay = .init(id: profileID, name: profile, state: "active")
        fixture.pod.branch = branch
        fixture.pod.hasWebUi = false
        fixture.pod.fleetDisplay = .init(repository: .init(kind: "empty"), activeTime: .init(elapsedMs: 1_260_000))
        fixture.pod.costUsd = 0
        fixture.pod.diffStats = nil
        fixture.pod.taskSummary = nil
        var openedProfile: String?
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture)
            .environment(\.desktopOpenProfile, { openedProfile = $0 }), width: width, height: 820)
        defer { host.close() }
        if width < 700 {
            try await host.wait { host.enabled("overview-next") }
            try host.press("overview-next")
        }
        try await host.wait { host.has("pod-open-profile") && host.containsText("Green") }
        #expect(host.containsText(profile))
        #expect(host.containsText(branch))
        #expect(host.containsText("Not reported"))
        #expect(host.containsText("Active time"))
        #expect(host.containsText("21m"))
        #expect(host.containsText("$0.000"))
        #expect(host.containsText("Process grade"))
        try host.capture("details-metadata-\(Int(width))", outputDirectory: ProcessInfo.processInfo.environment["AUTOPOD_OVERVIEW_RENDER_DIR"])
        try host.press("pod-open-profile")
        #expect(openedProfile == profileID)

        fixture.pod.diffStats = DiffStats(added: 118, removed: 24, files: 8)
        fixture.pod.taskSummary = TaskSummary(actualSummary: "Updated diagnostics", deviations: [
            DeviationItem(step: "Test", planned: "Run the smoke suite", actual: "Ran focused tests", reason: "Local fixture")
        ])
        try await host.wait { host.containsText("8 files · +118 / −24") && host.containsText("View 1 deviations") }
        #expect(!host.containsText("Not reported"))
        try host.pressLabel("View 1 deviations")
        #expect(fixture.openedDeviations)
    }

    @Test func wideDetailsRowsSpreadOutAndMetricsStayAtTheBottomAsActivityGrows() async throws {
        let fixture = try OverviewFixture(milestones: true, validation: false)
        fixture.pod.hasWebUi = false
        fixture.events = Array(fixture.events.prefix(1))
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 850, height: 820)
        defer { host.close() }
        try await host.wait { host.has("overview-event-1") && host.containsText("Green") }
        func detailRowSpan() throws -> CGFloat {
            let profile = try #require(host.accessibilityFrame("overview-detail-profile"))
            let deviations = try #require(host.accessibilityFrame("overview-detail-deviations"))
            return profile.midY - deviations.midY
        }
        let rowSpanBefore = try detailRowSpan()
        let metricsBefore = try #require(host.accessibilityFrame("overview-active-time"))
        let commitsBefore = try #require(host.accessibilityFrame("overview-commits"))
        let renders = ProcessInfo.processInfo.environment["AUTOPOD_OVERVIEW_RENDER_DIR"]
        try host.capture("wide-cards-short-activity", outputDirectory: renders)

        let now = Date()
        fixture.events = (10...14).map { id in
            AgentEvent(id: id, timestamp: now.addingTimeInterval(Double(-id)), type: .fileChange,
                       summary: "Modified Sources/AutopodUI/Views/Detail/OverviewCheckSummaryForLongActivityRows\(id).swift")
        }
        try await host.wait { host.has("overview-event-14") }
        let metricsAfter = try #require(host.accessibilityFrame("overview-active-time"))
        let commitsAfter = try #require(host.accessibilityFrame("overview-commits"))
        #expect(commitsAfter.minY < commitsBefore.minY)
        #expect(try detailRowSpan() > rowSpanBefore)
        #expect(abs((metricsAfter.minY - commitsAfter.maxY) - (metricsBefore.minY - commitsBefore.maxY)) < 1)
        try host.capture("wide-cards-tall-activity", outputDirectory: renders)
    }

    @Test func loadingValidationDoesNotMoveCommitsInFullOverview() async throws {
        let fixture = try OverviewFixture(milestones: false, validation: false)
        let validated = try OverviewFixture(milestones: true, validation: true)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 740, height: 900)
        defer { host.close() }
        try await host.wait { host.has("overview-commits") && host.containsText("Green") }
        let before = try #require(host.accessibilityFrame("overview-commits"))
        fixture.pod.validationChecks = validated.pod.validationChecks
        fixture.pod.phase = validated.pod.phase
        try await host.wait { host.containsText("Validation detail") }
        #expect(host.accessibilityFrame("overview-commits") == before)
    }

    @Test func recentActivityUsesEventTimeAndBreaksTiesByStreamOrder() {
        let start = Date(timeIntervalSince1970: 100_000)
        let events: [AgentEvent] = [1, 2, 3, 4, 5, 5, 0].enumerated().map { index, seconds in
            AgentEvent(id: index + 1, timestamp: start.addingTimeInterval(Double(seconds)),
                       type: .status, summary: "Event \(index + 1)")
        }
        let noise = AgentEvent(id: 8, timestamp: start.addingTimeInterval(6), type: .toolResult, summary: "Result")
        #expect(OverviewActivity.recentEvents(events + [noise]).map(\.id) == [6, 5, 4, 3, 2])
    }

    @Test func activityAgesUseCompactElapsedUnits() {
        let now = Date(timeIntervalSince1970: 100_000)
        let cases: [(TimeInterval, String)] = [
            (-2, "0s"), (0, "0s"), (1, "1s"), (59.9, "59s"), (60, "1m"),
            (360, "6m"), (3_599, "59m"), (3_600, "1h"), (86_399, "23h"), (86_400, "1d"),
        ]
        for (elapsed, label) in cases {
            #expect(OverviewActivity.age(since: now.addingTimeInterval(-elapsed), now: now) == label)
        }
    }

    @Test func compactPreviewAndLongActivityRemainActionable() async throws {
        let fixture = try OverviewFixture(milestones: true, validation: false)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 388, height: 552)
        defer { host.close() }
        try await host.wait { host.enabled("overview-next") }
        try host.press("overview-next")
        try await host.wait { host.containsText("Start preview") }
        try host.press("overview-preview")
        try await host.wait { fixture.openedPreview }
        try host.press("overview-next")
        try await host.wait { host.has("overview-event-5") }
        #expect(host.containsText("Newest first"))
        let newest = try #require(host.accessibilityFrame("overview-event-5"))
        let oldest = try #require(host.accessibilityFrame("overview-event-1"))
        #expect(newest.minY > oldest.maxY)
        let event = try #require(fixture.events.last)
        let timestamp = event.timestamp.formatted(date: .abbreviated, time: .standard)
        #expect(!host.containsText(timestamp))
        try host.press("overview-event-5")
        try await host.wait {
            guard let content = host.window.attachedSheet?.contentView else { return false }
            return host.containsText("The complete event payload", in: content)
                && host.containsText(timestamp, in: content)
        }
    }

    @Test func veryShortPaneOffersTheWholePanelInASheet() async throws {
        let fixture = try OverviewFixture(milestones: false, validation: false)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 388, height: 150)
        defer { host.close() }
        try await host.wait { host.has("overview-open-panel") && host.enabled("overview-next") }
        try host.press("overview-next")
        try await host.wait { host.containsText("Details · 2 of 3") && host.has("overview-open-panel") }
        try host.press("overview-open-panel")
        try await host.wait {
            guard let content = host.window.attachedSheet?.contentView else { return false }
            return !host.matches("overview-preview", in: content).isEmpty
        }
    }

    @Test func taskBriefCanOpenFromExpandedSummary() async throws {
        let fixture = try OverviewFixture(milestones: false, validation: false)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 388, height: 150)
        defer { host.close() }
        try await host.wait { host.has("overview-open-panel") }
        try host.press("overview-open-panel")
        try await host.wait {
            guard let content = host.window.attachedSheet?.contentView else { return false }
            return !host.matches("overview-task-brief", in: content).isEmpty
        }
        let content = try #require(host.window.attachedSheet?.contentView)
        try host.press("overview-task-brief", in: content)
        try await host.wait { fixture.openedTask && host.window.attachedSheet == nil }
    }

    @Test func taskBriefUpdatesWhenSamePodReceivesPlan() async throws {
        let fixture = try OverviewFixture(milestones: false, validation: false)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 800, height: 900)
        defer { host.close() }
        try await host.wait { host.containsText("Restore the original import path and cover it") }
        fixture.pod.plan = SessionPlan(summary: "Restore the previous editor workflow.", steps: ["Inspect"])
        try await host.wait { host.containsText("Restore the previous editor workflow.") }
        #expect(!host.containsText("Restore the original import path and cover it"))
    }

    @Test(arguments: [true, false])
    func activeTimeSurvivesReprovisioning(redesign: Bool) async throws {
        let fixture = try OverviewFixture(milestones: false, validation: false)
        func setActiveTime(_ time: PodActiveTimeResponse?) {
            fixture.pod.fleetDisplay = .init(repository: .init(kind: "empty"), activeTime: time)
        }
        setActiveTime(.init(elapsedMs: 3_000_000))
        fixture.pod.status = .provisioning
        fixture.pod.startedAt = .now  // The new provisioning attempt resets this timestamp.
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 1150, height: 950, redesign: redesign)
        defer { host.close() }
        try await host.wait { host.containsText("Active time") && host.containsText("50m") }
        #expect(!host.containsText("Duration"))

        fixture.pod.status = .running
        let since = Date.now.addingTimeInterval(-150).ISO8601Format()
        setActiveTime(.init(elapsedMs: 3_000_000, activeSince: since))
        try await host.wait { host.containsText("52m") }

        fixture.pod.status = .paused
        setActiveTime(.init(elapsedMs: 3_180_000))
        try await host.wait { host.containsText("53m") }
        #expect(!host.containsText("52m"))

        setActiveTime(nil)
        try await host.wait { host.containsText("Not recorded") }
        #expect(!host.containsText("53m"))
    }

    @Test(arguments: [388.0, 850.0])
    func milestoneOpensPlanAndKeepsTheReportedPhaseSeparate(width: Double) async throws {
        let fixture = try OverviewFixture(milestones: true, validation: false)
        fixture.pod.plan = SessionPlan(
            summary: "**Restore editor imports.**\n\nValidate both entry points.",
            steps: ["Inspect `ImportController.swift`.", "Bring the original path back.", "Exercise the regression suite."]
        )
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: width, height: 750)
        defer { host.close() }
        try await host.wait { host.enabled("overview-milestone-plan") }
        let milestone = try #require(host.accessibilityFrame("overview-milestone-plan"))
        #expect(milestone.width > 180)  // The button includes the progress rail, not just its label.
        try host.press("overview-milestone-plan")
        try await host.wait { milestonePopover(in: host) != nil }
        let popover = try #require(milestonePopover(in: host))
        #expect(host.window.attachedSheet == nil)
        #expect(host.containsText("Reported milestone", in: popover))
        #expect(host.containsText(OverviewFixture.milestone.description, in: popover))
        #expect(host.containsText("Restore editor imports.", in: popover))
        #expect(!host.containsText("**Restore editor imports.**", in: popover))
        #expect(host.containsText("ImportController.swift", in: popover))
        #expect(host.containsText("Exercise the regression suite.", in: popover))
        #expect(host.accessibilityFrame("overview-milestone-plan") == milestone)
        if width == 850, let dir = ProcessInfo.processInfo.environment["AUTOPOD_OVERVIEW_RENDER_DIR"] {
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            let bitmap = try #require(popover.bitmapImageRepForCachingDisplay(in: popover.bounds))
            popover.cacheDisplay(in: popover.bounds, to: bitmap)
            try #require(bitmap.representation(using: .png, properties: [:]))
                .write(to: URL(fileURLWithPath: "\(dir)/milestone-plan.png"))
        }
        try host.press("overview-close-milestone-plan", in: popover)
        try await host.wait { milestonePopover(in: host) == nil }
    }

    @Test func milestonePreviewUpdatesWhenTheSamePodReportsAPlan() async throws {
        let fixture = try OverviewFixture(milestones: true, validation: false)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 850, height: 750)
        defer { host.close() }
        try await host.wait { host.enabled("overview-milestone-plan") }
        try host.press("overview-milestone-plan")
        try await host.wait {
            milestonePopover(in: host).map { host.containsText("No plan reported yet.", in: $0) } ?? false
        }
        fixture.pod.plan = SessionPlan(summary: "", steps: ["Publish the local proof."])
        try await host.wait {
            milestonePopover(in: host).map { host.containsText("Publish the local proof.", in: $0) } ?? false
        }

        var otherPod = MockData.running
        #expect(otherPod.id != fixture.pod.id)
        otherPod.phase = OverviewFixture.milestone
        otherPod.plan = nil
        fixture.pod = otherPod
        try await host.wait { milestonePopover(in: host) == nil && host.enabled("overview-milestone-plan") }
        try host.press("overview-milestone-plan")
        try await host.wait {
            milestonePopover(in: host).map { host.containsText("No plan reported yet.", in: $0) } ?? false
        }
        fixture.pod.phase = nil
        try await host.wait { milestonePopover(in: host) == nil && host.containsText("No milestones reported") }
        #expect(!host.has("overview-milestone-plan"))
    }

    @Test func longMilestonePlanScrollsInABoundedPopoverFromTheExpandedSummary() async throws {
        let fixture = try OverviewFixture(milestones: true, validation: false)
        fixture.pod.plan = SessionPlan(summary: "", steps: (1...30).map { "Plan step \($0)" })
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 388, height: 150)
        defer { host.close() }
        try await host.wait { host.has("overview-open-panel") }
        try host.press("overview-open-panel")
        try await host.wait {
            guard let sheet = host.window.attachedSheet?.contentView else { return false }
            return !host.matches("overview-milestone-plan", in: sheet).isEmpty
        }
        let sheet = try #require(host.window.attachedSheet)
        let content = try #require(sheet.contentView)
        try host.press("overview-milestone-plan", in: content)
        try await host.wait { milestonePopover(in: host, attachedTo: sheet) != nil }
        let popover = try #require(milestonePopover(in: host, attachedTo: sheet))
        func scrollViews(in view: NSView) -> [NSScrollView] {
            (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap { scrollViews(in: $0) }
        }
        #expect(scrollViews(in: popover).contains {
            $0.contentSize.height <= 340 && ($0.documentView?.frame.height ?? 0) > $0.contentSize.height
        })
        try host.press("overview-close-milestone-plan", in: popover)
        try await host.wait { milestonePopover(in: host, attachedTo: sheet) == nil }
    }

    private func milestonePopover(in host: LaunchComposerHost, attachedTo window: NSWindow? = nil) -> NSView? {
        (window ?? host.window).childWindows?.compactMap(\.contentView).first {
            !host.matches("overview-close-milestone-plan", in: $0).isEmpty
        }
    }

    @Test func failingFactsStayInLowerValidationDetailWithoutStoredHistory() async throws {
        let fixture = try OverviewFixture(milestones: false, validation: false)
        fixture.pod.validationChecks = ValidationChecks(smoke: true, factValidation: false)
        let host = LaunchComposerHost(OverviewFixtureView(fixture: fixture), width: 850, height: 900)
        defer { host.close() }
        try await host.wait { host.containsText("Validation detail") && host.containsText("Facts") }
        #expect(host.containsText("Failed"))
        #expect(host.containsText("Passed"))
    }
}

@MainActor private struct OverviewFixtureView: View {
    let fixture: OverviewFixture
    var body: some View { fixture.view }
}
