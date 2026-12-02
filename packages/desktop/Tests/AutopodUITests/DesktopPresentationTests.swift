import Foundation
import AutopodClient
import Testing
@testable import AutopodUI

private func presentationPod(_ id: String, status: PodStatus = .complete,
                             snapshot: Profile? = nil, age: Double = 60) -> Pod {
    Pod(id: id, status: status, branch: "work/\(id)", profileName: "backend",
        model: "test", startedAt: Date().addingTimeInterval(-age),
        updatedAt: Date().addingTimeInterval(-age), profileSnapshot: snapshot)
}

@Test func repositoryDisplayStripsCredentialsAndTransportDetails() {
    let https = DesktopRepository(url: "https://secret-user:secret-token@github.com/acme/api.git?token=hidden#fragment")
    let ssh = DesktopRepository(url: "git@github.com:acme/api.git")
    #expect(https?.label == "acme/api")
    #expect(https?.id == ssh?.id)
    #expect(DesktopRepository(url: "/Users/private/checkouts/api") == nil)
    #expect(DesktopRepository(url: "https://github.com") == nil)
}

@Test func capturedRepositoryWinsOverEditedProfile() {
    let captured = Profile(name: "backend", repoUrl: "https://github.com/acme/original.git")
    let edited = Profile(name: "backend", repoUrl: "https://github.com/acme/different.git")
    let pod = presentationPod("captured", snapshot: captured)
    #expect(DesktopRepository.resolve(pod, profiles: [edited])?.label == "acme/original")
    #expect(DesktopRepository.resolve(pod, profiles: [edited])?.isSnapshot == true)
    let legacy = presentationPod("legacy")
    #expect(DesktopRepository.resolve(legacy, profiles: [edited])?.isSnapshot == false)
    #expect(DesktopRepository.resolve(legacy, profiles: []) == nil)
}

@MainActor @Test func repositoryFilteringHappensBeforeRecentArchiveLimit() {
    let a = Profile(name: "backend", repoUrl: "https://github.com/acme/a.git")
    let b = Profile(name: "backend", repoUrl: "https://github.com/acme/b.git")
    let pods = [presentationPod("newer", snapshot: a, age: 10), presentationPod("older", snapshot: b, age: 600)]
    let visible = MainView.visiblePods(pods, selection: .all, limit: 1,
        repositoryID: DesktopRepository(url: b.repoUrl)?.id)
    #expect(visible.map(\.id) == ["older"])
    let searched = MainView.visiblePods(pods, selection: .all, query: "acme/b")
    #expect(searched.map(\.id) == ["older"])
    let running = MainView.visiblePods(pods, selection: .running, repositoryID: DesktopRepository(url: b.repoUrl)?.id)
    #expect(running.isEmpty)
}

@Test func repositoryIdentityDistinguishesHosts() {
    let github = DesktopRepository(url: "https://github.com/acme/api.git")
    let gitlab = DesktopRepository(url: "https://gitlab.com/acme/api.git")
    #expect(github?.id != gitlab?.id)
    #expect(DesktopRepository(url: "https://dev.azure.com/acme/project/_git/api")?.label == "acme/project/api")
}

@Test func milestoneIsIndependentOfPlanAndLifecycle() {
    var pod = presentationPod("milestones", status: .running)
    pod.plan = SessionPlan(summary: "A short plan", steps: ["Inspect", "Implement"])
    pod.phase = PhaseProgress(current: 3, total: 9, description: "Reported third milestone")
    #expect(pod.desktopMilestoneToken == "M3/9")
    #expect(pod.desktopLifecycleStage == .running)
    pod.phase = PhaseProgress(current: 0, total: 0, description: "Unavailable")
    #expect(pod.desktopMilestoneToken == nil)
    pod.phase = PhaseProgress(current: 9, total: 3, description: "Invalid")
    #expect(pod.desktopMilestoneToken == nil)
}

@Test func reviewRequiredDoesNotImplyValidationPassed() {
    var pod = presentationPod("needs-review", status: .reviewRequired)
    pod.pod = PodConfig(output: .pr, validate: true)
    #expect(pod.desktopLifecycleLabel == "Needs Review")
    #expect(pod.desktopLifecycleStage == .validating)

    pod.status = .validated
    #expect(pod.desktopLifecycleLabel == "Validated")
    #expect(pod.desktopLifecycleStage == .validated)
}

@Test func artifactLifecycleDoesNotImplyValidationOrPrApproval() {
    var pod = presentationPod("artifact")
    pod.pod = PodConfig(output: .artifact, validate: false)
    #expect(pod.desktopLifecycleStages == [.queued, .provisioning, .running, .complete])
    pod.status = .failed
    #expect(pod.desktopLifecycleStage == nil)
}

@MainActor @Test func modernCapturedIdentityWinsAndExplicitEmptyNeverFallsBackToMutableProfiles() {
    let edited = Profile(name: "backend", repoUrl: "https://github.com/acme/wrong.git")
    var pod = presentationPod("modern", snapshot: edited)
    pod.fleetDisplay = PodFleetDisplayResponse(repository: .init(kind: "repository", remote: "https://github.com/acme/captured.git"))
    #expect(DesktopRepository.resolve(pod, profiles: [edited])?.label == "acme/captured")
    let filtered = MainView.visiblePods([pod], selection: .all, query: "acme/captured")
    #expect(filtered.map(\.id) == ["modern"])
    pod.fleetDisplay = PodFleetDisplayResponse(repository: .init(kind: "empty"))
    #expect(DesktopRepository.resolve(pod, profiles: [edited]) == nil)
    #expect(pod.desktopRepositoryPlaceholder == "Empty workspace")
    #expect(DesktopHistoryFilter(query: "Empty workspace").matches(pod, repository: nil, now: Date()))
    pod.fleetDisplay = PodFleetDisplayResponse(repository: .init(kind: "unavailable"))
    #expect(DesktopRepository.resolve(pod, profiles: [edited]) == nil)
    #expect(pod.desktopRepositoryPlaceholder == "Repository unavailable")
}

@MainActor @Test func closedFailureIsFinishedButStillFailed() {
    let open = presentationPod("open-failure", status: .failed)
    var closed = presentationPod("closed-failure", status: .failed)
    closed.failureClosedAt = "2026-01-01T00:00:00Z"
    let research = presentationPod("research", status: .researchReady)
    let pods = [open, closed, research]
    #expect(MainView.filterPods(pods, for: .attention).map(\.id) == ["open-failure", "research"])
    #expect(MainView.filterPods(pods, for: .active).map(\.id) == ["open-failure", "research"])
    #expect(MainView.filterPods(pods, for: .completed).map(\.id) == ["closed-failure"])
    #expect(DesktopHistoryFilter(outcome: "failed").matches(closed, repository: nil, now: Date()))
    #expect(closed.status == .failed)
}

@MainActor @Test func pendingAzureKillRemainsInAttentionUntilVerified() throws {
    var pod = presentationPod("azure-fixture", status: .running)
    func receipt(_ state: String) throws -> OperatorDisposalReceipt {
        try JSONDecoder().decode(OperatorDisposalReceipt.self, from: Data("""
        {"contract":"azure-sandbox-kill-v1","podId":"azure-fixture","generation":1,
         "requestKey":"decision","intent":"azure-sandbox-kill","acceptedAt":"2026-01-01",
         "state":"\(state)","diagnostics":[]}
        """.utf8))
    }
    pod.operatorDisposal = try receipt("cleanup_pending")
    #expect(MainView.visiblePods([pod], selection: .attention).map(\.id) == [pod.id])
    #expect(MainView.visiblePods([pod], selection: .running).isEmpty)

    pod.operatorDisposal = try receipt("sandbox_deleted")
    #expect(MainView.visiblePods([pod], selection: .attention).isEmpty)
    #expect(MainView.visiblePods([pod], selection: .all).isEmpty)
    #expect(pod.status == .running)
}

@Test func researchReadyRemainsInAttentionWithoutMergeStages() {
    #expect(PodStatus(rawValue: "research_ready") == .researchReady)
    #expect(PodStatus.researchReady.needsAttention)
    #expect(!PodStatus.researchReady.isActive)
    #expect(!PodStatus.researchReady.isTerminal)
    var pod = presentationPod("findings", status: .researchReady)
    pod.completionPolicy = "accept-findings"
    #expect(pod.desktopLifecycleStage == .researchReady)
    #expect(pod.desktopLifecycleStages == [.queued, .provisioning, .running, .researchReady, .complete])
    #expect(DetailPanelView.defaultTab(for: pod) == .overview)
}
