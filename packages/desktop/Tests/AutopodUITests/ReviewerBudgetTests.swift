import AppKit
import AutopodClient
import Foundation
import SwiftUI
import Testing

@testable import AutopodUI

@Test func reviewerBudgetPresentationReflectsCurrentAllowanceAndUsage() throws {
  let exhausted = try #require(ReviewerBudgetPresentation(reviewerBudgetFixture()))
  #expect(exhausted.limit == 80_000)
  #expect(exhausted.exhausted)
  #expect(exhausted.usageLabel.contains(87_472.formatted()))
  #expect(exhausted.usageLabel.contains(80_000.formatted()))
  #expect(exhausted.usageHold == nil)
  #expect(try ReviewerBudgetPresentation(reviewerBudgetFixture(limit: nil)) == nil)
  let unsettled = try #require(ReviewerBudgetPresentation(reviewerBudgetFixture(limit: 180_000, unknown: 1)))
  #expect(!unsettled.exhausted)
  #expect(unsettled.usageHold != nil)
}

@Test func reviewerBudgetIncreaseRequiresHeadroomReasonAndRetainedUsage() throws {
  let snapshot = try reviewerBudgetFixture()
  func increase(_ limit: Int, reason: String = "Approved reviewer allowance", retains: Bool = true) -> ReviewerBudgetIncrease? {
    ReviewerBudgetIncrease(snapshot: snapshot, limit: limit, reason: reason, retainsUsage: retains)
  }
  #expect(increase(87_472) == nil)
  #expect(increase(180_000, reason: "short") == nil)
  #expect(increase(180_000, retains: false) == nil)
  #expect(increase(Int.max) == nil)
  #expect(increase(180_000) != nil)
}

@Test @MainActor func reviewerBudgetStaleConfirmationCannotWriteAgainstRefreshedEvidence() async throws {
  let fixture = try ReviewerBudgetTestDaemon()
  let model = ReviewerBudgetModel(podId: "demo")
  await model.refresh(fixture.actions)
  let decision = try #require(fixture.decision(from: model))
  fixture.current = try reviewerBudgetFixture(generation: 2)
  await model.refresh(fixture.actions)
  await model.submit(decision, actions: fixture.actions)
  #expect(fixture.posts.isEmpty)
  #expect(model.message?.contains("changed") == true)
}

@Test @MainActor func reviewerBudgetLostResponseIsObservedWithoutReplayingTheWrite() async throws {
  let fixture = try ReviewerBudgetTestDaemon()
  let model = ReviewerBudgetModel(podId: "demo")
  await model.refresh(fixture.actions)
  let decision = try #require(fixture.decision(from: model))
  fixture.loseReceipt = true
  await model.submit(decision, actions: fixture.actions)
  #expect(fixture.posts == [decision])
  #expect(fixture.loads == 2)
  #expect(model.snapshot?.recordedTokens == 87_472)
  #expect(model.snapshot?.effectiveLimit == 180_000)
  #expect(model.message == "Reviewer limit increased. Validation has not been restarted.")
  await model.refresh(fixture.actions)
  #expect(fixture.posts.count == 1)
}

@Test @MainActor func reviewerBudgetRefusalRefreshesWithoutRetryAndUnavailableIsNotUncapped() async throws {
  let fixture = try ReviewerBudgetTestDaemon()
  let model = ReviewerBudgetModel(podId: "demo")
  await model.refresh(fixture.actions)
  let decision = try #require(fixture.decision(from: model))
  fixture.refuse = true
  await model.submit(decision, actions: fixture.actions)
  #expect(fixture.posts == [decision])
  #expect(fixture.loads == 2)
  #expect(model.snapshot?.effectiveLimit == 80_000)
  #expect(model.message == "Increase not accepted: Snapshot expired")
  fixture.unavailable = true
  await model.refresh(fixture.actions)
  #expect(model.snapshot == nil)
  #expect(model.loadError?.contains("unavailable") == true)
}

@Test @MainActor func reviewerBudgetRendersInCurrentValidationWithoutSubmitting() async throws {
  let fixture = try ReviewerBudgetTestDaemon()
  let pod = Pod(id: "demo", status: .reviewRequired, hasWorktree: true, branch: "fix/example",
                profileName: "Example", model: "Example", startedAt: .now)
  let reason = "Reviewer token limit 80000 exhausted (87472 recorded tokens). Reviewer not started."
  let checks = ValidationChecks(smoke: true, tests: true, review: false,
                                reviewSkipReason: reason, reviewSkipKind: "review-failed")
  var actions = PodActions.preview
  actions.reviewerBudget = fixture.actions

  NSApplication.shared.finishLaunching()
  let enhanced = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
  let previous = NSApp.accessibilityAttributeValue(enhanced)
  NSApp.accessibilitySetValue(true, forAttribute: enhanced)
  defer { NSApp.accessibilitySetValue(previous ?? false, forAttribute: enhanced) }
  let host = NSHostingView(rootView: ValidationTab(pod: pod, checks: checks, actions: actions)
    .environment(\.desktopRedesign, true).preferredColorScheme(.dark))
  host.sizingOptions = []
  host.appearance = NSAppearance(named: .darkAqua)
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 650, height: 720),
                        styleMask: [.titled], backing: .buffered, defer: false)
  window.isReleasedWhenClosed = false
  window.contentView = host
  defer { window.contentView = nil; window.close() }
  var labels: [String] = []
  for _ in 0..<20 {
    window.layoutIfNeeded(); host.layoutSubtreeIfNeeded(); host.displayIfNeeded()
    labels = reviewerBudgetAXLabels(host)
    if labels.contains(where: { $0.contains("Increase reviewer limit") }) { break }
    try await Task.sleep(for: .milliseconds(50))
  }
  let text = labels.joined(separator: "\n")
  #expect(text.contains("Reviewer didn’t start: token limit reached"))
  #expect(text.contains("Increase reviewer limit"))
  #expect(text.contains("reviewer tokens recorded"))
  #expect(!text.contains("Review flagged issues"))
  #expect(fixture.posts.isEmpty)
  if let path = ProcessInfo.processInfo.environment["AUTOPOD_REVIEWER_BUDGET_SCREENSHOT"] {
    let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: bitmap)
    let png = try #require(bitmap.representation(using: .png, properties: [:]))
    try png.write(to: URL(fileURLWithPath: path))
  }
}

@MainActor private func reviewerBudgetAXLabels(_ node: NSObject) -> [String] {
  func value(_ key: String) -> Any? {
    guard node.responds(to: NSSelectorFromString(key)) else { return nil }
    return node.value(forKey: key)
  }
  let own = ["accessibilityLabel", "accessibilityTitle", "accessibilityValue"].compactMap { value($0) as? String }
  return own + (value("accessibilityChildren") as? [NSObject] ?? []).flatMap(reviewerBudgetAXLabels)
}

private let reviewedHash = String(repeating: "f", count: 64)

private func reviewerBudgetFixture(
  generation: Int = 1, limit: Int? = 80_000, unknown: Int = 0, revision: String = "null"
) throws -> ReviewerBudgetSnapshot {
  let effective = limit.map(String.init) ?? "null"
  return try JSONDecoder().decode(ReviewerBudgetSnapshot.self, from: Data("""
    {"podId":"demo","generation":\(generation),"frozenLimit":\(limit == nil ? "null" : "80000"),
     "effectiveLimit":\(effective),"recordedTokens":87472,"pendingRunCount":0,"unknownUsageRunCount":\(unknown),
     "operatorReportedUsageRunCount":0,"evidenceHash":"\(reviewedHash)","revision":\(revision)}
    """.utf8))
}

@MainActor private final class ReviewerBudgetTestDaemon {
  var current: ReviewerBudgetSnapshot
  var posts: [ReviewerBudgetIncrease] = []
  var loads = 0
  var loseReceipt = false
  var refuse = false
  var unavailable = false
  init() throws { current = try reviewerBudgetFixture() }

  func decision(from model: ReviewerBudgetModel) -> ReviewerBudgetIncrease? {
    guard let snapshot = model.snapshot else { return nil }
    return ReviewerBudgetIncrease(snapshot: snapshot, limit: 180_000, reason: "Review another attempt",
                                  retainsUsage: true, requestId: "review-increase-1")
  }

  var actions: ReviewerBudgetActions {
    ReviewerBudgetActions(scope: UUID(), load: { id in
      #expect(id == "demo")
      self.loads += 1
      if self.unavailable { throw DaemonError.notFound("/pods/demo/reviewer-budget") }
      return self.current
    }, increase: { id, input in
      #expect(id == "demo")
      self.posts.append(input)
      if self.refuse { throw DaemonError.serverError(409, "Snapshot expired") }
      let receipt = """
        {"podId":"demo","requestId":"\(input.requestId)","generation":1,"previousLimit":80000,
         "limit":180000,"evidenceHash":"\(reviewedHash)"}
        """
      self.current = try reviewerBudgetFixture(limit: 180_000, revision: receipt)
      if self.loseReceipt { throw DaemonError.networkError("Connection lost") }
      return try JSONDecoder().decode(ReviewerBudgetReceipt.self, from: Data(receipt.utf8))
    })
  }
}
