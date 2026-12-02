import AppKit
import AutopodClient
import Foundation
import SwiftUI
import Testing
@testable import AutopodUI

@MainActor @Suite(.serialized) struct IndependentRecoveryTests {
  @Test(arguments: ["retained-selection", "checkpoint", "brief"])
  func exactNativeConfirmationAndLossOnlyObserves(kind: String) async throws {
    let candidate = try makeCandidate(kind)
    let fixture = LaunchFixture()
    defer { try? FileManager.default.removeItem(at: fixture.directory) }
    let draft = IndependentRecoveryReviewRequest(candidate: candidate, scope: "Finish the small layout adjustment.", taskTokens: 10_000,
      reviewerTokens: 3_000, validationRetries: 1)
    let view = IndependentRecoverySection(podId: "original", candidate: candidate, actions: fixture.actions,
      isCurrent: { true }, draft: draft)
    let first = WindowHarness(view)
    let review = try #require(try await first.wait("recover-new-review"))
    first.press(review)
    let confirm = try #require(try await first.wait("recover-new-confirm"))
    #expect(first.isEnabled(confirm) == false)
    #expect(fixture.sent.isEmpty && fixture.previewed == [draft])
    #expect(try fixture.actions.journal(for: "original").load() == nil)
    let consent = try #require(try await first.wait("recover-new-authorize"))
    first.press(consent)
    let activated = try #require(try await first.wait("recover-new-confirm", enabled: true))
    first.press(activated)
    _ = try #require(try await first.wait("recover-new-observe"))
    #expect(fixture.sent.count == 1)
    #expect(try fixture.actions.journal(for: "original").load() == fixture.sent.first)
    first.window.close()

    let reopened = WindowHarness(view)
    defer { reopened.window.close() }
    let observe = try #require(try await reopened.wait("recover-new-observe"))
    #expect(fixture.observed.isEmpty && fixture.sent.count == 1)
    reopened.press(observe)
    _ = try #require(try await reopened.wait("recover-new-error"))
    #expect(fixture.sent.count == 1 && fixture.observed == fixture.sent)
    fixture.available = true
    let again = try #require(try await reopened.wait("recover-new-observe", enabled: true))
    reopened.press(again)
    _ = try #require(try await reopened.wait("recover-new-admitted"))
    #expect(fixture.sent.count == 1 && fixture.observed.count == 2)
  }

  @Test func actorCompartmentAndExclusiveDecision() throws {
    func token(oid: String, issuer: String, refresh: Int) throws -> String {
      let body = try JSONSerialization.data(withJSONObject: ["oid": oid, "iss": issuer, "aud": "desktop", "iat": refresh])
      return "header.\(body.base64EncodedString()).signature"
    }
    let a = try #require(IndependentRecoveryActor.scope(token: token(oid: "one", issuer: "tenant-a", refresh: 1)))
    #expect(try a == IndependentRecoveryActor.scope(token: token(oid: "one", issuer: "tenant-a", refresh: 2)))
    #expect(try a != IndependentRecoveryActor.scope(token: token(oid: "one", issuer: "tenant-b", refresh: 1)))
    let f = LaunchFixture()
    defer { try? FileManager.default.removeItem(at: f.directory) }
    let decision = try f.result(kind: "brief")
    let journal = f.actions.journal(for: "original")
    try journal.save(decision.decision, requireNew: true)
    #expect(throws: DaemonError.self) { try journal.save(decision.decision, requireNew: true) }
    let differentActor = RepairContinuationJournal<IndependentRecoveryDecision>(
      scope: "other actor:daemon", podId: "original", directory: f.directory)
    #expect(try differentActor.load() == nil)
  }

  private func makeCandidate(_ kind: String) throws -> RecoverableWorkDiscovery.Candidate {
    var wire: [String: Any] = ["id": kind, "kind": kind, "generation": 1, "digest": LaunchFixture.hash]
    if kind != "brief" { wire["head"] = LaunchFixture.oid; wire["tree"] = LaunchFixture.oid; wire["changedCount"] = 2 }
    return try decode(wire)
  }
}

private func decode<T: Decodable>(_ wire: [String: Any]) throws -> T {
  try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: wire))
}

@MainActor private final class LaunchFixture {
  static let oid = String(repeating: "a", count: 40)
  static let hash = String(repeating: "b", count: 64)
  let request = UUID().uuidString.lowercased()
  let directory = FileManager.default.temporaryDirectory.appendingPathComponent("independent-recovery-fixture-\(UUID())")
  var previewed: [IndependentRecoveryReviewRequest] = []
  var sent: [IndependentRecoveryDecision] = []
  var observed: [IndependentRecoveryDecision] = []
  var available = false
  func result(kind: String, scope: String = "Finish the small layout adjustment.") throws -> IndependentRecoveryReview {
    try decode(["version": 1, "originalPodId": "original", "requestId": request, "digest": Self.hash,
      "mode": kind == "brief" ? "brief" : "copy", "candidateId": kind, "sourceDigest": Self.hash,
      "scope": scope, "repository": "https://git.invalid/example/repo", "baseBranch": "main",
      "branch": "autopod/recovery-\(request)", "head": Self.oid, "tree": Self.oid, "base": Self.oid,
      "qualification": "offline-only", "platform": "linux/arm64", "profileName": "Development",
      "runtime": "claude", "model": "fixture", "checks": ["test", "review"], "requiredFacts": [],
      "attachments": [], "taskTokens": 10_000, "reviewerTokens": 3_000, "validationRetries": 1,
      "expiresAt": "2099-01-01T10:00:00Z"])
  }
  var actions: IndependentRecoveryActions {
    .init(journalScope: "fixture actor:daemon", journalDirectory: directory, review: { _, input in
      self.previewed.append(input)
      return try self.result(kind: input.candidateId, scope: input.scope)
    }, confirm: { _, decision in
      guard try self.actions.journal(for: "original").load() == decision else { throw URLError(.badServerResponse) }
      self.sent.append(decision)
      throw URLError(.timedOut)
    }, observe: { _, decision in
      self.observed.append(decision)
      if !self.available { throw DaemonError.notFound("Exact request") }
      return try decode(["version": 1, "originalPodId": "original", "requestId": self.request,
        "digest": Self.hash, "podId": "new-ordinary-task"])
    })
  }
}

@MainActor private final class WindowHarness<Content: View> {
  let view: NSHostingView<Content>
  let window: NSWindow
  init(_ content: Content) {
    NSApplication.shared.finishLaunching()
    NSApplication.shared.accessibilitySetValue(true, forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
    view = NSHostingView(rootView: content)
    window = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 440, height: 630), styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false; window.contentView = view; window.orderBack(nil)
  }
  func isEnabled(_ node: NSObject) -> Bool? { attribute(node, "accessibilityEnabled", selector: "isAccessibilityEnabled") as? Bool }
  func press(_ node: NSObject) { _ = attribute(node, "accessibilityPerformPress") }
  private func attribute(_ node: NSObject, _ key: String, selector: String? = nil) -> Any? {
    guard node.responds(to: NSSelectorFromString(selector ?? key)) else { return nil }
    return node.value(forKey: key)
  }
  func wait(_ id: String, enabled: Bool = false) async throws -> NSObject? {
    for _ in 0..<50 {
      view.layoutSubtreeIfNeeded()
      var queue: [NSObject] = [view]
      var seen = Set<ObjectIdentifier>()
      while let node = queue.popLast() {
        guard seen.insert(ObjectIdentifier(node)).inserted else { continue }
        if attribute(node, "accessibilityIdentifier") as? String == id,
          !enabled || isEnabled(node) == true { return node }
        if let children = attribute(node, "accessibilityChildren") as? [NSObject] { queue += children }
      }
      try await Task.sleep(for: .milliseconds(20))
    }
    return nil
  }
}
