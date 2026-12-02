import AppKit
import AutopodClient
import SwiftUI
import Testing
@testable import AutopodUI

@MainActor private func readinessLabels(_ node: NSObject) -> [String] {
  let labels = ["accessibilityLabel", "accessibilityValue"].compactMap { key -> String? in
    guard node.responds(to: NSSelectorFromString(key)) else { return nil }
    return node.value(forKey: key) as? String
  }
  guard node.responds(to: NSSelectorFromString("accessibilityChildren")) else { return labels }
  return labels + (node.value(forKey: "accessibilityChildren") as? [NSObject] ?? []).flatMap(readinessLabels)
}

@Test(arguments: [false, true]) @MainActor
func retainedSeriesReadinessHoldsApprovalUntilSettlement(blocked: Bool) throws {
  let ready = ReadinessReview(status: .ready, summary: "Ready to release.", computedAt: Date(),
    areas: [], findings: [])
  var owner = Pod(id: "retained-pr", status: .validated, pod: PodConfig(agentMode: .auto, output: .pr),
    branch: "feature/series", profileName: "fixture", model: "fixture",
    startedAt: Date(timeIntervalSince1970: 20), prUrl: URL(string: "https://example.invalid/pull/1"),
    seriesId: "retained-series", readinessReview: ready)
  var member = Pod(id: "sibling", status: .validated, pod: PodConfig(agentMode: .auto, output: .branch),
    branch: "feature/series", profileName: "fixture", model: "fixture",
    startedAt: Date(timeIntervalSince1970: 10), seriesId: "retained-series")

  let missing = try #require(SeriesReadinessReview.rollup(for: owner, seriesPods: [member, owner]))
  #expect(missing.status == .needsReview)
  #expect(ReadinessTab(pod: owner, seriesReadiness: missing).canApprove)

  member.readinessReview = ready
  let staleReady = try #require(SeriesReadinessReview.rollup(for: owner, seriesPods: [member, owner]))
  #expect(staleReady.status == .ready)

  let summary = blocked ? "Retained release is blocked." : "Checks passed. Saving reports…"
  let hold = ReadinessReview(status: .notAvailable, summary: summary, computedAt: Date(),
    areas: [], findings: [ReadinessFinding(
      id: blocked ? "retained-release-blocked" : "retained-release-saving-reports",
      area: .validation, severity: blocked ? .error : .info, title: summary, detail: summary, sourceRefs: [])])
  owner.readinessReview = hold
  let held = try #require(SeriesReadinessReview.rollup(for: owner, seriesPods: [member, owner]))
  #expect(held.status == .notAvailable)
  #expect(held.summary == summary)
  #expect(!ReadinessTab(pod: owner, seriesReadiness: held).canApprove)
  #expect(!ReadinessTab(pod: owner, seriesReadiness: staleReady).canApprove)
  #expect(owner.readinessApprovalStatus(seriesReadiness: staleReady)?.canApproveFromHeader == false)

  owner.readinessReview = ready
  member.readinessReview = hold
  let memberHeld = try #require(SeriesReadinessReview.rollup(for: owner, seriesPods: [member, owner]))
  #expect(memberHeld.status == .notAvailable)
  #expect(!ReadinessTab(pod: owner, seriesReadiness: memberHeld).canApprove)

  let scopedReady = ReadinessReview(status: .ready, summary: "Series ready.", computedAt: Date(),
    scope: .series, areas: [], findings: [])
  let scopedHold = SeriesReadinessReview.fromDaemonScopedSnapshot(scopedReady, owner: owner, seriesPods: [member, owner])
  #expect(scopedHold?.status == .notAvailable)

  member.readinessReview = ready
  let settled = try #require(SeriesReadinessReview.rollup(for: owner, seriesPods: [member, owner]))
  #expect(settled.status == .ready)
  #expect(ReadinessTab(pod: owner, seriesReadiness: settled).canApprove)
  #expect(owner.readinessApprovalStatus(seriesReadiness: settled)?.canApproveFromHeader == true)
}

@Test(arguments: [false, true]) @MainActor
func heldStackedSiblingDoesNotBlockIndependentPRApproval(blocked: Bool) throws {
  let ready = ReadinessReview(status: .ready, summary: "Ready to release.", computedAt: Date(),
    areas: [], findings: [])
  let owner = Pod(id: "independent-pr", status: .validated, pod: PodConfig(agentMode: .auto, output: .pr),
    branch: "feature/independent", profileName: "fixture", model: "fixture",
    startedAt: Date(timeIntervalSince1970: 20), prUrl: URL(string: "https://example.invalid/pull/1"),
    seriesId: "stacked-series", readinessReview: ready)
  let summary = blocked ? "Retained release is blocked." : "Checks passed. Saving reports…"
  let hold = ReadinessReview(status: .notAvailable, summary: summary, computedAt: Date(),
    areas: [], findings: [ReadinessFinding(
      id: blocked ? "retained-release-blocked" : "retained-release-saving-reports",
      area: .validation, severity: blocked ? .error : .info, title: summary, detail: summary, sourceRefs: [])])
  var sibling = Pod(id: "held-pr", status: .validated, pod: PodConfig(agentMode: .auto, output: .pr),
    branch: "feature/held", profileName: "fixture", model: "fixture",
    startedAt: Date(timeIntervalSince1970: 10), prUrl: URL(string: "https://example.invalid/pull/2"),
    seriesId: "stacked-series", readinessReview: hold)
  let scopedReady = ReadinessReview(status: .ready, summary: "Series ready.", computedAt: Date(),
    scope: .series, areas: [], findings: [])

  // Separate PR identities stay independent, even if branch names happen to overlap.
  for branch in ["feature/held", owner.branch] {
    sibling.branch = branch
    let pods = [sibling, owner]
    let rollup = SeriesReadinessReview.rollup(for: owner, seriesPods: pods)
    #expect(rollup == nil)
    #expect(owner.readinessApprovalStatus(seriesReadiness: rollup)?.canApproveFromHeader == true)
    #expect(ReadinessTab(pod: owner, seriesReadiness: rollup).canApprove)
    let scoped = try #require(SeriesReadinessReview.fromDaemonScopedSnapshot(scopedReady, owner: owner, seriesPods: pods))
    #expect(scoped.status == .ready)
    #expect(ReadinessTab(pod: owner, seriesReadiness: scoped).canApprove)

    let siblingRollup = SeriesReadinessReview.rollup(for: sibling, seriesPods: pods)
    #expect(sibling.readinessApprovalStatus(seriesReadiness: siblingRollup)?.canApproveFromHeader == false)
    #expect(!ReadinessTab(pod: sibling, seriesReadiness: siblingRollup).canApprove)
  }
}

// These render tests share process-global AppKit accessibility settings.
@Suite(.serialized) struct ReadinessRecoveryTests {
@Test(arguments: [false, true], [false, true]) @MainActor
func readinessShowsPartialQualityWithoutChangingApproval(redesign: Bool, staleResponse: Bool) async throws {
  NSApplication.shared.finishLaunching()
  let enhanced = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
  let previous = NSApp.accessibilityAttributeValue(enhanced)
  NSApp.accessibilitySetValue(true, forAttribute: enhanced)
  defer { NSApp.accessibilitySetValue(previous ?? false, forAttribute: enhanced) }

  let podId = "partial-quality-fixture"
  let responsePodId = staleResponse ? "other-pod" : podId
  let signals = try JSONDecoder().decode(PodQualitySignals.self, from: Data("""
    {"podId":"\(responsePodId)","inspectionAvailability":"unavailable","inspectionUnavailableReason":"unresolved_write",
     "editCount":1,"modifiedFileCount":1,"editChurnCount":0,"userInterrupts":1,"tellsCount":0,
     "prFixAttempts":0,"tokens":{"input":0,"output":0,"costUsd":0},"grade":"green"}
    """.utf8))
  var pod = Pod(id: podId, status: .validated, branch: "fix/example",
    profileName: "fixture", model: "fixture", startedAt: Date(timeIntervalSince1970: 0))
  pod.readinessReview = ReadinessReview(status: .ready, summary: "Ready to release.", computedAt: Date(),
    areas: [ReadinessAreaReview(area: .quality, status: .notAvailable, title: "Quality",
      summary: "Process health unavailable: native write activity could not be resolved safely.", sourceRefs: [])],
    findings: [])
  let view = ReadinessTab(pod: pod, seriesReadiness: nil, loadQuality: { id in
    #expect(id == podId)
    return signals
  })
  #expect(view.canApprove)
  #expect(signals.churnTile.value == "—")
  let host = NSHostingView(rootView: view.environment(\.desktopRedesign, redesign)
    .transaction { $0.disablesAnimations = true })
  host.sizingOptions = []
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1100, height: 850),
    styleMask: [.titled], backing: .buffered, defer: false)
  window.isReleasedWhenClosed = false
  window.contentView = host
  defer { window.contentView = nil; window.close() }

  var labels = ""
  for _ in 0..<20 {
    window.layoutIfNeeded(); host.layoutSubtreeIfNeeded(); host.displayIfNeeded()
    labels = readinessLabels(host).joined(separator: "\n")
    if labels.contains("Partial evidence") { break }
    try await Task.sleep(for: .milliseconds(50))
  }
  #expect(labels.contains("Partial evidence") != staleResponse)
  #expect(labels.contains("1 human interruption") != staleResponse)
  #expect(labels.contains("0 signs of confusion") != staleResponse)
  #expect(labels.contains("No score") != staleResponse)
  #expect(labels.contains("native write activity") == staleResponse)
}

@Test(arguments: [540.0, 1100.0]) @MainActor
func readinessRecoveryHasAnActionInsteadOfAnUnexplainedDisabledApproval(width: Double) async throws {
  NSApplication.shared.finishLaunching()
  let enhanced = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
  let previous = NSApp.accessibilityAttributeValue(enhanced)
  NSApp.accessibilitySetValue(true, forAttribute: enhanced)
  defer { NSApp.accessibilitySetValue(previous ?? false, forAttribute: enhanced) }

  for completed in [false, true] {
    let area: ReadinessArea = completed ? .pr : .validation
    let status: ReadinessStatus = completed ? .needsReview : .risky
    let title = completed ? "Delivered externally — reports pending" : "Blocking validation failed"
    var pod = Pod(id: "readiness-recovery-fixture", status: completed ? .complete : .reviewRequired,
      branch: "fix/example", profileName: "fixture", task: "Repair a task", model: "fixture", startedAt: Date(timeIntervalSince1970: 0))
    pod.readinessReview = ReadinessReview(status: status, summary: title, computedAt: Date(),
      areas: [ReadinessAreaReview(area: area, status: status, title: completed ? "PR" : "Validation", summary: title, sourceRefs: [])],
      findings: [ReadinessFinding(id: "fixture", area: area, severity: completed ? .warning : .error,
        title: title, detail: completed ? "Exact source delivery verified. Original sandbox retained for report recovery; storage can still incur cost." : "Latest validation overall status is fail.", sourceRefs: [])])
    let view = ReadinessTab(pod: pod, seriesReadiness: nil)
      .environment(\.desktopRedesign, true).preferredColorScheme(.dark)
      .transaction { $0.disablesAnimations = true }
    let host = NSHostingView(rootView: view)
    host.sizingOptions = []
    host.appearance = NSAppearance(named: .darkAqua)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 850),
      styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = host
    defer { window.contentView = nil; window.close() }
    window.layoutIfNeeded(); host.layoutSubtreeIfNeeded(); host.displayIfNeeded()
    try await Task.sleep(for: .milliseconds(150))
    let labels = readinessLabels(host).joined(separator: "\n")
    #expect(!labels.contains("Approval reason required"))
    #expect(!labels.contains("Approve with reason"))
    #expect(labels.contains(completed ? "Delivery complete" : "Open validation recovery"))
    #expect(abs(host.bounds.width - width) < 0.5)
    if let directory = ProcessInfo.processInfo.environment["AUTOPOD_RECOVERY_RENDER_DIR"] {
      let url = URL(fileURLWithPath: directory)
      try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
      let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
      host.cacheDisplay(in: host.bounds, to: bitmap)
      try bitmap.representation(using: .png, properties: [:])?.write(to: url.appendingPathComponent("readiness-\(completed ? "delivered" : "blocked")-\(Int(width)).png"))
    }
  }
}

@Test(arguments: [540.0, 1100.0], [false, true]) @MainActor
func readinessExplainsPendingDecisionInsteadOfOfferingApproval(width: Double, orphaned: Bool) async throws {
  NSApplication.shared.finishLaunching()
  let enhanced = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
  let previous = NSApp.accessibilityAttributeValue(enhanced)
  NSApp.accessibilitySetValue(true, forAttribute: enhanced)
  defer { NSApp.accessibilitySetValue(previous ?? false, forAttribute: enhanced) }
  var pod = Pod(id: "pending-decision-fixture", status: .validated, branch: "fix/example",
    profileName: "fixture", model: "fixture", startedAt: Date(timeIntervalSince1970: 0),
    escalationId: orphaned ? nil : "pending-question", pendingDecisionId: "pending-question")
  // Reapply is available for non-delivery output; PR/branch cannot bypass checked delivery.
  pod.pod.output = .artifact
  pod.validationWaiver = ValidationWaiver(waivedAt: Date(), waivedBy: "Fixture human",
    reason: "PR-only waiver; no merge or additional agent run.", attempt: 1, failedPhases: ["tests"], failedFactIds: [])
  pod.readinessReview = ReadinessReview(status: .waived, summary: "Validation proof was waived.", computedAt: Date(), areas: [], findings: [])
  #expect(pod.hasUnansweredDecision)
  #expect(pod.hasOrphanedValidationDecision == orphaned)
  let host = NSHostingView(rootView: ReadinessTab(pod: pod, seriesReadiness: nil)
    .environment(\.desktopRedesign, true).transaction { $0.disablesAnimations = true })
  host.sizingOptions = []
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 850),
    styleMask: [.titled], backing: .buffered, defer: false)
  window.isReleasedWhenClosed = false
  window.contentView = host
  defer { window.contentView = nil; window.close() }
  window.layoutIfNeeded(); host.layoutSubtreeIfNeeded(); host.displayIfNeeded()
  try await Task.sleep(for: .milliseconds(150))
  let labels = readinessLabels(host).joined(separator: "\n")
  #expect(labels.contains("Human decision blocks approval"))
  #expect(labels.contains("pending-question"))
  #expect(labels.contains(orphaned ? "Open validation decision" : "Open pending question"))
  #expect(!labels.contains("Approval reason required"))
  #expect(!labels.contains("Approve with reason"))

  let validationHost = NSHostingView(rootView: ValidationTab(pod: pod)
    .environment(\.desktopRedesign, true).transaction { $0.disablesAnimations = true })
  validationHost.sizingOptions = []
  window.contentView = validationHost
  window.layoutIfNeeded(); validationHost.layoutSubtreeIfNeeded(); validationHost.displayIfNeeded()
  try await Task.sleep(for: .milliseconds(150))
  let validationLabels = readinessLabels(validationHost).joined(separator: "\n")
  #expect(validationLabels.contains("Reapply validation decision") == orphaned)
}
}
