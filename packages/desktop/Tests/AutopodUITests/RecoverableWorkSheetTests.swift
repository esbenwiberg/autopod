import AppKit
import AutopodClient
import Foundation
import Observation
import SwiftUI
import Testing
@testable import AutopodUI

@MainActor @Suite(.serialized) struct RecoverableWorkSheetTests {
  @Test(arguments: ["thoughtful", "envious", "distant", "denied", "actorChanged"])
  func opensNarrowNativeSheetWithoutPreparingUntilOperatorSelects(scenario: String) async throws {
    let fixture = RecoverableWorkUIFixture(scenario)
    let pod = Pod(id: "original", status: scenario == "distant" ? .failed : .reviewRequired,
      branch: "autopod/original", profileName: "fixture", model: "fixture", startedAt: .distantPast)
    NSApplication.shared.finishLaunching()
    let enhanced = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
    let previous = NSApplication.shared.accessibilityAttributeValue(enhanced)
    NSApplication.shared.accessibilitySetValue(true, forAttribute: enhanced)
    defer { NSApplication.shared.accessibilitySetValue(previous, forAttribute: enhanced) }
    let view = NSHostingView(rootView: RecoverableWorkSheet(pod: pod, actions: fixture.actions).frame(width: 440, height: 630))
    let window = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 440, height: 630), styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false; window.contentView = view; window.orderBack(nil)
    defer { window.close() }
    func element(_ identifier: String) -> NSObject? {
      var pending: [NSObject] = [view]
      var seen = Set<ObjectIdentifier>()
      while let node = pending.popLast() {
        guard seen.insert(ObjectIdentifier(node)).inserted else { continue }
        if node.responds(to: NSSelectorFromString("accessibilityIdentifier")),
           node.value(forKey: "accessibilityIdentifier") as? String == identifier { return node }
        if node.responds(to: NSSelectorFromString("accessibilityChildren")),
           let children = node.value(forKey: "accessibilityChildren") as? [NSObject] { pending += children }
      }
      return nil
    }
    func waitFor(_ identifier: String) async throws -> NSObject? {
      for _ in 0..<40 {
        view.layoutSubtreeIfNeeded()
        if let result = element(identifier) { return result }
        try await Task.sleep(for: .milliseconds(20))
      }
      return nil
    }
    let denied = scenario == "denied"
    let choice = scenario == "distant" ? "brief" : "checkpoint-1"
    let stateID = denied ? "recover-work-unavailable" : "recover-work-choice-\(choice)"
    let found = try #require(try await waitFor(stateID))
    #expect(view.fittingSize.width == 440 && fixture.discoveryCount == 1)
    #expect(fixture.prepared.isEmpty && fixture.downloadCount == 0)
    #expect(element("recover-work-prepare") == nil)
    if !denied {
      let press = NSSelectorFromString("accessibilityPerformPress")
      #expect(found.responds(to: press))
      _ = found.value(forKey: "accessibilityPerformPress")
      let prepare = try #require(try await waitFor("recover-work-prepare"))
      #expect(fixture.prepared.isEmpty)
      if scenario == "actorChanged" {
        fixture.current = false
        _ = try #require(try await waitFor("recover-work-invalidated"))
        #expect(element("recover-work-prepare") == nil && element(stateID) == nil)
        #expect(fixture.prepared.isEmpty && fixture.downloadCount == 0)
        return
      }
      _ = prepare.value(forKey: "accessibilityPerformPress")
      _ = try #require(try await waitFor("recover-work-unavailable"))
      #expect(fixture.prepared.count == 1 && fixture.prepared.first?.candidateId == choice)
      #expect(fixture.downloadCount == 0)
    }
  }
}

@MainActor @Observable private final class RecoverableWorkUIFixture {
  var current = true
  let scenario: String
  var discoveryCount = 0
  var prepared: [RecoverableWorkPreparation] = []
  var downloadCount = 0
  init(_ scenario: String) { self.scenario = scenario }
  var actions: RecoverableWorkActions {
    RecoverableWorkActions(scope: "fixture", isCurrent: { self.current }, discover: { _ in
      self.discoveryCount += 1
      if self.scenario == "denied" { throw DaemonError.serverError(403, "No export grant") }
      let distant = self.scenario == "distant"
      let digest = String(repeating: "a", count: 64)
      let oid = String(repeating: "b", count: 40)
      let discovery: [String: Any] = ["version": 1, "podId": "original", "generation": 1,
        "status": distant ? "failed" : "review_required", "inputCount": distant ? 1 : 0,
        "externalReferenceCount": 0, "launchBlocker": "Runner is not qualified", "candidates": [
          ["id": "checkpoint-1", "kind": self.scenario == "thoughtful" ? "retained-selection" : "checkpoint",
           "digest": digest, "head": oid, "tree": oid, "comparisonBase": oid, "generation": 1, "changedCount": distant ? 0 : 2],
          ["id": "brief", "kind": "brief", "digest": digest, "generation": 1],
        ]]
      return try JSONDecoder().decode(RecoverableWorkDiscovery.self, from: JSONSerialization.data(withJSONObject: discovery))
    }, prepare: { _, request in
      self.prepared.append(request)
      throw DaemonError.serverError(409, "Content scan was incomplete")
    }, download: { _, _ in
      self.downloadCount += 1
      throw URLError(.unsupportedURL)
    })
  }
}
