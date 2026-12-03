import Foundation
import Testing
import AutopodClient
@testable import AutopodDesktop
@testable import AutopodUI

@Suite @MainActor struct FailureReportingProjectionTests {
  let saved = "  Recorded failure\n" + String(repeating: "long detail ", count: 70) + "\nTAIL-SENTINEL  \n"

  @Test func compactHydrationFreshnessAndReplacement() async throws {
    try await withPodStoreLifetimeFixture { f in
      @MainActor func discover(_ stamp: String) async throws {
        let task = f.start { await f.store.loadSessions() }
        let page = lifetimePage(id: "residential-cod", hasNext: false, status: "failed", updatedAt: stamp)
          .replacingOccurrences(of: "\"failureReason\":null", with: "\"failureReason\":\"Compact preview only\"")
        try await f.next(f.a, "/pods").respond(body: page)
        try await f.next(f.a, "/pods/scores").respond(body: "[]")
        _ = await task.value
      }
      @MainActor func hydrate(_ stamp: String, reason: String?) async throws {
        let task = f.start { await f.store.refreshSession("residential-cod") }
        try await f.next(f.a, "/pods/residential-cod").respond(body: failurePod(stamp: stamp, reason: reason))
        _ = await task.value
      }
      let first = "2026-07-01T00:10:00Z"
      let newer = "2026-07-01T00:20:00Z"
      try await discover(first)
      #expect(f.store.pods.first?.currentFailureDetail == nil)
      try await hydrate(first, reason: saved)
      #expect(f.store.pods.first?.recordedFailureReason == saved)
      try await discover(first)
      try await discover("2026-07-01T00:00:00Z")
      #expect(f.store.pods.first?.recordedFailureReason == saved)
      // Reconfiguration of the same source invalidates hydration, retaining data.
      // Equal/older compact discovery now takes mergeRestPod, not mergeCompactPod.
      f.store.configure(api: f.apiA)
      try await discover(first)
      try await discover("2026-07-01T00:00:00Z")
      #expect(f.store.pods.first?.recordedFailureReason == saved)
      f.store.setError("residential-cod", summary: "socket error")
      #expect(f.store.pods.first?.recordedFailureReason == saved)
      try await discover(newer)
      #expect(f.store.pods.first?.currentFailureDetail == nil)
      let delayed = f.start { await f.store.refreshSession("residential-cod") }
      let request = try await f.next(f.a, "/pods/residential-cod")
      #expect(f.store.pods.first?.recordedFailureReason == nil)
      request.respond(status: 500, body: "{}")
      _ = await delayed.value
      #expect(f.store.pods.first?.currentFailureDetail == nil)
      try await hydrate(first, reason: saved) // stale REST cannot revive old detail
      #expect(f.store.pods.first?.currentFailureDetail == nil)
      try await hydrate(newer, reason: "replacement\n ")
      #expect(f.store.pods.first?.recordedFailureReason == "replacement\n ")
      try await hydrate(newer, reason: nil)
      #expect(f.store.pods.first?.currentFailureDetail != nil)
      #expect(f.store.pods.first?.recordedFailureReason == nil)
      let racing = f.start { await f.store.refreshSession("residential-cod") }
      let stale = try await f.next(f.a, "/pods/residential-cod")
      f.store.updateStatus("residential-cod", to: .running)
      stale.respond(body: try failurePod(stamp: newer, reason: saved))
      _ = await racing.value
      #expect(f.store.pods.first?.recordedFailureReason == nil)
      #expect(f.store.pods.first?.status == .running)
      let priorAttempt = f.start { await f.store.refreshSession("residential-cod") }
      let priorRequest = try await f.next(f.a, "/pods/residential-cod")
      f.store.removeSession("residential-cod")
      f.seed("residential-cod")
      priorRequest.respond(body: try failurePod(stamp: newer, reason: saved))
      _ = await priorAttempt.value
      #expect(f.store.pods.first?.recordedFailureReason == nil)
      f.store.removeSession("residential-cod")
      f.seed("another-pod")
      #expect(f.store.pods.first?.failureDetail == nil)
    }
  }

  @Test func fullMappingAndCurrentTypedCauses() throws {
    for (code, expected) in [
      ("", "Test failed"), ("VALIDATION_RUNNER_CRASHED", "Test runner crashed"),
      ("PROCESS_MEMORY_EXHAUSTED", "Test process memory exhausted"),
      ("SANDBOX_MEMORY_EXHAUSTED", "Test process memory exhausted"),
      ("PROCESS_KILLED", "Test process killed"), ("TIMEOUT", "Test timed out")
    ] {
      let pod = try mapped(reason: saved, code: code)
      #expect(pod.recordedFailureReason == saved)
      #expect(pod.failureOverviewTitle == expected)
      let review = try mapped(reason: saved, code: code, status: "review_required")
      #expect(review.failureOverviewTitle == expected)
    }
  }

  @Test func oldSkippedAdvisoryAndKilledNeverClaimTestFailure() throws {
    for reason in [nil, saved] {
      let killed = try mapped(reason: reason, code: "", status: "killed", attempt: 9)
      #expect(killed.failureOverviewTitle == nil)
      #expect(killed.recordedFailureReason == reason)
    }
    #expect(try mapped(reason: nil, code: "", attempt: 9).failureOverviewTitle == nil)
    #expect(try mapped(reason: nil, code: "", timestamp: "2026-06-01T00:00:00Z").failureOverviewTitle == nil)
    #expect(try mapped(reason: nil, code: "", testStatus: "skip").failureOverviewTitle == nil)
    #expect(try mapped(reason: "Agent failed: exited 137", code: "").failureOverviewTitle == "Agent failed")
  }

  @Test func fleetAzureUnverifiedExitUsesTypedPhaseOrCompactReason() throws {
    let reason = "Validation interrupted; command exit unverified: Azure sandbox returned a 403. Checks remain incomplete."
    let compact = try compact(reason: reason, executionTarget: "sandbox")
    #expect(compact.desktopMilestoneNote == "Validation command exit unverified")
    #expect(compact.desktopBlockerContext == "Inspect recovery before retrying.")
    #expect(compact.desktopBlockerEvidence == "Source preservation not verified")
    #expect(!compact.needsFleetBlockerDetails)
    #expect(compact.currentFailureDetail == nil)

    let full = try mapped(reason: reason, code: "EXEC_EXIT_UNVERIFIED", status: "review_required",
      attempt: 2, infrastructurePhase: "lint", testStatus: "skip")
    #expect(full.recordedFailureReason == reason)
    #expect(full.desktopMilestoneNote == "Lint command exit unverified")
    #expect(full.desktopBlockerContext == "Inspect recovery before retrying.")
    #expect(full.desktopBlockerEvidence == "Source preservation not verified")
  }

  @Test func fleetFactsExitIdentifiesTheActualOperationBeforeAndAfterHydration() throws {
    for (operation, label) in [
      ("artifact-stat", "Facts artifact existence check"), ("artifact-hash", "Facts artifact hashing"),
      ("command", "Facts command"), ("attachments", "Facts attachment listing")
    ] {
      let reason = "Validation interrupted; exit unverified during \(label): Azure sandbox returned a 403."
      let brief = try compact(reason: reason, executionTarget: "sandbox")
      var body = try fullBody(reason: nil, code: "EXEC_EXIT_UNVERIFIED", status: "review_required",
        attempt: 2, currentAttempt: 1, infrastructurePhase: "facts", testStatus: "skip")
      var validation = try #require(body["lastValidationResult"] as? [String: Any])
      var failure = try #require(validation["infrastructureFailure"] as? [String: Any])
      failure["factOperation"] = operation
      validation["infrastructureFailure"] = failure
      body["lastValidationResult"] = validation
      let full = PodMapper.map(try JSONDecoder().decode(SessionResponse.self, from: JSONSerialization.data(withJSONObject: body)))
      for pod in [brief, full] {
        #expect(pod.desktopMilestoneNote == "\(label) exit unverified")
        #expect(pod.desktopBlockerContext == "Inspect recovery before retrying.")
      }
    }
  }

  @Test func fleetSASTGateAndAttemptTwoTestsWithoutRecordedReason() throws {
    let brief = try compact(reason: nil)
    #expect(brief.desktopMilestoneNote == "Open pod to inspect the blocker.")
    #expect(brief.needsFleetBlockerDetails)
    #expect(brief.desktopBlockerEvidence == "Source preservation not verified")

    let sast = try mapped(reason: nil, code: "", status: "review_required", testStatus: "pass", sastFailed: true)
    #expect(sast.desktopMilestoneNote == "SAST failed")
    #expect(sast.desktopBlockerContext == "Validation attempt 1 · see checks")
    #expect(!sast.needsFleetBlockerDetails)

    let test = try mapped(reason: nil, code: "", status: "review_required", attempt: 2, currentAttempt: 2)
    #expect(test.desktopMilestoneNote == "Test failed")
    #expect(test.desktopBlockerContext == "Validation attempt 2 · see checks")
    #expect(test.recordedFailureReason == nil)
    #expect(!test.needsFleetBlockerDetails)
  }

  @Test func runningWaitingAndHistoricalEvidenceDoNotInheritValidationBlocker() throws {
    let running = try mapped(reason: "Previous attempt failed", code: "", status: "running", activeProgress: true)
    #expect(running.desktopMilestoneNote == "Writing tests")
    #expect(running.desktopBlockerEvidence == nil)
    #expect(!running.needsFleetBlockerDetails)
    let compactRunning = try compact(reason: nil, status: "running")
    #expect(compactRunning.desktopMilestoneNote == "Implementation: Writing tests")
    #expect(compactRunning.desktopBlockerEvidence == nil)

    let waiting = try mapped(reason: nil, code: "", status: "awaiting_input", pendingQuestion: true)
    #expect(waiting.escalationQuestion == "Use the saved result?")
    #expect(waiting.escalationId == "ask-1")
    #expect(waiting.questionActivityCaption != nil)
    #expect(waiting.desktopBlockerContext == nil)
    #expect(!waiting.needsFleetBlockerDetails)
    let compactWaiting = try compact(reason: nil, status: "awaiting_input")
    #expect(compactWaiting.escalationQuestion == "Use the saved result?")
    #expect(!compactWaiting.needsFleetBlockerDetails)

    let historical = try mapped(reason: nil, code: "", status: "review_required", attempt: 1, currentAttempt: 2)
    #expect(historical.desktopMilestoneNote == "Open pod to inspect the blocker.")
    #expect(historical.desktopBlockerContext == nil)
    let badTime = try mapped(reason: nil, code: "", status: "review_required", timestamp: "not a timestamp")
    #expect(badTime.desktopMilestoneNote == "Open pod to inspect the blocker.")
    let lifecycle = try mapped(reason: "Agent failed: exited 137", code: "", status: "review_required")
    #expect(lifecycle.desktopMilestoneNote == "Agent failed: exited 137")
  }

  @Test func failedPRFixRetainsDeliveryGuidance() throws {
    let reason = "Validated fix could not be pushed: remote unavailable"
    var body = try failureBody(stamp: "2026-07-01T00:10:00Z", reason: nil)
    body["mergeBlockReason"] = reason
    body["linkedPodId"] = "original"
    let pod = PodMapper.map(try JSONDecoder().decode(SessionResponse.self, from: JSONSerialization.data(withJSONObject: body)))
    #expect(pod.isFixDeliveryFailure)
    #expect(pod.desktopMilestoneNote == reason)
  }

  @Test func fleetLiveUpdatesAndOlderRESTCannotRestorePreviousHold() async throws {
    try await withPodStoreLifetimeFixture { f in
      let id = "residential-cod"
      let detail = try fullBody(reason: nil, code: "", status: "review_required", attempt: 2, currentAttempt: 2)
      let json = String(decoding: try JSONSerialization.data(withJSONObject: detail), as: UTF8.self)
      let discovery = f.start { await f.store.loadSessions() }
      try await f.next(f.a, "/pods").respond(body: lifetimePage(id: id, hasNext: false,
        status: "review_required", updatedAt: "2026-07-01T00:10:00Z"))
      try await f.next(f.a, "/pods/scores").respond(body: "[]")
      _ = await discovery.value
      #expect(f.store.pods.first?.needsFleetBlockerDetails == true)
      let first = f.start { await f.store.hydrateSessionIfNeeded(id) }
      try await f.next(f.a, "/pods/\(id)").respond(body: json)
      _ = await first.value
      f.store.updateActivity(id, activity: "Stopping post-validation container…")
      #expect(f.store.pods.first?.desktopMilestoneNote == "Test failed")
      let repeated = f.start { await f.store.refreshSession(id) }
      let stale = try await f.next(f.a, "/pods/\(id)")
      f.store.updateStatus(id, to: .running)
      f.store.updateActivity(id, activity: "Fixing tests")
      #expect(f.store.pods.first?.desktopMilestoneNote == "Fixing tests")
      #expect(f.store.pods.first?.desktopBlockerEvidence == nil)
      f.store.updateStatus(id, to: .validating)
      f.store.updateStatus(id, to: .reviewRequired)
      stale.respond(body: json)
      _ = await repeated.value
      #expect(f.store.pods.first?.desktopMilestoneNote == "Open pod to inspect the blocker.")
      #expect(f.store.pods.first?.desktopBlockerContext == nil)
    }
  }

  private func compact(reason: String?, status: String = "review_required", executionTarget: String = "local") throws -> Pod {
    let page = Data(lifetimePage(id: "residential-cod", hasNext: false, status: status).utf8)
    let object = try #require(JSONSerialization.jsonObject(with: page) as? [String: Any])
    let pods = try #require(object["pods"] as? [[String: Any]])
    var body = try #require(pods.first)
    body["failureReason"] = reason.map { $0 as Any } ?? NSNull()
    body["executionTarget"] = executionTarget
    body["progressSummary"] = "Implementation: Writing tests"
    body["finalization"] = finalization(pendingQuestion: status == "awaiting_input")
    if status == "awaiting_input" { body["pendingEscalationSummary"] = "Use the saved result?" }
    return PodMapper.map(try JSONDecoder().decode(CompactPodResponse.self, from: JSONSerialization.data(withJSONObject: body)))
  }

  private func finalization(pendingQuestion: Bool = false) -> [String: Any] {
    var record = ["phase": "finalizing", "agentSettledAt": "2026-07-01T00:03:00Z"]
    if pendingQuestion { record["pendingDecisionId"] = "ask-1" }
    return record
  }

  private func mapped(reason: String?, code: String, status: String = "failed", attempt: Int = 1,
                      currentAttempt: Int = 1, infrastructurePhase: String = "test",
                      timestamp: String = "2026-07-01T00:05:00Z", testStatus: String = "fail",
                      sastFailed: Bool = false, activeProgress: Bool = false, pendingQuestion: Bool = false) throws -> Pod {
    let body = try fullBody(reason: reason, code: code, status: status, attempt: attempt, currentAttempt: currentAttempt,
      infrastructurePhase: infrastructurePhase, timestamp: timestamp, testStatus: testStatus,
      sastFailed: sastFailed, activeProgress: activeProgress, pendingQuestion: pendingQuestion)
    return PodMapper.map(try JSONDecoder().decode(SessionResponse.self, from: JSONSerialization.data(withJSONObject: body)))
  }

  private func fullBody(reason: String?, code: String, status: String, attempt: Int, currentAttempt: Int,
                        infrastructurePhase: String = "test", timestamp: String = "2026-07-01T00:05:00Z",
                        testStatus: String = "fail", sastFailed: Bool = false, activeProgress: Bool = false,
                        pendingQuestion: Bool = false) throws -> [String: Any] {
    var body = try failureBody(stamp: "2026-07-01T00:10:00Z", reason: reason)
    body["status"] = status
    body["runningAt"] = "2026-07-01T00:01:00Z"
    body["validationAttempts"] = currentAttempt
    body["finalization"] = finalization(pendingQuestion: pendingQuestion)
    if activeProgress {
      body["progress"] = ["phase": "implementation", "currentPhase": 2, "totalPhases": 4, "description": "Writing tests"]
    }
    if pendingQuestion {
      body["pendingEscalation"] = ["id": "ask-1", "podId": "residential-cod", "type": "ask_human",
        "timestamp": "2026-07-01T00:06:00Z", "payload": ["question": "Use the saved result?"]]
    }
    var validation: [String: Any] = [
      "podId": "residential-cod", "attempt": attempt, "timestamp": timestamp, "overall": "fail", "duration": 1,
      "smoke": ["status": "skip", "build": ["status": "skip", "output": "", "duration": 0],
                "health": ["status": "skip", "url": "", "duration": 0], "pages": []],
      "test": ["status": testStatus, "duration": 1],
      "advisoryBrowserQa": ["status": "fail", "reasoning": "advisory only", "observations": [], "screenshots": []]
    ]
    if sastFailed {
      validation["sast"] = ["status": "fail", "output": "Security gate failed", "duration": 2]
    }
    if !code.isEmpty {
      var failure: [String: Any] = ["phase": infrastructurePhase, "code": code, "message": "infrastructure", "retryable": false]
      if code == "TIMEOUT" { failure["execution"] = ["cause": "timeout", "cleanup": "confirmed"] }
      validation["infrastructureFailure"] = failure
    }
    body["lastValidationResult"] = validation
    return body
  }
}

private func failureBody(stamp: String, reason: String?) throws -> [String: Any] {
  var body = try #require(JSONSerialization.jsonObject(with: Data(lifetimePod(id: "residential-cod").utf8)) as? [String: Any])
  body["status"] = "failed"
  body["updatedAt"] = stamp
  body["failureReason"] = reason.map { $0 as Any } ?? NSNull()
  return body
}

private func failurePod(stamp: String, reason: String?) throws -> String {
  String(decoding: try JSONSerialization.data(withJSONObject: failureBody(stamp: stamp, reason: reason)), as: UTF8.self)
}
