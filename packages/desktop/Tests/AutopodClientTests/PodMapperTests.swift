import Foundation
import Testing
@testable import AutopodClient
@testable import AutopodDesktop
import AutopodUI

@Test func decodesTaskSummaryFactDeviations() throws {
  let json = """
  {
    "actualSummary": "Implemented the desktop memory client.",
    "deviations": [],
    "factEvidence": null,
    "factDeviations": [
      {
        "factId": "fact-memory-response-decode",
        "action": "waive",
        "reason": "The Linux verifier image has no Swift toolchain.",
        "whyImpossible": "swift exits 127 in the validation container.",
        "decision": null,
        "replacement": null
      }
    ]
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(TaskSummaryResponse.self, from: json)

  #expect(response.factDeviations?.count == 1)
  #expect(response.factDeviations?.first?.factId == "fact-memory-response-decode")
  #expect(response.factDeviations?.first?.action == "waive")
}

@Test func mapsBudgetPauseReason() throws {
  let json = """
  {
    "id": "feat-oauth-a1b2",
    "profileName": "profile-uuid",
    "profileDisplay": { "id": "profile-uuid", "name": "Works Claude", "state": "active" },
    "task": "Add OAuth login",
    "status": "paused",
    "pauseReason": "budget",
    "lastRecoveryTrigger": "restart",
    "lastCorrectionMessage": "Recovery paused: task execution ownership remains unresolved.",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/oauth",
    "containerId": "abc123",
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": "2026-04-01T09:00:35Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 5,
    "linesAdded": 89,
    "linesRemoved": 12,
    "previewUrl": "http://localhost:3001",
    "prUrl": null,
    "plan": { "summary": "Add OAuth flow", "steps": ["Setup", "Implement"] },
    "progress": { "phase": "implementation", "description": "Writing routes", "currentPhase": 3, "totalPhases": 5 },
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": {
      "agentMode": "auto",
      "output": "pr",
      "validate": true,
      "advisoryBrowserQaEnabled": true,
      "promotable": false
    },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 15000,
    "outputTokens": 3000,
    "costUsd": 0.42,
    "commitCount": 2,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let pod = PodMapper.map(try JSONDecoder().decode(SessionResponse.self, from: json))
  #expect(pod.status == .paused)
  #expect(pod.pauseReason == "budget")
}

@Test func mapsRunningSession() throws {
  let json = """
  {
    "id": "feat-oauth-a1b2",
    "profileName": "profile-uuid",
    "profileDisplay": { "id": "profile-uuid", "name": "Works Claude", "state": "active" },
    "task": "Add OAuth login",
    "status": "running",
    "lastRecoveryTrigger": "restart",
    "lastCorrectionMessage": "Recovery paused: task execution ownership remains unresolved.",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/oauth",
    "containerId": "abc123",
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": "2026-04-01T09:00:35Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 5,
    "linesAdded": 89,
    "linesRemoved": 12,
    "previewUrl": "http://localhost:3001",
    "prUrl": null,
    "plan": { "summary": "Add OAuth flow", "steps": ["Setup", "Implement"] },
    "progress": { "phase": "implementation", "description": "Writing routes", "currentPhase": 3, "totalPhases": 5 },
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": {
      "agentMode": "auto",
      "output": "pr",
      "validate": true,
      "advisoryBrowserQaEnabled": true,
      "promotable": false
    },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 15000,
    "outputTokens": 3000,
    "costUsd": 0.42,
    "commitCount": 2,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.id == "feat-oauth-a1b2")
  #expect(pod.profileName == "profile-uuid")
  #expect(pod.profileLabel == "Works Claude")
  #expect(pod.profileDisplay?.id == "profile-uuid")
  #expect(pod.status == .running)
  #expect(pod.latestActivity == "Recovery paused: task execution ownership remains unresolved.")
  #expect(pod.plan?.summary == "Add OAuth flow")
  #expect(pod.outputMode == .pr)
  #expect(pod.branch == "feat/oauth")
  #expect(pod.task == "Add OAuth login")
  #expect(pod.diffStats?.added == 89)
  #expect(pod.diffStats?.removed == 12)
  #expect(pod.diffStats?.files == 5)
  #expect(pod.phase?.current == 3)
  #expect(pod.phase?.total == 5)
  #expect(pod.containerUrl?.absoluteString == "http://localhost:3001")
  #expect(pod.costUsd == 0.42)
  #expect(pod.commitCount == 2)
  #expect(pod.isWorkspace == false)
  #expect(pod.pod.advisoryBrowserQaEnabled == true)

  #expect(pod.runningAt == PodMapper.parseDate("2026-04-01T09:00:35Z"))
}

@Test func mapsNullRunningAt() throws {
  let json = """
  {
    "id": "pod-null-rat",
    "profileName": "my-app",
    "task": "test",
    "status": "running",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/x",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": null,
    "completedAt": null,
    "updatedAt": "2026-04-01T09:00:10Z",
    "userId": "user-1",
    "filesChanged": 0,
    "linesAdded": 0,
    "linesRemoved": 0,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 0,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.runningAt == nil)
}

@Test func decodesAndMapsReadinessReview() throws {
  let json = """
  {
    "id": "pod-ready-1",
    "profileName": "my-app",
    "task": "Ship readiness",
    "status": "validated",
    "model": "gpt-5",
    "runtime": "codex",
    "executionTarget": "local",
    "branch": "feature/readiness",
    "containerId": null,
    "worktreePath": "/tmp/worktree",
    "validationAttempts": 1,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": null,
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 1,
    "linesAdded": 2,
    "linesRemoved": 0,
    "previewUrl": null,
    "prUrl": "https://example.test/pr/1",
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": {
      "agentMode": "auto",
      "output": "pr",
      "validate": true,
      "promotable": false
    },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 1,
    "lastCommitAt": null,
    "readinessReview": {
      "status": "risky",
      "summary": "Validation is blocked.",
      "computedAt": "2026-04-01T10:00:00Z",
      "scope": "pod",
      "areas": [
        {
          "area": "validation",
          "status": "risky",
          "title": "Validation",
          "summary": "Blocking validation failed.",
          "sourceRefs": [{ "kind": "validation", "label": "Validation", "id": "latest" }]
        },
        {
          "area": "security",
          "status": "ready",
          "title": "Security",
          "summary": "No blocking findings.",
          "sourceRefs": []
        }
      ],
      "findings": [
        {
          "id": "validation-failed",
          "area": "validation",
          "severity": "error",
          "title": "Validation failed",
          "detail": "Tests failed in the latest blocking validation.",
          "sourceRefs": [{ "kind": "validation", "label": "Validation", "id": "latest" }]
        }
      ],
      "approval": {
        "approvedAt": "2026-04-01T10:05:00Z",
        "approvedBy": "operator",
        "statusAtApproval": "risky",
        "scope": "pod",
        "seriesId": null,
        "reason": "Known test harness issue."
      }
    }
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.readinessReview?.status == .risky)
  #expect(pod.readinessReview?.status.requiresApprovalReason == true)
  #expect(pod.readinessReview?.areas.first?.area == .validation)
  #expect(pod.readinessReview?.areas.first?.sourceRefs.first?.detailTab == .validation)
  #expect(pod.readinessReview?.findings.first?.severity == .error)
  #expect(pod.readinessReview?.approval?.reason == "Known test harness issue.")
}

@Test func seriesReadinessRollupUsesMemberSnapshots() {
  let readyReview = ReadinessReview(
    status: .ready,
    summary: "Ready.",
    computedAt: Date(timeIntervalSince1970: 10),
    areas: [
      ReadinessAreaReview(
        area: .validation,
        status: .ready,
        title: "Validation",
        summary: "Passed.",
        sourceRefs: []
      ),
    ],
    findings: []
  )
  let reviewFinding = ReadinessFinding(
    id: "security-warning",
    area: .security,
    severity: .warning,
    title: "Security warning",
    detail: "Scanner reported a warning.",
    sourceRefs: [ReadinessSourceRef(kind: .evidence, label: "Evidence")]
  )
  let needsReview = ReadinessReview(
    status: .needsReview,
    summary: "Security warning.",
    computedAt: Date(timeIntervalSince1970: 20),
    areas: [
      ReadinessAreaReview(
        area: .security,
        status: .needsReview,
        title: "Security",
        summary: "Warning.",
        sourceRefs: []
      ),
    ],
    findings: [reviewFinding]
  )
  let owner = Pod(
    id: "05-final",
    status: .validated,
    pod: PodConfig(agentMode: .auto, output: .pr),
    branch: "feature/readiness",
    profileName: "autopod-self",
    model: "gpt-5",
    startedAt: Date(timeIntervalSince1970: 30),
    seriesId: "series-1",
    readinessReview: readyReview
  )
  let member = Pod(
    id: "01-backend",
    status: .validated,
    pod: PodConfig(agentMode: .auto, output: .branch),
    branch: "feature/readiness-backend",
    profileName: "autopod-self",
    model: "gpt-5",
    startedAt: Date(timeIntervalSince1970: 5),
    seriesId: "series-1",
    readinessReview: needsReview
  )

  let rollup = SeriesReadinessReview.rollup(for: owner, seriesPods: [member, owner])

  #expect(rollup?.status == .needsReview)
  #expect(rollup?.members.count == 2)
  #expect(rollup?.findings.first?.title == "01-backend: Security warning")
  #expect(rollup?.summary == "1 finding(s) across 1 of 2 pod(s).")
}

@Test func seriesReadinessUsesDaemonScopedSnapshotWithoutMembers() {
  let seriesReview = ReadinessReview(
    status: .waived,
    summary: "Validation was waived across the series.",
    computedAt: Date(timeIntervalSince1970: 40),
    scope: .series,
    areas: [
      ReadinessAreaReview(
        area: .validation,
        status: .waived,
        title: "Validation",
        summary: "Waived.",
        sourceRefs: [ReadinessSourceRef(kind: .validation, label: "Validation")]
      ),
    ],
    findings: [
      ReadinessFinding(
        id: "validation-waiver",
        area: .validation,
        severity: .warning,
        title: "Validation waiver recorded",
        detail: "Operator accepted missing proof.",
        sourceRefs: [ReadinessSourceRef(kind: .validation, label: "Validation")]
      ),
    ],
    approval: ReadinessApproval(
      approvedAt: Date(timeIntervalSince1970: 45),
      approvedBy: "operator",
      statusAtApproval: .waived,
      scope: .series,
      seriesId: "series-2",
      reason: "Known external outage."
    )
  )
  let owner = Pod(
    id: "05-final",
    status: .validated,
    pod: PodConfig(agentMode: .auto, output: .pr),
    branch: "feature/readiness",
    profileName: "autopod-self",
    model: "gpt-5",
    startedAt: Date(timeIntervalSince1970: 30),
    seriesId: "series-2",
    readinessReview: seriesReview
  )

  let rollup = SeriesReadinessReview.rollup(for: owner, seriesPods: [])

  #expect(rollup?.status == .waived)
  #expect(rollup?.seriesId == "series-2")
  #expect(rollup?.summary == "Validation was waived across the series.")
  #expect(rollup?.members.first?.id == "05-final")
  #expect(rollup?.members.first?.status == .waived)
}

@Test func readinessAvailabilityStatusesAreNotApprovable() {
  #expect(ReadinessStatus.ready.canApproveFromReadinessTab == true)
  #expect(ReadinessStatus.needsReview.canApproveFromReadinessTab == true)
  #expect(ReadinessStatus.risky.canApproveFromReadinessTab == true)
  #expect(ReadinessStatus.waived.canApproveFromReadinessTab == true)
  #expect(ReadinessStatus.notAvailable.canApproveFromReadinessTab == false)
  #expect(ReadinessStatus.notApplicable.canApproveFromReadinessTab == false)
}

@Test func mapsMissingRunningAt() throws {
  let json = """
  {
    "id": "pod-missing-rat",
    "profileName": "my-app",
    "task": "test",
    "status": "running",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/x",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:00:10Z",
    "userId": "user-1",
    "filesChanged": 0,
    "linesAdded": 0,
    "linesRemoved": 0,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 0,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.runningAt == nil)
}

@Test func mapsPrFixContextFromLinkedPodId() throws {
  let json = """
  {
    "id": "passing-puffin",
    "profileName": "teamplanner-agent",
    "task": "[PR FIX] Fix review findings",
    "status": "running",
    "model": "sonnet",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feature/persistent-tuna",
    "containerId": "container-1",
    "worktreePath": "/tmp/worktree",
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": "2026-04-01T09:00:35Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 5,
    "linesAdded": 89,
    "linesRemoved": 12,
    "previewUrl": null,
    "prUrl": "https://example.test/pr/1",
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": "main",
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 15000,
    "outputTokens": 3000,
    "costUsd": 0.42,
    "commitCount": 2,
    "lastCommitAt": null,
    "linkedPodId": "crowded-muskox",
    "prFixAttempts": 3,
    "maxPrFixAttempts": 3,
    "fixIteration": 2
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.linkedSessionId == "crowded-muskox")
  #expect(pod.isPrFixPod)
  #expect(pod.prFixAttempts == 3)
  #expect(pod.maxPrFixAttempts == 3)
  #expect(pod.fixIteration == 2)
  #expect(pod.prFixLifecycleLabel == "Fix pod for crowded-muskox · PR fix attempt 3/3 · iteration 2")
}

@Test func mapsParentPrFixContextAndLegacyLinkedSessionId() throws {
  let json = """
  {
    "id": "crowded-muskox",
    "profileName": "teamplanner-agent",
    "task": "Migrate WorkPackages",
    "status": "merge_pending",
    "model": "sonnet",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feature/persistent-tuna",
    "containerId": null,
    "worktreePath": "/tmp/worktree",
    "validationAttempts": 1,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": null,
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 5,
    "linesAdded": 89,
    "linesRemoved": 12,
    "previewUrl": null,
    "prUrl": "https://example.test/pr/1",
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": "main",
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 15000,
    "outputTokens": 3000,
    "costUsd": 0.42,
    "commitCount": 2,
    "lastCommitAt": null,
    "linkedSessionId": "legacy-parent",
    "prFixAttempts": 2,
    "maxPrFixAttempts": 3,
    "fixPodId": "passing-puffin",
    "fixIteration": 0
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.linkedSessionId == "legacy-parent")
  #expect(pod.isPrFixPod)
  #expect(pod.fixPodId == "passing-puffin")
  #expect(pod.prFixAttempts == 2)
  #expect(pod.maxPrFixAttempts == 3)
  #expect(pod.prFixLifecycleLabel == "Fix pod for legacy-parent · PR fix attempt 2/3")
}

@Test func mapsAwaitingInputWithEscalation() throws {
  let json = """
  {
    "id": "test-esc",
    "profileName": "webapp",
    "task": "Build login",
    "status": "awaiting_input",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/login",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": {
      "id": "esc-1",
      "podId": "test-esc",
      "type": "ask_human",
      "timestamp": "2026-04-01T09:10:00Z",
      "payload": { "question": "Which auth provider?", "options": ["Google", "GitHub"] },
      "response": null
    },
    "escalationCount": 1,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:00Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:10:00Z",
    "userId": "user-1",
    "filesChanged": 0,
    "linesAdded": 0,
    "linesRemoved": 0,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 5000,
    "outputTokens": 1000,
    "costUsd": 0.1,
    "commitCount": 0,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.status == .awaitingInput)
  #expect(pod.escalationQuestion == "Which auth provider?")
}

@Test func mapsValidationOverrideFindingProvenance() throws {
  let json = """
  {
    "id": "validation-review",
    "profileName": "webapp",
    "task": "Fix validation",
    "status": "awaiting_input",
    "model": "terra",
    "runtime": "codex",
    "executionTarget": "sandbox",
    "branch": "agent/fix-validation",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 2,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": {
      "id": "esc-validation",
      "podId": "validation-review",
      "type": "validation_override",
      "timestamp": "2026-08-08T09:00:00Z",
      "payload": {
        "attempt": 2,
        "maxAttempts": 3,
        "findings": [
          {"id":"review:current","source":"task_review","description":"Current defect","provenance":"current","reviewedHead":"abcdef123456","diffHash":"1234567890abcdef"},
          {"id":"review:carried","source":"task_review","description":"Old unresolved defect","provenance":"carried"},
          {"id":"req:human","source":"requirements_check","description":"Verify on macOS","provenance":"human_requirement"}
        ],
        "adjudication": {
          "reviewedHead": "abcdef123456",
          "diffHash": "1234567890abcdef",
          "candidateFindingIds": ["review:current", "review:carried"],
          "confirmedFindingIds": ["review:current"]
        }
      },
      "response": null
    },
    "escalationCount": 1,
    "skipValidation": false,
    "createdAt": "2026-08-08T08:00:00Z",
    "startedAt": "2026-08-08T08:00:00Z",
    "completedAt": null,
    "updatedAt": "2026-08-08T09:00:00Z",
    "userId": "user-1",
    "filesChanged": 2,
    "linesAdded": 20,
    "linesRemoved": 4,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": {"agentMode":"auto","output":"pr","validate":true,"promotable":false},
    "baseBranch": "main",
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 1,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)
  let message = try #require(pod.escalationQuestion)

  #expect(message.contains("1 current, 1 historical, 1 human-review"))
  #expect(message.contains("[Current — independently confirmed] Current defect"))
  #expect(message.contains("[Historical — awaiting closure] Old unresolved defect"))
  #expect(message.contains("[Human review] Verify on macOS"))
  #expect(message.contains("HEAD abcdef1 · diff 1234567890ab"))
}

@Test func mapsRequestCredentialEscalationReason() throws {
  let json = """
  {
    "id": "test-credential",
    "profileName": "webapp",
    "task": "Push branch",
    "status": "awaiting_input",
    "model": "sonnet",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/credential",
    "containerId": null,
    "worktreePath": "/tmp/worktree",
    "validationAttempts": 1,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": {
      "id": "esc-credential",
      "podId": "test-credential",
      "type": "request_credential",
      "timestamp": "2026-05-20T09:56:24Z",
      "payload": {
        "service": "ado",
        "reason": "git push was rejected by ADO. Repair the daemon Azure CLI identity, then resume the pod.",
        "source": "host_push"
      },
      "response": null
    },
    "escalationCount": 1,
    "skipValidation": false,
    "createdAt": "2026-05-20T09:00:00Z",
    "startedAt": "2026-05-20T09:00:00Z",
    "completedAt": null,
    "updatedAt": "2026-05-20T09:56:24Z",
    "userId": "user-1",
    "filesChanged": 4,
    "linesAdded": 20,
    "linesRemoved": 8,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 5000,
    "outputTokens": 1000,
    "costUsd": 0.1,
    "commitCount": 1,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.status == .awaitingInput)
  #expect(pod.escalationType == "request_credential")
  #expect(pod.escalationQuestion?.contains("daemon Azure CLI identity") == true)
}

@Test func mapsWorkspaceSession() throws {
  let json = """
  {
    "id": "ws-1",
    "profileName": "my-app",
    "task": "",
    "status": "running",
    "model": "—",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "plan/auth",
    "containerId": "ws-abc",
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": true,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:00Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:00:00Z",
    "userId": "user-1",
    "filesChanged": 3,
    "linesAdded": 15,
    "linesRemoved": 0,
    "previewUrl": "http://localhost:3003",
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "workspace",
    "options": { "agentMode": "interactive", "output": "branch", "validate": false, "promotable": true },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 0,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.isWorkspace == true)
  #expect(pod.outputMode == .workspace)
  #expect(pod.containerUrl?.absoluteString == "http://localhost:3003")
}

@Test func mapsPodConfigFromResponse() throws {
  // When `pod` is present, it wins over the legacy `outputMode` string.
  let json = """
  {
    "id": "pod-test",
    "profileName": "my-app",
    "task": "Interactive pod with PR output",
    "status": "running",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/x",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:00Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:00:00Z",
    "userId": "user-1",
    "filesChanged": 0,
    "linesAdded": 0,
    "linesRemoved": 0,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "workspace",
    "options": { "agentMode": "interactive", "output": "pr", "validate": false, "promotable": true },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 0,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.pod.agentMode == .interactive)
  #expect(pod.pod.output == .pr)
  #expect(pod.pod.validate == false)
  #expect(pod.pod.promotable == true)
  #expect(pod.isWorkspace == true)
  #expect(pod.isPromotable == true)
}

/// Regression guard: {interactive, artifact} must round-trip cleanly. Prior to
/// the PodResponse CodingKeys fix the wire field `options` was ignored and the
/// mapper fell back to `outputMode='workspace'`, which coerced the output to
/// `branch` — hiding artifact pods as branch pods and blocking the Markdown tab.
@Test func mapsInteractiveArtifactPodWithArtifactsPath() throws {
  let json = """
  {
    "id": "research-pod",
    "profileName": "ctx",
    "task": "plan the thing",
    "status": "complete",
    "model": "sonnet",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "research/research-pod",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": true,
    "createdAt": "2026-04-21T20:00:00Z",
    "startedAt": "2026-04-21T20:00:00Z",
    "completedAt": "2026-04-21T21:00:00Z",
    "updatedAt": "2026-04-21T21:00:00Z",
    "userId": "user-1",
    "filesChanged": 2,
    "linesAdded": 1639,
    "linesRemoved": 0,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "workspace",
    "options": { "agentMode": "interactive", "output": "artifact", "validate": false, "promotable": true },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 0,
    "lastCommitAt": null,
    "artifactsPath": "/Users/ewi/.autopod-data/artifacts/research-pod"
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.pod.agentMode == .interactive)
  #expect(pod.pod.output == .artifact)
  #expect(pod.isWorkspace == true)
  #expect(pod.artifactsPath == "/Users/ewi/.autopod-data/artifacts/research-pod")
}

// MARK: - Screenshot ref tests (brief 03-desktop)

/// Decoder round-trip: a ScreenshotRefResponse decodes its three fields correctly.
@Test func decodesScreenshotRefResponse() throws {
  let json = """
  {
    "url": "/pods/abc12345/screenshots/smoke/root.png",
    "source": "smoke",
    "path": "/root"
  }
  """.data(using: .utf8)!

  let ref = try JSONDecoder().decode(ScreenshotRefResponse.self, from: json)
  #expect(ref.url == "/pods/abc12345/screenshots/smoke/root.png")
  #expect(ref.source == "smoke")
  #expect(ref.path == "/root")
}

/// Decoder absent fields: a page with no `screenshot` key → nil; empty screenshots array → empty.
@Test func decodesAbsentScreenshotFields() throws {
  // PageResultResponse without screenshot field
  let pageJson = """
  {
    "path": "/root",
    "status": "pass",
    "consoleErrors": [],
    "assertions": [],
    "loadTime": 120
  }
  """.data(using: .utf8)!
  let page = try JSONDecoder().decode(PageResultResponse.self, from: pageJson)
  #expect(page.screenshot == nil)

  // TaskReviewResponse with empty screenshots array
  let reviewJson = """
  {
    "status": "pass",
    "reasoning": "All good",
    "issues": [],
    "model": "claude",
    "screenshots": [],
    "diff": ""
  }
  """.data(using: .utf8)!
  let review = try JSONDecoder().decode(TaskReviewResponse.self, from: reviewJson)
  #expect(review.screenshots.isEmpty)
}

@Test func podMapperPropagatesCurrentReviewCouncil() throws {
  let sessionJson = """
  {"id":"lonely-panther","profileName":"autopod-self","task":"Gate 3","status":"complete","model":"m","runtime":"codex","executionTarget":"local","branch":"feat/council","containerId":null,"worktreePath":null,"validationAttempts":1,"maxValidationAttempts":3,"lastValidationResult":{"podId":"lonely-panther","attempt":1,"timestamp":"2026-08-04T00:00:00Z","smoke":{"status":"pass","build":{"status":"pass","output":"","duration":1},"health":{"status":"pass","url":"http://x","responseCode":200,"duration":1},"pages":[]},"taskReview":{"status":"pass","reasoning":"x","issues":[],"model":"m","screenshots":[],"diff":"","reviewBatch":{"id":"current-packet","diffHash":"d","reviewedHead":"h","promptVersion":"p","schemaVersion":"s","model":"m","axes":[],"candidates":[],"initialFindings":[],"accepted":[],"rejected":[],"merged":[],"synthesis":"model","durationMs":1}},"overall":"pass","duration":2},"pendingEscalation":null,"escalationCount":0,"skipValidation":false,"createdAt":"2026-08-04T00:00:00Z","startedAt":"2026-08-04T00:00:00Z","completedAt":"2026-08-04T00:01:00Z","updatedAt":"2026-08-04T00:01:00Z","userId":"u","filesChanged":1,"linesAdded":1,"linesRemoved":0,"previewUrl":null,"prUrl":null,"plan":null,"progress":null,"claudeSessionId":null,"outputMode":"pr","options":{"agentMode":"auto","output":"pr","validate":true},"baseBranch":"main","recoveryWorktreePath":null,"lastHeartbeatAt":null,"inputTokens":0,"outputTokens":0,"costUsd":0,"commitCount":1,"lastCommitAt":null}
  """.data(using: .utf8)!
  let response = try JSONDecoder().decode(SessionResponse.self, from: sessionJson)
  #expect(PodMapper.map(response).validationChecks?.reviewCouncil?.id == "current-packet")
}

/// Mapper URL resolution: the daemon's relative URL is resolved against the provided base URL.
@Test func mapperResolvesScreenshotURL() throws {
  let sessionJson = """
  {
    "id": "abc12345",
    "profileName": "app",
    "task": "Build feature",
    "status": "complete",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/x",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 1,
    "maxValidationAttempts": 3,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:00Z",
    "completedAt": "2026-04-01T09:10:00Z",
    "updatedAt": "2026-04-01T09:10:00Z",
    "userId": "user-1",
    "filesChanged": 0,
    "linesAdded": 0,
    "linesRemoved": 0,
    "previewUrl": null,
    "prUrl": null,
    "plan": null,
    "progress": null,
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 0,
    "outputTokens": 0,
    "costUsd": 0,
    "commitCount": 1,
    "lastCommitAt": null,
    "lastValidationResult": {
      "podId": "abc12345",
      "attempt": 1,
      "timestamp": "2026-04-01T09:08:00Z",
      "overall": "pass",
      "duration": 30000,
      "smoke": {
        "status": "pass",
        "build": { "status": "pass", "output": "", "duration": 5000 },
        "health": { "status": "pass", "url": "http://localhost:3001", "responseCode": 200, "duration": 200 },
        "pages": [
          {
            "path": "/root",
            "status": "pass",
            "consoleErrors": [],
            "assertions": [],
            "loadTime": 300,
            "screenshot": {
              "url": "/pods/abc12345/screenshots/smoke/root.png",
              "source": "smoke",
              "path": "/root"
            }
          }
        ]
      }
    }
  }
  """.data(using: .utf8)!

  let baseURL = URL(string: "http://127.0.0.1:3100")!
  let response = try JSONDecoder().decode(SessionResponse.self, from: sessionJson)
  let pod = PodMapper.map(response, baseURL: baseURL)

  let screenshot = pod.validationChecks?.proofOfWorkScreenshots?.first
  #expect(screenshot != nil)
  #expect(screenshot?.url.absoluteString == "http://127.0.0.1:3100/pods/abc12345/screenshots/smoke/root.png")
  #expect(screenshot?.source == .smoke)
  #expect(screenshot?.label == "/root")
}

/// Set ordering: smoke → ac → review refs from a full validation result map through in canonical order.
@Test func mapperPreservesScreenshotSetOrdering() throws {
  let sessionJson = """
  {
    "id": "ord-test",
    "profileName": "app",
    "task": "Test ordering",
    "status": "complete",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/ord",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 1,
    "maxValidationAttempts": 3,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:00Z",
    "completedAt": "2026-04-01T09:10:00Z",
    "updatedAt": "2026-04-01T09:10:00Z",
    "userId": "user-1",
    "filesChanged": 0, "linesAdded": 0, "linesRemoved": 0,
    "previewUrl": null, "prUrl": null,
    "plan": null, "progress": null,
    "claudeSessionId": null, "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": null, "recoveryWorktreePath": null, "lastHeartbeatAt": null,
    "inputTokens": 0, "outputTokens": 0, "costUsd": 0, "commitCount": 0, "lastCommitAt": null,
    "lastValidationResult": {
      "podId": "ord-test",
      "attempt": 1,
      "timestamp": "2026-04-01T09:08:00Z",
      "overall": "pass",
      "duration": 10000,
      "smoke": {
        "status": "pass",
        "build": { "status": "pass", "output": "", "duration": 1000 },
        "health": { "status": "pass", "url": "http://localhost:3001", "responseCode": 200, "duration": 100 },
        "pages": [
          {
            "path": "/about",
            "status": "pass",
            "consoleErrors": [],
            "assertions": [],
            "loadTime": 100,
            "screenshot": { "url": "/pods/ord-test/screenshots/smoke/about.png", "source": "smoke", "path": "/about" }
          },
          {
            "path": "/root",
            "status": "pass",
            "consoleErrors": [],
            "assertions": [],
            "loadTime": 90,
            "screenshot": { "url": "/pods/ord-test/screenshots/smoke/root.png", "source": "smoke", "path": "/root" }
          }
        ]
      },
      "factValidation": {
        "status": "pass",
        "results": [
          {
            "factId": "fact-page",
            "proves": ["page"],
            "kind": "browser-test",
            "artifactPath": "tests/fact.spec.ts",
            "command": "node fact.mjs",
            "passed": true,
            "reasoning": "Fact passed.",
            "attachments": [
              {
                "kind": "screenshot",
                "path": ".autopod/evidence/fact-page/screenshot.png",
                "screenshot": {
                  "url": "/pods/ord-test/screenshots/fact/fact-page-0-screenshot.png",
                  "source": "fact",
                  "path": ".autopod/evidence/fact-page/screenshot.png"
                }
              }
            ]
          }
        ]
      },
      "taskReview": {
        "status": "pass",
        "reasoning": "good",
        "issues": [],
        "model": "claude",
        "diff": "",
        "screenshots": [
          { "url": "/pods/ord-test/screenshots/review/0.png", "source": "review", "path": "0" }
        ]
      }
    }
  }
  """.data(using: .utf8)!

  let baseURL = URL(string: "http://127.0.0.1:3100")!
  let response = try JSONDecoder().decode(SessionResponse.self, from: sessionJson)
  let pod = PodMapper.map(response, baseURL: baseURL)

  // proofOfWorkScreenshots = smoke + fact screenshots, in validation order.
  let pow = pod.validationChecks?.proofOfWorkScreenshots
  #expect(pow?.count == 3)
  #expect(pow?.first?.source == .smoke)
  #expect(pow?.first?.label == "/about")  // first page in JSON
  #expect(pow?[1].label == "/root")
  #expect(pow?.last?.source == .fact)

  // Review screenshots
  let reviewShots = pod.validationChecks?.taskReviewScreenshots
  #expect(reviewShots?.count == 1)
  #expect(reviewShots?.first?.source == .review)

  // Combined canonical ordering (mirrors ValidationTab.screenshotSet: smoke -> fact -> review).
  // This is the array the lightbox receives for arrow-key navigation.
  let combined: [ScreenshotRef] =
    (pod.validationChecks?.proofOfWorkScreenshots ?? []) +
    (pod.validationChecks?.taskReviewScreenshots ?? [])
  #expect(combined.count == 4)
  #expect(combined.map(\.source) == [.smoke, .smoke, .fact, .review])
  #expect(combined[0].label == "/about")
  #expect(combined[1].label == "/root")
  #expect(combined[2].label == ".autopod/evidence/fact-page/screenshot.png")
  #expect(combined[3].label == "0")
}

@Test func mapperMapsAdvisoryQaWithoutAffectingValidationOutcome() throws {
  let sessionJson = """
  {
    "id": "advisory-test",
    "profileName": "app",
    "task": "Test advisory QA",
    "status": "complete",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/advisory",
    "containerId": null,
    "worktreePath": null,
    "validationAttempts": 1,
    "maxValidationAttempts": 3,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:00Z",
    "completedAt": "2026-04-01T09:10:00Z",
    "updatedAt": "2026-04-01T09:10:00Z",
    "userId": "user-1",
    "filesChanged": 0, "linesAdded": 0, "linesRemoved": 0,
    "previewUrl": null, "prUrl": null,
    "plan": null, "progress": null,
    "claudeSessionId": null, "outputMode": "pr",
    "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
    "baseBranch": null, "recoveryWorktreePath": null, "lastHeartbeatAt": null,
    "inputTokens": 0, "outputTokens": 0, "costUsd": 0, "commitCount": 0, "lastCommitAt": null,
    "lastValidationResult": {
      "podId": "advisory-test",
      "attempt": 1,
      "timestamp": "2026-04-01T09:08:00Z",
      "overall": "pass",
      "duration": 10000,
      "smoke": {
        "status": "pass",
        "build": { "status": "pass", "output": "", "duration": 1000 },
        "health": { "status": "pass", "url": "http://localhost:3001", "responseCode": 200, "duration": 100 },
        "pages": [
          {
            "path": "/",
            "status": "pass",
            "consoleErrors": [],
            "assertions": [],
            "loadTime": 90,
            "screenshot": { "url": "/pods/advisory-test/screenshots/smoke/root.png", "source": "smoke", "path": "/" }
          }
        ]
      },
      "test": { "status": "pass", "duration": 120, "stdout": "", "stderr": "" },
      "lint": { "status": "pass", "output": "", "duration": 20 },
      "sast": { "status": "pass", "output": "", "duration": 25 },
      "factValidation": { "status": "pass", "results": [] },
      "taskReview": {
        "status": "pass",
        "reasoning": "good",
        "issues": [],
        "model": "claude",
        "diff": "",
        "screenshots": []
      },
      "advisoryBrowserQa": {
        "status": "error",
        "reasoning": "Advisory QA found a non-blocking browser concern.",
        "model": "gpt-5",
        "durationMs": 3000,
        "observations": [
          {
            "id": "advisory-1",
            "scenarioId": "scenario-home",
            "status": "fail",
            "summary": "Hero overflows on mobile",
            "details": "The heading wraps into the toolbar.",
            "screenshots": [
              {
                "url": "/pods/advisory-test/screenshots/advisory/advisory-0.png",
                "source": "advisory",
                "path": "advisory-0"
              }
            ],
            "suggestedFacts": ["Add a mobile viewport fact."]
          }
        ],
        "screenshots": [
          {
            "url": "/pods/advisory-test/screenshots/advisory/advisory-0.png",
            "source": "advisory",
            "path": "advisory-0"
          }
        ]
      }
    }
  }
  """.data(using: .utf8)!

  let baseURL = URL(string: "http://127.0.0.1:3100")!
  let response = try JSONDecoder().decode(SessionResponse.self, from: sessionJson)
  let pod = PodMapper.map(response, baseURL: baseURL)
  let checks = try #require(pod.validationChecks)
  let advisory = try #require(checks.advisoryQa)

  #expect(advisory.status == "error")
  #expect(advisory.observations.first?.summary == "Hero overflows on mobile")
  #expect(advisory.screenshots.first?.source == .advisory)
  #expect(
    advisory.screenshots.first?.url.absoluteString
      == "http://127.0.0.1:3100/pods/advisory-test/screenshots/advisory/advisory-0.png"
  )
  #expect(checks.allPassed == true)
  #expect(checks.validationPhaseCount == 9)
}

@Test func validationChecksExcludeAdvisoryQaFromPhaseCounts() {
  let advisory = AdvisoryQaDetail(
    status: "error",
    reasoning: "Non-blocking advisory issue.",
    model: "gpt-5",
    durationMs: 1200,
    observations: [],
    screenshots: []
  )
  let checks = ValidationChecks(
    smoke: true,
    tests: true,
    lint: true,
    sast: true,
    review: true,
    healthCheck: HealthCheckDetail(
      status: "pass",
      url: "http://localhost:3000/health",
      responseCode: 200,
      duration: 12,
      responseBody: nil
    ),
    pages: [
      PageDetail(
        path: "/",
        status: "pass",
        consoleErrors: [],
        assertions: [],
        loadTime: 25,
        screenshot: nil
      )
    ],
    factValidation: true,
    advisoryQa: advisory
  )

  #expect(checks.allPassed == true)
  #expect(checks.validationPhaseCount == 9)
}

// MARK: - hasWebUi mapping tests (brief 02)

private let minimalSessionJson = """
{
  "id": "web-ui-pod",
  "profileName": "webapp",
  "task": "Build UI",
  "status": "running",
  "model": "opus",
  "runtime": "claude",
  "executionTarget": "local",
  "branch": "feat/x",
  "containerId": null,
  "worktreePath": null,
  "validationAttempts": 0,
  "maxValidationAttempts": 3,
  "lastValidationResult": null,
  "pendingEscalation": null,
  "escalationCount": 0,
  "skipValidation": false,
  "createdAt": "2026-04-01T09:00:00Z",
  "startedAt": "2026-04-01T09:00:00Z",
  "completedAt": null,
  "updatedAt": "2026-04-01T09:00:10Z",
  "userId": "user-1",
  "filesChanged": 0,
  "linesAdded": 0,
  "linesRemoved": 0,
  "previewUrl": "http://localhost:3001",
  "prUrl": null,
  "plan": null,
  "progress": null,
  "claudeSessionId": null,
  "outputMode": "pr",
  "options": { "agentMode": "auto", "output": "pr", "validate": true, "promotable": false },
  "baseBranch": null,
  "recoveryWorktreePath": null,
  "lastHeartbeatAt": null,
  "inputTokens": 0,
  "outputTokens": 0,
  "costUsd": 0,
  "commitCount": 0,
  "lastCommitAt": null
"""

/// `hasWebUi: true` in the JSON → `pod.hasWebUi == true`.
@Test func mapsHasWebUiTrue() throws {
  let json = (minimalSessionJson + ", \"hasWebUi\": true }").data(using: .utf8)!
  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)
  #expect(pod.hasWebUi == true)
}

/// `hasWebUi: false` in the JSON → `pod.hasWebUi == false`.
@Test func mapsHasWebUiFalse() throws {
  let json = (minimalSessionJson + ", \"hasWebUi\": false }").data(using: .utf8)!
  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)
  #expect(pod.hasWebUi == false)
}

/// `hasWebUi` absent from the JSON → defaults to `false` (defensive back-compat).
@Test func mapsHasWebUiMissingDefaultsFalse() throws {
  let json = (minimalSessionJson + " }").data(using: .utf8)!
  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)
  #expect(pod.hasWebUi == false)
}

@Test func mapsReworkCyclesSeparatelyFromWorkerExecution() throws {
  let providerAttempts = #"""
  , "reworkCount": 6,
  "providerAttempts": [
    {
      "podId": "web-ui-pod", "ordinal": 1, "provider": "max",
      "providerAccountId": "anth-pro", "runtime": "claude", "model": "opus",
      "profileReference": "pod:web-ui-pod@profile-snapshot#one",
      "nativeSessionId": "session-1", "startedAt": "2026-04-01T09:00:01Z",
      "endedAt": "2026-04-01T09:10:00Z", "outcome": "completed",
      "classification": null, "inputTokens": 100, "outputTokens": 20,
      "costUsd": 1.2, "preSubmitReviewRuns": 1, "handoffReference": null
    },
    {
      "podId": "web-ui-pod", "ordinal": 2, "provider": "max",
      "providerAccountId": "anth-pro", "runtime": "claude", "model": "opus",
      "profileReference": "pod:web-ui-pod@profile-snapshot#two",
      "nativeSessionId": null, "startedAt": "2026-04-01T09:11:00Z",
      "endedAt": "2026-04-01T09:11:30Z", "outcome": "failed",
      "classification": { "category": "unknown", "definitive": false,
        "sanitizedMessage": "Azure Sandbox empty 403", "retryAfter": null },
      "inputTokens": 0, "outputTokens": 0, "costUsd": 0,
      "preSubmitReviewRuns": 0, "handoffReference": null
    },
    {
      "podId": "web-ui-pod", "ordinal": 3, "provider": "max",
      "providerAccountId": "anth-pro", "runtime": "claude", "model": "opus",
      "profileReference": "pod:web-ui-pod@profile-snapshot#three",
      "nativeSessionId": "session-3", "startedAt": "2026-04-01T09:12:00Z",
      "endedAt": "2026-04-01T09:15:00Z", "outcome": "failed",
      "classification": { "category": "unknown", "definitive": false,
        "sanitizedMessage": "stream closed", "retryAfter": null },
      "inputTokens": 0, "outputTokens": 0, "costUsd": 0,
      "preSubmitReviewRuns": 1, "handoffReference": null
    }
  ]
  """#
  let json = (minimalSessionJson + providerAttempts + " }").data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let attempts = try #require(PodMapper.map(response).attempts)
  let workers = try #require(attempts.workerExecution)

  let initial = (minimalSessionJson + providerAttempts.replacingOccurrences(
    of: #""reworkCount": 6"#, with: #""reworkCount": 0"#) + " }").data(using: .utf8)!
  let initialResponse = try JSONDecoder().decode(SessionResponse.self, from: initial)
  #expect(PodMapper.map(initialResponse).attempts?.workerExecution == workers)
  #expect(attempts.reworkCount == 6)
  #expect(workers.totalRuns == 3)
  #expect(workers.completed == 1)
  #expect(workers.didNotStart == 1)
  #expect(workers.interrupted == 1)
}

@Test(arguments: ["Infrastructure blocked: Runner unavailable. Checks remain incomplete.", "Agent failed: Codex CLI 0.144.3 is incompatible", "Codex execution termination is unverified; retain completion and source before another execution."])
func mapsPersistedFailureReasonAfterRefreshWithoutValidation(reason: String) throws {
  let json = (minimalSessionJson
    .replacingOccurrences(of: #""status": "running""#, with: #""status": "failed""#)
    + #", "failureReason": "Agent failed: Codex CLI 0.144.3 is incompatible" }"#
  ).replacingOccurrences(of: "Agent failed: Codex CLI 0.144.3 is incompatible", with: reason).data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)

  #expect(pod.errorSummary == reason)
  #expect(pod.latestActivity == reason)
}

@Test func mapperMapsValidationInfrastructureWithoutClaimingTestsFailed() throws {
  let validation = #"""
  {
    "podId": "web-ui-pod",
    "attempt": 1,
    "timestamp": "2026-07-31T14:03:31Z",
    "overall": "fail",
    "duration": 1200,
    "smoke": {
      "status": "pass",
      "build": { "status": "pass", "output": "", "duration": 1000 },
      "health": { "status": "skip", "url": "", "responseCode": null, "duration": 0 },
      "pages": []
    },
    "test": { "status": "skip", "duration": 100, "stdout": "", "stderr": "" },
    "lint": { "status": "skip", "output": "", "duration": 0 },
    "sast": { "status": "skip", "output": "", "duration": 0 },
    "factValidation": { "status": "skip", "results": [] },
    "infrastructureFailure": {
      "phase": "test",
      "code": "AZURE_SANDBOX_HTTP_ERROR",
      "statusCode": 403,
      "message": "Azure Sandboxes returned an empty 403",
      "retryable": true
    }
  }
  """#
  let json = (minimalSessionJson.replacingOccurrences(
    of: #""lastValidationResult": null"#,
    with: #""lastValidationResult": \#(validation)"#
  ) + " }").data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)
  let checks = try #require(pod.validationChecks)

  #expect(checks.tests == nil)
  #expect(checks.infrastructureFailure?.phase == "test")
  #expect(checks.infrastructureFailure?.statusCode == 403)
  let attempts = try #require(pod.attempts)
  #expect(attempts.current == 0)
  #expect(attempts.lastRecordedAttempt == 1)
  #expect(checks.allPassed == false)
}

@Test func mapperMapsSetupFailureAsBlockingValidationPhase() throws {
  let validation = #"""
  {
    "podId": "web-ui-pod",
    "attempt": 1,
    "timestamp": "2026-04-01T09:08:00Z",
    "overall": "fail",
    "duration": 1200,
    "setup": {
      "status": "fail",
      "output": "pip install -e .",
      "duration": 1100,
      "error": "ruff not found"
    },
    "smoke": {
      "status": "fail",
      "build": { "status": "skip", "output": "", "duration": 0 },
      "health": { "status": "skip", "url": "", "responseCode": null, "duration": 0 },
      "pages": []
    },
    "test": { "status": "skip", "duration": 0, "stdout": "", "stderr": "" },
    "lint": { "status": "skip", "output": "", "duration": 0 },
    "sast": { "status": "skip", "output": "", "duration": 0 },
    "factValidation": { "status": "skip", "results": [] }
  }
  """#
  let json = (minimalSessionJson.replacingOccurrences(
    of: #""lastValidationResult": null"#,
    with: #""lastValidationResult": \#(validation)"#
  ) + " }").data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)
  let checks = try #require(pod.validationChecks)

  #expect(checks.setup == false)
  #expect(checks.setupOutput == "pip install -e .\nruff not found")
  #expect(checks.build == nil)
  #expect(checks.lint == nil)
  #expect(checks.sast == nil)
  #expect(checks.allPassed == false)
  #expect(checks.validationPhaseCount == 9)
}

@Test(arguments: ["2026-07-01 00:00:00", "2026-07-01T00:00:00Z", "2026-07-01T00:00:00.000Z", "unknown"])
func mapsCreationTimeSeparatelyFromStartAcrossCompactAndDetail(wireTimestamp: String) throws {
  let decoder = JSONDecoder()
  let original = #""createdAt":"2026-07-01T00:00:00Z""#
  let replacement = #""createdAt":"\#(wireTimestamp)""#
  let detailJSON = lifetimePod(id: "created-pod").replacingOccurrences(of: original, with: replacement)
  let compactJSON = lifetimePage(id: "created-pod", hasNext: false)
    .replacingOccurrences(of: original, with: replacement)
    .replacingOccurrences(of: #""startedAt":null"#, with: #""startedAt":"2026-07-01T00:00:01Z""#)
  let expected = try Date("2026-07-01T00:00:00Z", strategy: .iso8601)
  let detail = try decoder.decode(SessionResponse.self, from: Data(detailJSON.utf8))
  let page = try decoder.decode(CompactPodPageResponse.self, from: Data(compactJSON.utf8))
  let compact = try #require(page.pods.first)
  for pod in [PodMapper.map(detail), PodMapper.map(compact)] {
    #expect(pod.createdAt == (wireTimestamp == "unknown" ? nil : expected))
    #expect(pod.startedAt == expected.addingTimeInterval(1))
  }
}

@Test func mapsArtifactCollectionRecoveryWithoutReworkAcrossCompactAndDetail() throws {
  let json = """
  {
    "id": "feat-oauth-a1b2",
    "profileName": "my-app",
    "task": "Add OAuth login",
    "status": "failed",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/oauth",
    "containerId": "abc123",
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": "2026-04-01T09:00:35Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 5,
    "linesAdded": 89,
    "linesRemoved": 12,
    "previewUrl": "http://localhost:3001",
    "prUrl": null,
    "plan": {
      "summary": "Add OAuth flow",
      "steps": [
        "Setup",
        "Implement"
      ]
    },
    "progress": {
      "phase": "implementation",
      "description": "Writing routes",
      "currentPhase": 3,
      "totalPhases": 5
    },
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": {
      "agentMode": "auto",
      "output": "artifact",
      "validate": false,
      "promotable": false
    },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 15000,
    "outputTokens": 3000,
    "costUsd": 0.42,
    "commitCount": 2,
    "lastCommitAt": null,
    "title": "Collect report",
    "hasWebUi": false,
    "finalization": {
      "phase": "preserving",
      "agentSettledAt": "2026-09-07T10:00:00Z",
      "sourcePreservedAt": null,
      "pendingDecisionId": null
    }
  }
  """.data(using: .utf8)!
  let detail = try JSONDecoder().decode(SessionResponse.self, from: json)
  let compact = try JSONDecoder().decode(CompactPodResponse.self, from: json)
  #expect(PodMapper.map(detail).artifactCollectionPending)
  #expect(PodMapper.map(compact).artifactCollectionPending)
  var finished = try #require(JSONSerialization.jsonObject(with: json) as? [String: Any])
  var finalization = try #require(finished["finalization"] as? [String: Any])
  finalization["sourcePreservedAt"] = "2026-09-07T10:01:00Z"
  finished["finalization"] = finalization
  let preservedData = try JSONSerialization.data(withJSONObject: finished)
  #expect(PodMapper.map(try JSONDecoder().decode(SessionResponse.self, from: preservedData)).artifactCollectionPending)
  #expect(PodMapper.map(try JSONDecoder().decode(CompactPodResponse.self, from: preservedData)).artifactCollectionPending)
  finished["status"] = "complete"
  let complete = try JSONDecoder().decode(SessionResponse.self, from: JSONSerialization.data(withJSONObject: finished))
  #expect(!PodMapper.map(complete).artifactCollectionPending)
  finished["finalization"] = NSNull()
  finished["recordDiagnostics"] = [["field": "task_summary", "code": "size_limit"]]
  let omitted = try JSONSerialization.data(withJSONObject: finished)
  let message = "Saved evidence unavailable in this view: task_summary (size_limit)"
  #expect(PodMapper.map(try JSONDecoder().decode(SessionResponse.self, from: omitted)).latestActivity == message)
  #expect(PodMapper.map(try JSONDecoder().decode(CompactPodResponse.self, from: omitted)).latestActivity == message)
}

@Test func mapsResearchReadyWithoutCoercingToQueued() throws {
  let json = """
  {
    "completionPolicy": "accept-findings",
    "id": "feat-oauth-a1b2",
    "profileName": "my-app",
    "task": "Add OAuth login",
    "status": "research_ready",
    "lastRecoveryTrigger": "restart",
    "lastCorrectionMessage": "Recovery paused: task execution ownership remains unresolved.",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/oauth",
    "containerId": "abc123",
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "runningAt": "2026-04-01T09:00:35Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 5,
    "linesAdded": 89,
    "linesRemoved": 12,
    "previewUrl": "http://localhost:3001",
    "prUrl": null,
    "plan": { "summary": "Add OAuth flow", "steps": ["Setup", "Implement"] },
    "progress": { "phase": "implementation", "description": "Writing routes", "currentPhase": 3, "totalPhases": 5 },
    "claudeSessionId": null,
    "outputMode": "pr",
    "options": {
      "agentMode": "auto",
      "output": "none",
      "validate": false,
      "advisoryBrowserQaEnabled": true,
      "promotable": false
    },
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 15000,
    "outputTokens": 3000,
    "costUsd": 0.42,
    "commitCount": 2,
    "lastCommitAt": null
  }
  """.data(using: .utf8)!
  let response = try JSONDecoder().decode(SessionResponse.self, from: json)
  let pod = PodMapper.map(response)
  #expect(pod.status == .researchReady)
  #expect(pod.status.needsAttention)
  #expect(pod.completionPolicy == "accept-findings")
  #expect(!pod.status.isActive)
}

@Test func infrastructureReportsDoNotProjectHumanInputButLegacyBlockersDo() throws {
  for (metadata, expected) in [("\"kind\":\"infrastructure\",\"requiresResponse\":false,", false), ("", true)] {
    let json = """
    {"id":"report","podId":"husky-booby","type":"report_blocker","timestamp":"2026-11-03T00:00:00Z",
     "payload":{\(metadata)"description":"Runner unavailable","attempted":[],"needs":"Autopod repair"},"response":null}
    """.data(using: .utf8)!
    let report = try JSONDecoder().decode(EscalationResponse.self, from: json)
    #expect(report.requiresHumanResponse == expected)
  }
}
