public struct RecordDiagnosticResponse: Codable, Equatable, Sendable {
  public let field: String
  public let code: String
}

public struct FinalizationResponse: Codable, Sendable {
  public let phase: String
  public let agentSettledAt: String?
  public let pendingDecisionId: String?
  public let sourcePreservedAt: String?

  public var operatorSummary: String? {
    guard agentSettledAt != nil else { return nil }
    let decision = pendingDecisionId == nil ? "Finalization: \(phase)." : "Human decision remains unanswered; reply before continuation."
    return "Agent settled. \(decision) Source preservation: \(sourcePreservedAt ?? "not verified")."
  }
}

import Foundation

// MARK: - Pod config (mirrors packages/shared/src/types/pod.ts)

/// Orthogonal pod configuration axes. Replaces the single `outputMode` enum.
public struct PodConfigResponse: Codable, Sendable {
  public var agentMode: String         // "auto" | "interactive"
  public var output: String            // "pr" | "branch" | "artifact" | "none"
  public var validate: Bool
  public var validationSuite: String?
  public var advisoryBrowserQaEnabled: Bool?
  public var promotable: Bool

  public init(
    agentMode: String,
    output: String,
    validate: Bool,
    validationSuite: String? = nil,
    advisoryBrowserQaEnabled: Bool? = nil,
    promotable: Bool
  ) {
    self.agentMode = agentMode
    self.output = output
    self.validate = validate
    self.validationSuite = validationSuite
    self.advisoryBrowserQaEnabled = advisoryBrowserQaEnabled
    self.promotable = promotable
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    agentMode = try c.decode(String.self, forKey: .agentMode)
    output = try c.decode(String.self, forKey: .output)
    validationSuite = try c.decodeIfPresent(String.self, forKey: .validationSuite)
    let explicitValidate = try decodeBoolOrIntIfPresent(c, key: .validate)
    validate = validationSuite.map { $0 != "off" } ?? explicitValidate ?? (output == "pr")
    advisoryBrowserQaEnabled = try decodeBoolOrIntIfPresent(c, key: .advisoryBrowserQaEnabled)
    promotable = try decodeBoolOrIntIfPresent(c, key: .promotable)
      ?? (agentMode == "interactive")
  }

  private enum CodingKeys: String, CodingKey {
    case agentMode, output, validate, validationSuite, advisoryBrowserQaEnabled, promotable
  }
}

public struct CompactPodPageResponse: Codable, Sendable {
  public let pods: [CompactPodResponse]
  public let nextCursor: String?
}

public struct PodProfileDisplayResponse: Codable, Sendable, Equatable {
  public let id: String?
  public let name: String?
  public let state: String
  public init(id: String? = nil, name: String? = nil, state: String) {
    self.id = id; self.name = name; self.state = state
  }

  public var label: String {
    let name = name ?? "Unavailable profile"
    return ["archived", "deleted"].contains(state) ? "\(name) (\(state))" : name
  }
  public var canOpen: Bool { state == "active" && id != nil }
}

public struct PodRepositoryDisplayResponse: Codable, Sendable {
  public let kind: String
  public let remote: String?
  public init(kind: String, remote: String? = nil) { self.kind = kind; self.remote = remote }
}

public struct PodActiveTimeResponse: Codable, Sendable {
  public let elapsedMs: Double
  public let activeSince: String?
  public init(elapsedMs: Double, activeSince: String? = nil) {
    self.elapsedMs = elapsedMs; self.activeSince = activeSince
  }
}

public struct PodFleetDisplayResponse: Codable, Sendable {
  public let repository: PodRepositoryDisplayResponse
  public let progress: ProgressResponse?
  public let activeTime: PodActiveTimeResponse?
  public init(repository: PodRepositoryDisplayResponse, progress: ProgressResponse? = nil,
              activeTime: PodActiveTimeResponse? = nil) {
    self.repository = repository; self.progress = progress; self.activeTime = activeTime
  }
}

public struct CompactPodResponse: Codable, Sendable {
  public struct PauseContext: Codable, Sendable {
    public let reason: String?
  }

  public let operatorDisposal: OperatorDisposalReceipt?
  // nil means an older daemon did not provide dependency metadata; [] is a root.
  public let dependsOnPodIds: [String]?
  public let fleetArchivedAt: String?
  public let retainedDockerCustody: Bool?
  public let display: PodFleetDisplayResponse?
  public let recordDiagnostics: [RecordDiagnosticResponse]?
  public let finalization: FinalizationResponse?
  public let questionActivity: QuestionActivityResponse?
  public let implementationHolds: [ImplementationHoldReceipt]?
  public let id: String
  public let completionPolicy: String?
  public let failureClosedAt: String?
  public let title: String
  public let taskExcerpt: String?
  public let taskSummary: String?
  public let profileDisplay: PodProfileDisplayResponse?
  public let profileName: String
  public let status: String
  // Missing context is different from a current pause with no recorded reason.
  public let pauseContext: PauseContext?
  public let model: String
  public let runtime: String
  public let executionTarget: String
  public let branch: String
  public let baseBranch: String?
  public let seriesId: String?
  public let seriesName: String?
  public let options: PodConfigResponse
  public let hasWebUi: Bool
  public let previewUrl: String?
  public let containerId: String?
  public let worktreePath: String?
  public let createdAt: String
  public let startedAt: String?
  public let runningAt: String?
  public let updatedAt: String
  public let completedAt: String?
  public let lastHeartbeatAt: String?
  public let failureReason: String?
  public let mergeBlockReason: String?
  public let lastCorrectionMessage: String?
  public let lastRecoveryTrigger: String?
  public let pendingEscalationSummary: String?
  public let progressSummary: String?
  public let inputTokens: Int?
  public let outputTokens: Int?
  public let costUsd: Double?
  public let tokenTelemetryAccuracy: String?
  public let filesChanged: Int?
  public let linesAdded: Int?
  public let linesRemoved: Int?
}

// Partial PodConfig for create/update requests — every field is optional.
public struct PodConfigRequest: Codable, Sendable {
  public var agentMode: String?
  public var output: String?
  public var validate: Bool?
  public var validationSuite: String?
  public var advisoryBrowserQaEnabled: Bool?
  public var promotable: Bool?

  public init(
    agentMode: String? = nil,
    output: String? = nil,
    validate: Bool? = nil,
    validationSuite: String? = nil,
    advisoryBrowserQaEnabled: Bool? = nil,
    promotable: Bool? = nil
  ) {
    self.agentMode = agentMode
    self.output = output
    self.validate = validate
    self.validationSuite = validationSuite
    self.advisoryBrowserQaEnabled = advisoryBrowserQaEnabled
    self.promotable = promotable
  }
}

// MARK: - Pod response (mirrors packages/shared/src/types/pod.ts)

public struct ProviderAttemptResponse: Codable, Sendable {
  public let ordinal: Int
  public let nativeSessionId: String?
  public let startedAt: String
  public let endedAt: String?
  public let outcome: String?
  public let inputTokens: Int
  public let outputTokens: Int
  public let preSubmitReviewRuns: Int
}

public struct SessionResponse: Codable, Sendable {
  public let lifecycleGeneration: Int?
  public let operatorDisposal: OperatorDisposalReceipt?
  public let fleetArchivedAt: String?
  public let retainedDockerCustody: Bool?
  public let display: PodFleetDisplayResponse?
  public let recordDiagnostics: [RecordDiagnosticResponse]?
  public let finalization: FinalizationResponse?
  public let questionActivity: QuestionActivityResponse?
  public let implementationHolds: [ImplementationHoldReceipt]?
  public let implementationHoldOffer: ImplementationHoldOffer?
  public let id: String
  public let profileDisplay: PodProfileDisplayResponse?
  public let profileName: String
  public let task: String
  public let status: String
  public let model: String
  public let runtime: String
  public let executionTarget: String
  public let branch: String
  public let containerId: String?
  public let worktreePath: String?
  public let validationAttempts: Int
  public let maxValidationAttempts: Int
  public let lastValidationResult: ValidationResponse?
  public let validationWaiver: ValidationWaiverResponse?
  public let lastValidationFindings: [ValidationFindingResponse]?
  public let pendingEscalation: EscalationResponse?
  public let escalationCount: Int
  public let skipValidation: Bool
  public let createdAt: String
  public let startedAt: String?
  public let runningAt: String?
  public let completedAt: String?
  public let failureReason: String?
  /// "budget" | "manual" | "provider_limit" while paused; nil otherwise or on older daemons.
  public let pauseReason: String?
  public let updatedAt: String
  public let userId: String
  public let filesChanged: Int
  public let linesAdded: Int
  public let linesRemoved: Int
  public let previewUrl: String?
  public let hasWebUi: Bool?
  public let prUrl: String?
  public let mergeBlockReason: String?
  public let plan: PlanResponse?
  public let progress: ProgressResponse?
  public let reviewProgress: ReviewProgressResponse?
  public let validationPhaseProgress: ValidationPhaseProgressResponse?
  public let contract: SpecContractResponse?
  public let claudeSessionId: String?
  public let outputMode: String
  public let pod: PodConfigResponse?
  public let baseBranch: String?
  public let recoveryWorktreePath: String?
  public let lastHeartbeatAt: String?
  public let inputTokens: Int
  public let outputTokens: Int
  public let costUsd: Double
  public let tokenTelemetryAccuracy: String?
  public let commitCount: Int
  public let lastCommitAt: String?
  public let linkedPodId: String?
  public let linkedSessionId: String?
  public let completionPolicy: String?
  public let researchFindings: ResearchFindingsResponse?
  public let failureClosedAt: String?
  public let taskSummary: TaskSummaryResponse?
  public let lastCorrectionMessage: String?
  public let lastRecoveryTrigger: String?
  public let profileSnapshot: ProfileResponse?
  // Series fields (optional for back-compat with pre-#88 responses).
  public let dependsOnPodId: String?
  public let dependsOnPodIds: [String]?
  public let seriesId: String?
  public let seriesName: String?
  /// Overall spec description (from context.md) shared across all pods in a series.
  public let seriesDescription: String?
  /// Series design notes (from design.md) shared across all pods in a series.
  public let seriesDesign: String?
  public let dependencyStartedAt: String?
  public let artifactsPath: String?
  /// Names of sidecars this pod requested (e.g. ["dagger"]).
  public let requireSidecars: [String]?
  /// Map of sidecar name → container id.
  public let sidecarContainerIds: [String: String]?
  /// Branches this pod pushed to the configured test repo (cleared on pod end).
  public let testRunBranches: [String]?
  /// Set by the daemon when the auto-commit deletion guard aborted a commit —
  /// the host worktree is out of sync with the container and retry/merge
  /// actions would commit a phantom mass-deletion. Optional for back-compat
  /// with pre-#056 daemon responses; nil is treated as false.
  public let worktreeCompromised: Bool?
  public let validationOverrides: [ValidationOverrideResponse]?
  /// Human-readable title from the brief's YAML frontmatter `title` field.
  /// Nil for standalone pods or briefs without an explicit title.
  public let briefTitle: String?
  /// Reference repos cloned read-only into the container at /repos/<mountPath>/.
  /// Optional for back-compat with daemons that don't surface this field.
  public let referenceRepos: [ReferenceRepoSummary]?
  /// Number of times this pod has been reworked (never resets). Zero for the original run.
  public let reworkCount: Int?
  /// Provider-run ledger used to distinguish requested rework cycles from worker execution.
  public let providerAttempts: [ProviderAttemptResponse]?
  /// Cached verdict from the agent's `pre_submit_review` MCP tool call.
  /// Surfaced in the pod detail view so reviewers can see what the critic
  /// flagged before the daemon's full validation runs.
  public let preSubmitReview: PreSubmitReviewSnapshotResponse?
  /// Number of PR fix sessions spawned/recycled for this parent pod.
  public let prFixAttempts: Int?
  /// Maximum PR fix sessions allowed before the parent pod fails.
  public let maxPrFixAttempts: Int?
  /// Canonical fix pod currently associated with this parent pod.
  public let fixPodId: String?
  /// Iteration counter for the canonical fix pod. 0 for non-fix pods or the
  /// first round; increments each time the fix pod is re-enqueued for a new
  /// round of CI / review feedback.
  public let fixIteration: Int?
  /// Number of messages currently in the fix-feedback queue for this parent pod.
  /// Zero for non-parent pods or when no feedback is queued.
  public let queueLength: Int?
  /// Up to 10 most-recent queued feedback messages for the popover.
  /// Absent from pre-brief-02 daemon responses; decode defensively.
  public let recentQueueMessages: [QueueMessageResponse]?
  /// Latest compact Readiness Review snapshot. Null/absent means old pods or
  /// pods that have not reached the readiness refresh points yet.
  public let readinessReview: ReadinessReviewResponse?

  // Backend serializes PodOptions under the key `options`; the Swift field is
  // named `pod` for readability (matches the domain model). Remap on the wire.
  private enum CodingKeys: String, CodingKey {
    case id, profileName, profileDisplay, task, status, model, runtime, executionTarget, branch
    case containerId, worktreePath, validationAttempts, maxValidationAttempts, reworkCount
    case providerAttempts, recordDiagnostics, finalization, fleetArchivedAt, retainedDockerCustody, operatorDisposal
    case completionPolicy, researchFindings, failureClosedAt, lifecycleGeneration
    case questionActivity, implementationHolds, implementationHoldOffer
    case lastValidationResult, validationWaiver, lastValidationFindings, pendingEscalation, escalationCount, skipValidation
    case createdAt, startedAt, runningAt, completedAt, failureReason, pauseReason, updatedAt, userId
    case filesChanged, linesAdded, linesRemoved, previewUrl, hasWebUi, prUrl
    case mergeBlockReason, plan, progress, reviewProgress, validationPhaseProgress, contract, claudeSessionId
    case outputMode
    case pod = "options"
    case baseBranch, recoveryWorktreePath, lastHeartbeatAt
    case inputTokens, outputTokens, costUsd, tokenTelemetryAccuracy, commitCount, lastCommitAt
    case display, linkedPodId, linkedSessionId, taskSummary, lastCorrectionMessage, lastRecoveryTrigger, profileSnapshot
    case dependsOnPodId, dependsOnPodIds, seriesId, seriesName, seriesDescription, seriesDesign, dependencyStartedAt
    case artifactsPath
    case requireSidecars, sidecarContainerIds, testRunBranches
    case worktreeCompromised
    case validationOverrides
    case briefTitle
    case referenceRepos
    case preSubmitReview
    case prFixAttempts
    case maxPrFixAttempts
    case fixPodId
    case fixIteration
    case queueLength
    case recentQueueMessages
    case readinessReview
  }
}

public struct ReviewProgressAxisResponse: Codable, Sendable, Equatable {
  public let axis: String
  public let status: String
  public let attempt: Int
  public let durationMs: Int?
  public let failureKind: String?
}

public struct ReviewProgressResponse: Codable, Sendable, Equatable {
  public let attempt: Int
  public let startedAt: String
  public let updatedAt: String
  public let elapsedMs: Int
  public let guardrailMs: Int
  public let stage: String
  public let axes: [ReviewProgressAxisResponse]
}

public struct ReadinessReviewResponse: Codable, Sendable {
  public let status: String
  public let summary: String
  public let computedAt: String
  public let scope: String
  public let areas: [ReadinessAreaReviewResponse]
  public let findings: [ReadinessFindingResponse]
  public let approval: ReadinessApprovalResponse?
}

public struct ReadinessAreaReviewResponse: Codable, Sendable {
  public let area: String
  public let status: String
  public let title: String
  public let summary: String
  public let sourceRefs: [ReadinessSourceRefResponse]
}

public struct ReadinessFindingResponse: Codable, Sendable {
  public let id: String
  public let area: String
  public let severity: String
  public let title: String
  public let detail: String
  public let sourceRefs: [ReadinessSourceRefResponse]
}

public struct ReadinessSourceRefResponse: Codable, Sendable {
  public let kind: String
  public let label: String
  public let id: String?
  public let href: String?
}

public struct ReadinessApprovalResponse: Codable, Sendable {
  public let approvedAt: String
  public let approvedBy: String?
  public let statusAtApproval: String
  public let scope: String
  public let seriesId: String?
  public let reason: String?
}

public struct ValidationWaiverResponse: Codable, Sendable {
  public struct ManualDelivery: Codable, Sendable {
    public let kind: String
    public let commitSha: String
  }

  public let manualDelivery: ManualDelivery?
  public let previousBlocker: String?
  public let waivedAt: String
  public let waivedBy: String
  public let reason: String
  public let attempt: Int?
  public let failedPhases: [String]
  public let failedFactIds: [String]
}

/// Wire type for a single queued feedback message (mirrors `FixFeedback` from
/// the daemon's `FixFeedbackRepository`).
public struct QueueMessageResponse: Codable, Sendable {
  public let id: String
  public let message: String
  /// Millisecond epoch timestamp.
  public let createdAt: Int64
}

public struct PreSubmitReviewSnapshotResponse: Codable, Sendable {
  /// "pass" | "fail" | "uncertain" | "skipped"
  public let status: String
  /// Hash of the diff this verdict applies to. Used by the daemon to skip
  /// Tier 1 of its full reviewer when nothing has changed since this pass.
  public let diffHash: String
  public let reasoning: String
  public let issues: [String]
  public let model: String
  public let checkedAt: String
}

public struct DeviationResponse: Codable, Sendable {
  public let step: String
  public let planned: String
  public let actual: String
  public let reason: String
}

public struct FactDeviationReplacementResponse: Codable, Sendable, Hashable {
  public let artifactPath: String
  public let command: String
  public let proves: [String]?
}

public struct FactDeviationRequestResponse: Codable, Sendable, Hashable {
  public let factId: String
  public let action: String
  public let reason: String
  public let whyImpossible: String
  public let decision: String?
  public let replacement: FactDeviationReplacementResponse?
}

public struct TaskSummaryResponse: Codable, Sendable {
  public let actualSummary: String
  public let deviations: [DeviationResponse]
  public let factEvidence: [FactEvidenceResponse]?
  public let factDeviations: [FactDeviationRequestResponse]?
}

// MARK: - Nested types

public struct PlanResponse: Codable, Sendable {
  public let summary: String
  public let steps: [String]
}

public struct ProgressResponse: Codable, Sendable {
  public let phase: String
  public let description: String
  public let currentPhase: Int
  public let totalPhases: Int
}

public struct EscalationResponse: Codable, Sendable {
  public var requiresHumanResponse: Bool {
    type != "report_blocker" || (payload.kind != "infrastructure" && payload.requiresResponse != false)
  }
  public let id: String
  public let podId: String
  public let type: String
  public let timestamp: String
  public let payload: EscalationPayload
  public let response: EscalationReply?
}

public struct EscalationPayload: Codable, Sendable {
  public let kind: String?
  public let requiresResponse: Bool?
  public let recommendation: String?
  // Union type — fields from all payload variants, all optional
  public let question: String?
  public let context: String?
  public let options: [String]?
  public let domain: String?
  public let description: String?
  public let reason: String?
  public let service: String?
  public let source: String?
  public let attempted: [String]?
  public let needs: String?
  // Action approval fields
  public let actionName: String?
  public let params: [String: AnyCodable]?
  // Validation override fields (when escalation type == "validation_override")
  public let findings: [ValidationFindingResponse]?
  public let attempt: Int?
  public let maxAttempts: Int?
  public let adjudication: ValidationAdjudicationResponse?
}

public struct ValidationAdjudicationResponse: Codable, Sendable {
  public let reviewedHead: String?
  public let diffHash: String?
  public let originalReviewBatchId: String?
  public let adjudicationReviewBatchId: String?
  public let candidateFindingIds: [String]
  public let confirmedFindingIds: [String]
}

public struct EscalationReply: Codable, Sendable {
  public let respondedAt: String
  public let respondedBy: String
  public let response: String
  public let model: String?
}

// MARK: - Pod summary (used in events)

public struct SessionSummaryResponse: Codable, Sendable {
  public let id: String
  public let profileName: String
  public let task: String
  public let status: String
  public let model: String
  public let runtime: String
  public let duration: Int?
  public let filesChanged: Int
  public let createdAt: String
}

// MARK: - Reference repos

public struct ReferenceRepoRequest: Codable, Sendable, Hashable {
  public let url: String
  /// When the user picked this URL from a profile, this carries that
  /// profile's name so the daemon can authenticate the clone with the
  /// daemon GitHub identity or the profile's ADO PAT. Nil for ad-hoc URLs.
  public let sourceProfile: String?
  public init(url: String, sourceProfile: String? = nil) {
    self.url = url
    self.sourceProfile = sourceProfile
  }
}

public struct ReferenceRepoSummary: Codable, Sendable, Hashable {
  public let url: String
  public let mountPath: String
  public init(url: String, mountPath: String) {
    self.url = url
    self.mountPath = mountPath
  }
}

public struct BriefPodMetadata: Sendable, Hashable {
  public var contract: SpecContractResponse?
  public var briefTitle: String?
  public var touches: [String]?
  public var doesNotTouch: [String]?
  public var startBranch: String?
  public var specFiles: [SpecFilePayload]?

  public init(
    contract: SpecContractResponse? = nil,
    briefTitle: String? = nil,
    touches: [String]? = nil,
    doesNotTouch: [String]? = nil,
    startBranch: String? = nil,
    specFiles: [SpecFilePayload]? = nil
  ) {
    self.contract = contract
    self.briefTitle = briefTitle
    self.touches = touches
    self.doesNotTouch = doesNotTouch
    self.startBranch = startBranch
    self.specFiles = specFiles
  }
}

// MARK: - Create pod request

public struct CreateSessionRequest: Codable, Sendable {
  public var intentionalRerun: IntentionalRerunRequest?
  public var specContextFiles: [SpecFilePayload]?
  public var handoffInstructions: String?
  public var profileName: String
  public var task: String
  public var model: String?
  public var runtime: String?
  public var executionTarget: String?
  public var branch: String?
  public var skipValidation: Bool?
  public var contract: SpecContractResponse?
  public var briefTitle: String?
  public var touches: [String]?
  public var doesNotTouch: [String]?
  public var outputMode: String?
  public var pod: PodConfigRequest?
  public var startBranch: String?
  public var baseBranch: String?
  public var specFiles: [SpecFilePayload]?
  public var branchPrefix: String?
  public var linkedSessionId: String?
  public var pimGroups: [PimGroupRequest]?
  // Series fields — populated when spawning a follow-up pod or launching a series.
  public var dependsOnPodIds: [String]?
  public var seriesId: String?
  public var seriesName: String?
  // Companion sidecars to spawn alongside the pod (e.g. ["dagger"]). Each
  // entry must correspond to an enabled entry in `profile.sidecars`;
  // privileged sidecars additionally require `profile.trustedSource: true`.
  public var requireSidecars: [String]?
  public var referenceRepos: [ReferenceRepoRequest]?

  public init(
    profileName: String,
    task: String,
    model: String? = nil,
    runtime: String? = nil,
    executionTarget: String? = nil,
    branch: String? = nil,
    skipValidation: Bool? = nil,
    contract: SpecContractResponse? = nil,
    briefTitle: String? = nil,
    touches: [String]? = nil,
    doesNotTouch: [String]? = nil,
    outputMode: String? = nil,
    pod: PodConfigRequest? = nil,
    startBranch: String? = nil,
    baseBranch: String? = nil,
    specFiles: [SpecFilePayload]? = nil,
    branchPrefix: String? = nil,
    linkedSessionId: String? = nil,
    pimGroups: [PimGroupRequest]? = nil,
    dependsOnPodIds: [String]? = nil,
    seriesId: String? = nil,
    seriesName: String? = nil,
    requireSidecars: [String]? = nil,
    referenceRepos: [ReferenceRepoRequest]? = nil
  ) {
    self.profileName = profileName
    self.task = task
    self.model = model
    self.runtime = runtime
    self.executionTarget = executionTarget
    self.branch = branch
    self.skipValidation = skipValidation
    self.contract = contract
    self.briefTitle = briefTitle
    self.touches = touches
    self.doesNotTouch = doesNotTouch
    self.outputMode = outputMode
    self.pod = pod
    self.startBranch = startBranch
    self.baseBranch = baseBranch
    self.specFiles = specFiles
    self.branchPrefix = branchPrefix
    self.linkedSessionId = linkedSessionId
    self.pimGroups = pimGroups
    self.dependsOnPodIds = dependsOnPodIds
    self.seriesId = seriesId
    self.seriesName = seriesName
    self.requireSidecars = requireSidecars
    self.referenceRepos = referenceRepos
  }

  // Backend zod schema names the pod-config field `options`; the Swift
  // struct keeps the local name `pod` for readability. Remap on the wire.
  private enum CodingKeys: String, CodingKey {
    case profileName, task, model, runtime, executionTarget, branch
    case skipValidation, contract, briefTitle, touches, doesNotTouch, outputMode
    case pod = "options"
    case startBranch, baseBranch, specFiles, branchPrefix, linkedSessionId, pimGroups
    case dependsOnPodIds, seriesId, seriesName, requireSidecars
    case referenceRepos, intentionalRerun, specContextFiles, handoffInstructions
  }
}

// MARK: - Series types

public struct TokenUsageSummary: Codable, Sendable {
  public let inputTokens: Int
  public let outputTokens: Int
  public let costUsd: Double
  public let unclassifiedTokens: Int?
  public let totalTokens: Int?
}

public struct SeriesResponse: Codable, Sendable {
  public let seriesId: String
  public let seriesName: String
  public let pods: [SessionResponse]
  public let tokenUsageSummary: TokenUsageSummary?
  public let statusCounts: [String: Int]
}

public struct SpecFilePayload: Codable, Sendable, Hashable {
  public let path: String
  public let content: String

  public init(path: String, content: String) {
    self.path = path
    self.content = content
  }
}

/// A single parsed brief returned from `POST /pods/series/preview`. Titles are
/// used as node identifiers in the DAG; `dependsOn` references other brief titles.
public struct ParsedBriefResponse: Codable, Sendable {
  public let title: String
  public let task: String
  public let dependsOn: [String]
  public let contract: SpecContractResponse?
  public let touches: [String]?
  public let doesNotTouch: [String]?
  /// Per-brief sidecar requests (e.g. `["dagger"]`). Surfaced on the DAG
  /// preview so reviewers can see which pods will spawn privileged sidecars
  /// before submitting. Nil/empty = no sidecars.
  public let requireSidecars: [String]?
  /// Local spec files returned by folder previews. Nil for branch previews.
  public let specFiles: [SpecFilePayload]?

  public init(
    title: String,
    task: String,
    dependsOn: [String],
    contract: SpecContractResponse? = nil,
    touches: [String]? = nil,
    doesNotTouch: [String]? = nil,
    requireSidecars: [String]? = nil,
    specFiles: [SpecFilePayload]? = nil
  ) {
    self.title = title
    self.task = task
    self.dependsOn = dependsOn
    self.contract = contract
    self.touches = touches
    self.doesNotTouch = doesNotTouch
    self.requireSidecars = requireSidecars
    self.specFiles = specFiles
  }
}

public struct SeriesPreviewResponse: Codable, Sendable {
  public let seriesName: String
  public let briefs: [ParsedBriefResponse]
  /// Series purpose (from `purpose.md`). Rendered in the Series tab and used
  /// as the PR "Why" section when the series merges as a single PR.
  public let seriesDescription: String?
  /// Series design (from `design.md`). Rendered in the Series tab.
  public let seriesDesign: String?
  /// Local spec files returned by folder previews. Nil for branch previews.
  public let specFiles: [SpecFilePayload]?
}

public struct CreateSeriesRequest: Codable, Sendable {
  public var requestId: String
  public var seriesName: String
  public var briefs: [ParsedBriefResponse]
  public var launch: [String: ConfigurationJSON]
  public var startBranch: String?
  public var baseBranch: String?
  public var specFiles: [SpecFilePayload]?
  public var specContextFiles: [SpecFilePayload]?
  public var prMode: String?
  public var seriesDescription: String?
  public var seriesDesign: String?

  public init(requestId: String, seriesName: String, briefs: [ParsedBriefResponse],
    launch: [String: ConfigurationJSON], startBranch: String? = nil, baseBranch: String? = nil,
    specFiles: [SpecFilePayload]? = nil, specContextFiles: [SpecFilePayload]? = nil,
    prMode: String? = nil, seriesDescription: String? = nil, seriesDesign: String? = nil) {
    self.requestId = requestId; self.seriesName = seriesName; self.briefs = briefs; self.launch = launch
    self.startBranch = startBranch; self.baseBranch = baseBranch
    self.specFiles = specFiles; self.specContextFiles = specContextFiles; self.prMode = prMode
    self.seriesDescription = seriesDescription; self.seriesDesign = seriesDesign
  }
}

/// Body for the promotion endpoint — promotes an interactive pod to agent-driven.
public struct PromoteSessionRequest: Codable, Sendable {
  public var output: String?   // "pr" | "branch" | "artifact" | "none"

  public init(output: String? = nil) {
    self.output = output
  }
}

public struct PimGroupRequest: Codable, Sendable, Identifiable {
  public var id: UUID = UUID()
  public var groupId: String
  public var displayName: String?
  public var duration: String?
  public var justification: String?

  public init(groupId: String = "", displayName: String? = nil, duration: String? = nil, justification: String? = nil) {
    self.groupId = groupId
    self.displayName = displayName
    self.duration = duration
    self.justification = justification
  }

  private enum CodingKeys: String, CodingKey {
    case groupId, displayName, duration, justification
  }
}

// MARK: - Stats response

public struct SessionStatsResponse: Codable, Sendable {
  // Daemon versions have returned both a bare status map and a richer wrapper:
  // { "running": 3 } and { "total": 3, "byStatus": { "running": 3 } }.
  public let counts: [String: Int]

  public init(from decoder: any Decoder) throws {
    let container = try decoder.singleValueContainer()
    if let bareCounts = try? container.decode([String: Int].self) {
      counts = bareCounts
      return
    }

    let keyed = try decoder.container(keyedBy: CodingKeys.self)
    if let byStatus = try keyed.decodeIfPresent([String: Int].self, forKey: .byStatus) {
      counts = byStatus
      return
    }
    counts = try keyed.decode([String: Int].self, forKey: .counts)
  }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(counts)
  }

  private enum CodingKeys: String, CodingKey {
    case byStatus
    case counts
  }
}

public struct ResearchFindingsResponse: Codable, Sendable {
  public let generation: Int
  public let cycle: Int
  public let configDigest: String
  public let evidenceHash: String
  public let summary: TaskSummaryResponse
  public let readyAt: String
  public let acceptance: FindingsAcceptanceResponse?
}
public struct FindingsAcceptanceResponse: Codable, Sendable {
  public let actor: ConfigurationJSON
  public let acceptedAt: String
}
public struct AcceptFindingsRequest: Codable, Sendable {
  public let expectedGeneration: Int
  public let expectedCycle: Int
  public let expectedEvidenceHash: String
  public init(_ findings: ResearchFindingsResponse) {
    expectedGeneration = findings.generation
    expectedCycle = findings.cycle
    expectedEvidenceHash = findings.evidenceHash
  }
}
