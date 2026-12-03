import Foundation

// Decode only the audit setting and its provenance from the frozen launch.
struct FrozenDependencyAuditConfiguration: Decodable {
  struct Repository: Decodable {
    struct Setup: Decodable {
      struct Audit: Decodable { let tool: String }
      let dependencyAudit: Audit?
    }
    let setup: Setup
  }
  struct Origin: Decodable { let source: String }
  let repository: Repository?
  let provenance: [String: Origin]?

  var enabled: Bool? {
    guard let setup = repository?.setup else { return nil }
    if let audit = setup.dependencyAudit { return audit.tool == "npm" ? true : nil }
    return provenance?["repository.setup.dependencyAudit"]?.source == "default" ? false : nil
  }
}

public struct ValidationPhaseEstimateResponse: Codable, Sendable {
  public let durationMs: Int
  public let sampleCount: Int
}

public struct ValidationPhaseProgressResponse: Codable, Sendable {
  public struct Active: Codable, Sendable {
    public let phase: String
    public let startedAt: String
    public let estimate: ValidationPhaseEstimateResponse?
  }

  public let eventId: Int
  public let active: Active?
}

// MARK: - Validation override (mirrors ValidationOverride in validation.ts)

public struct ValidationOverrideResponse: Codable, Sendable {
  public let findingId: String
  public let description: String
  public let action: String  // "dismiss" | "guidance"
  public let reason: String?
  public let guidance: String?
  public let createdAt: String
}

// MARK: - Validation finding (mirrors ValidationFinding in validation.ts)

public struct ValidationFindingResponse: Codable, Sendable {
  public let id: String
  public let source: String  // "fact_validation" | "task_review" | "requirements_check"
  public let description: String
  public let reasoning: String?
  public let provenance: String?  // "current" | "carried" | "human_requirement"
  public let reviewedHead: String?
  public let diffHash: String?

  public init(
    id: String,
    source: String,
    description: String,
    reasoning: String?,
    provenance: String? = nil,
    reviewedHead: String? = nil,
    diffHash: String? = nil
  ) {
    self.id = id
    self.source = source
    self.description = description
    self.reasoning = reasoning
    self.provenance = provenance
    self.reviewedHead = reviewedHead
    self.diffHash = diffHash
  }
}

// MARK: - Screenshot reference (replaces base64 inline images)

/// DTO for a screenshot served at `GET /pods/:id/screenshots/:source/:filename`.
/// Field names match the daemon's wire shape exactly — no remapping.
public struct ScreenshotRefResponse: Codable, Sendable, Hashable {
  public let url: String     // "/pods/:podId/screenshots/:source/:filename"
  public let source: String  // "smoke" | "fact" | "review" | "advisory"
  public let path: String    // page path | review index
}

// MARK: - Validation result (mirrors packages/shared/src/types/validation.ts)

public struct ValidationExecutionInterruptionResponse: Codable, Sendable {
  public let cause: String
  public let timeoutMs: Int?
  public let cleanup: String
  public let observedExitCode: Int?
}

public struct ValidationInfrastructureFailureResponse: Codable, Sendable {
  public let phase: String
  public let code: String
  public let statusCode: Int?
  public let message: String
  public let retryable: Bool
  public let execution: ValidationExecutionInterruptionResponse?
  public let factOperation: String?

  public init(phase: String, code: String, statusCode: Int?, message: String, retryable: Bool, execution: ValidationExecutionInterruptionResponse? = nil, factOperation: String? = nil) {
    self.phase = phase
    self.code = code
    self.statusCode = statusCode
    self.message = message
    self.retryable = retryable
    self.execution = execution
    self.factOperation = factOperation
  }

  public var executionSummary: String {
    guard let execution else {
      return "Validation did not complete. " + message
    }
    let cause: String
    if execution.cause == "timeout" {
      cause = execution.timeoutMs.map { "Timed out after \(Double($0) / 1000) seconds." }
        ?? "Execution timed out."
    } else {
      cause = "Execution cancelled."
    }
    let cleanup = execution.cleanup == "confirmed"
      ? "Owned process cleanup confirmed."
      : "Cleanup \(execution.cleanup); termination must be reconciled."
    let outcome = execution.observedExitCode.map { "Command exit observed with code \($0); required validation is incomplete." }
      ?? "Command outcome remains unverified."
    return "\(cause) \(cleanup) \(outcome) Automatic retry blocked. Preserve and inspect partial test output before explicit validation Resume."
  }
}

/// Diagnostic only. Neither this receipt nor a verified exit selects a recovery action.
public struct ValidationOperationDiagnosticResponse: Codable, Sendable {
  public struct Cause: Codable, Sendable {
    public let code: String?
    public let statusCode: Int?
    public let adapterOperationId: String?
  }

  public struct Reservation: Codable, Sendable {
    public let requestId: String
    public let ordinal: Int
  }

  public let version: Int
  public let operation: String
  public let podId: String
  public let generation: Int
  public let admissionId: String?
  public let dispatchId: String?
  public let reviewerRunId: String?
  public let stage: String?
  public let allocation: String?
  public let modelDispatch: String?
  public let cause: Cause?
  public let scope: String?
  public let limit: Int?
  public let recordedTokens: Int?
  public let reservation: Reservation?
  public let refusal: String?
  public let resourceId: String?
  public let gitOperation: String?
  public let probeDispatch: String?
  public let phase: String?
  public let commandDispatch: String?
  public let observedExitCode: Int?
}

public struct ValidationResponse: Codable, Sendable {
  public let operationDiagnostic: ValidationOperationDiagnosticResponse?
  public let podId: String
  public let attempt: Int
  public let timestamp: String
  public let validationSuite: String?
  public let setup: SetupResultResponse?
  public let smoke: SmokeResultResponse
  public let test: TestResultResponse?
  public let lint: LintResultResponse?
  public let sast: SastResultResponse?
  public let dependencyAudit: DependencyAuditResponse?
  public let factValidation: FactValidationResponse?
  public let taskReview: TaskReviewResponse?
  public let advisoryBrowserQa: AdvisoryBrowserQaResponse?
  public let reviewSkipReason: String?
  /// Machine-readable kind paired with reviewSkipReason. Values:
  /// "upstream-failed" | "profile-skip" | "no-changes" | "review-failed" | "review-timeout".
  public let reviewSkipKind: String?
  /// Blocking harness/container failure, distinct from a command that exited non-zero.
  public let infrastructureFailure: ValidationInfrastructureFailureResponse?
  public let overall: String  // "pass" | "fail"
  public let duration: Int
}

public struct DependencyAuditResponse: Codable, Sendable {
  public let status: String
  public let failOn: String
  public let thresholdFailed: Bool
  public let highestSeverity: String?
  public let totalFindings: Int
  public let findings: [DependencyAuditFindingResponse]
}

public struct DependencyAuditFindingResponse: Codable, Sendable {
  public let package: String
  public let severity: String
  public let advisories: [String]
  public let fix: String
}

public struct StoredValidationResponse: Codable, Sendable, Identifiable {
  public let id: String
  public let podId: String
  public let attempt: Int
  /// Immutable, pod-local history identity. Optional for compatibility with older daemons.
  public let sequence: Int?
  /// Zero-based reset cycle for the display attempt counter.
  public let cycle: Int?
  public let result: ValidationResponse
  public let createdAt: String
}

// MARK: - Smoke

public struct SetupResultResponse: Codable, Sendable {
  public let status: String
  public let output: String
  public let duration: Int
  public let error: String?

  public var failureOutput: String? {
    guard status == "fail" else { return nil }
    let lines = [output, error].compactMap { $0 }.filter { !$0.isEmpty }
    return lines.isEmpty ? nil : lines.joined(separator: "\n")
  }
}

public struct SmokeResultResponse: Codable, Sendable {
  public let status: String
  public let build: BuildResultResponse
  public let health: HealthResultResponse
  public let pages: [PageResultResponse]
}

public struct BuildResultResponse: Codable, Sendable {
  public let status: String
  public let output: String
  public let duration: Int
}

public struct HealthResultResponse: Codable, Sendable {
  public let status: String
  public let url: String
  public let responseCode: Int?
  public let duration: Int
  public let responseBody: String?
}

public struct PageResultResponse: Codable, Sendable {
  public let path: String
  public let status: String
  public let screenshot: ScreenshotRefResponse?
  public let consoleErrors: [String]
  public let assertions: [AssertionResultResponse]
  public let loadTime: Int
}

public struct AssertionResultResponse: Codable, Sendable {
  public let selector: String
  public let type: String
  public let expected: String?
  public let actual: String?
  public let passed: Bool

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    selector = try c.decode(String.self, forKey: .selector)
    type = try c.decode(String.self, forKey: .type)
    expected = try c.decodeIfPresent(String.self, forKey: .expected)
    actual = try c.decodeIfPresent(String.self, forKey: .actual)
    passed = try decodeBoolOrInt(c, key: .passed)
  }
}

// MARK: - Test

public struct TestResultResponse: Codable, Sendable {
  public let reusedEvidence: ReusedValidationEvidenceResponse?
  public let status: String
  public let duration: Int
  public let stdout: String?
  public let stderr: String?
}

// MARK: - Lint

public struct LintResultResponse: Codable, Sendable {
  public let reusedEvidence: ReusedValidationEvidenceResponse?
  public let status: String
  public let output: String
  public let duration: Int
}

// MARK: - SAST

public struct SastResultResponse: Codable, Sendable {
  public let status: String
  public let output: String
  public let duration: Int
}

// MARK: - Fact Validation

public struct FactValidationResponse: Codable, Sendable {
  public let status: String
  public let results: [FactCheckResponse]
}

public struct FactCheckResponse: Codable, Sendable {
  public let factId: String
  public let proves: [String]
  public let kind: String?
  public let artifactPath: String
  public let command: String
  public let passed: Bool
  public let status: String?
  public let exitCode: Int?
  public let durationMs: Int?
  public let artifact: FactEvidenceArtifactResponse?
  public let attachments: [FactEvidenceAttachmentResponse]?
  public let reasoning: String
  public let stdout: String?
  public let stderr: String?

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    factId = try c.decode(String.self, forKey: .factId)
    proves = try c.decode([String].self, forKey: .proves)
    kind = try c.decodeIfPresent(String.self, forKey: .kind)
    artifactPath = try c.decode(String.self, forKey: .artifactPath)
    command = try c.decode(String.self, forKey: .command)
    passed = try decodeBoolOrInt(c, key: .passed)
    status = try c.decodeIfPresent(String.self, forKey: .status)
    exitCode = try c.decodeIfPresent(Int.self, forKey: .exitCode)
    durationMs = try c.decodeIfPresent(Int.self, forKey: .durationMs)
    artifact = try c.decodeIfPresent(FactEvidenceArtifactResponse.self, forKey: .artifact)
    attachments = try c.decodeIfPresent([FactEvidenceAttachmentResponse].self, forKey: .attachments)
    reasoning = try c.decode(String.self, forKey: .reasoning)
    stdout = try c.decodeIfPresent(String.self, forKey: .stdout)
    stderr = try c.decodeIfPresent(String.self, forKey: .stderr)
  }
}

public struct FactEvidenceArtifactResponse: Codable, Sendable, Hashable {
  public let path: String
  public let change: String?
  public let exists: Bool
  public let changed: Bool
  public let hash: String?
}

public struct FactEvidenceAttachmentResponse: Codable, Sendable, Hashable {
  public let kind: String
  public let path: String
  public let label: String?
  public let screenshot: ScreenshotRefResponse?
}

// MARK: - Task Review

public struct TaskReviewResponse: Codable, Sendable {
  public let status: String  // "pass" | "fail" | "uncertain"
  public let reasoning: String
  public let issues: [String]
  public let model: String
  public let screenshots: [ScreenshotRefResponse]
  public let diff: String
  public let requirementsCheck: [RequirementsCheckResponse]?
  public let tokenUsage: ReviewTokenUsageResponse?
  public let reviewBatch: ReviewBatchResponse?
  public let firstGateOverflow: FirstGateOverflowResponse?
  public let firstGateFindings: [InitialReviewFindingResponse]?
}

public struct ReviewTokenUsageResponse: Codable, Sendable {
  public let inputTokens: Int
  public let outputTokens: Int
  public let cachedInputTokens: Int?
  public let cacheCreationInputTokens: Int?
  public let costUsd: Double?
}

public struct FirstGateOverflowResponse: Codable, Sendable {
  public let reportedCount: Int
  public let retainedFindingCount: Int
}

public struct InitialReviewFindingResponse: Codable, Sendable {
  public let id: String
  public let source: String
  public let issue: String
}

public struct StructuredReviewFindingResponse: Codable, Sendable {
  public let id: String
  public let axis: String
  public let severity: String
  public let path: String
  public let line: Int?
  public let symbol: String?
  public let claim: String
  public let evidence: String
  public let remediation: String
  public let confidence: Double
  public let state: String?
}

public enum ReviewFindingCandidateResponse: Sendable {
  case structured(StructuredReviewFindingResponse)
  case initial(InitialReviewFindingResponse)
}

extension ReviewFindingCandidateResponse: Codable {
  public init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: CandidateCodingKeys.self)
    if try container.decodeIfPresent(String.self, forKey: .source) == "initial-review" {
      self = .initial(try InitialReviewFindingResponse(from: decoder))
    } else {
      self = .structured(try StructuredReviewFindingResponse(from: decoder))
    }
  }
  public func encode(to encoder: any Encoder) throws {
    switch self { case .structured(let value): try value.encode(to: encoder); case .initial(let value): try value.encode(to: encoder) }
  }
  private enum CandidateCodingKeys: String, CodingKey { case source }
}

public struct ReviewAxisRunResponse: Codable, Sendable {
  public let axis: String
  public let status: String
  public let attempts: Int
  public let durationMs: Int?
  public let error: String?
  public let failure: ReviewFailureResponse?
}
public struct ReviewFailureResponse: Codable, Sendable {
  public let kind: String
  public let code: String
  public let message: String
  public let retryable: Bool
}
public struct ReviewSynthesisRejectionResponse: Codable, Sendable { public let sourceIds: [String]; public let reason: String }
public struct ReviewSynthesisMergeResponse: Codable, Sendable { public let finding: StructuredReviewFindingResponse; public let sourceIds: [String] }
public struct ReviewFindingLedgerEntryResponse: Codable, Sendable {
  public let semanticId: String; public let finding: ReviewFindingCandidateResponse; public let state: String
  public let priorSourceIds: [String]; public let currentSourceIds: [String]; public let closureEvidence: String?; public let resolution: ReviewFindingResolutionResponse?
}
public struct ReviewFindingResolutionResponse: Codable, Sendable { public let reviewedHead: String; public let repairDiffHash: String?; public let evidence: String }
public struct ReviewRepairDeltaResponse: Codable, Sendable { public let status: String; public let fromHead: String; public let toHead: String; public let diffHash: String?; public let reason: String? }
public struct ReviewClosureDecisionResponse: Codable, Sendable { public let semanticId: String; public let fixed: Bool; public let evidence: String? }
public struct ReviewClosureVerificationResponse: Codable, Sendable { public let status: String; public let decisions: [ReviewClosureDecisionResponse]; public let reason: String? }
public struct ReviewBatchResponse: Codable, Sendable {
  public let id: String; public let diffHash: String; public let reviewedHead: String; public let promptVersion: String; public let schemaVersion: String; public let model: String
  public let axes: [ReviewAxisRunResponse]; public let candidates: [ReviewFindingCandidateResponse]; public let initialFindings: [InitialReviewFindingResponse]
  public let accepted: [ReviewFindingCandidateResponse]; public let rejected: [ReviewSynthesisRejectionResponse]; public let merged: [ReviewSynthesisMergeResponse]
  public let synthesis: String; public let durationMs: Int; public let infrastructureUnavailable: Bool?; public let tokenUsage: ReviewTokenUsageResponse?
  public let quality: String?; public let degradationReasons: [String]?
  public let ledger: [ReviewFindingLedgerEntryResponse]?; public let repairDelta: ReviewRepairDeltaResponse?; public let closureVerification: ReviewClosureVerificationResponse?; public let firstGateOverflow: FirstGateOverflowResponse?
}

public struct RequirementsCheckResponse: Codable, Sendable {
  public let criterion: String
  public let met: Bool
  public let note: String?

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    criterion = try c.decode(String.self, forKey: .criterion)
    met = try decodeBoolOrInt(c, key: .met)
    note = try c.decodeIfPresent(String.self, forKey: .note)
  }
}

// MARK: - Advisory Browser QA

public struct AdvisoryBrowserQaResponse: Codable, Sendable {
  public let status: String  // "complete" | "skipped" | "error" plus legacy "pass" | "fail" | "uncertain" | "skip"
  public let reasoning: String
  public let model: String?
  public let durationMs: Int?
  public let observations: [AdvisoryBrowserQaObservationResponse]
  public let screenshots: [ScreenshotRefResponse]
}

public struct AdvisoryBrowserQaObservationResponse: Codable, Sendable {
  public let id: String
  public let scenarioId: String?
  public let status: String  // "pass" | "fail" | "uncertain"
  public let summary: String
  public let details: String?
  public let screenshots: [ScreenshotRefResponse]
  public let suggestedFacts: [String]?
}

public struct ReusedValidationEvidenceResponse: Codable, Sendable, Equatable {
  public let receiptId: String
  public let identityHash: String
  public let originalPodId: String
  public let originalExecutedAt: String
  public let originalDurationMs: Int
}
