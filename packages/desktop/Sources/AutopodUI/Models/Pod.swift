import AutopodClient
import SwiftUI

// MARK: - Output mode (mirrors daemon outputMode)

public enum OutputMode: String, CaseIterable, Sendable {
    case pr          // Worker pod — agent-driven, creates PR
    case workspace   // Workspace pod — interactive, human-driven, pushes branch
    case artifact    // Research/output — agent-driven, no PR

    public var label: String {
        switch self {
        case .pr:        "Pull Request"
        case .artifact:  "Artifact"
        case .workspace: "Workspace"
        }
    }
}

// MARK: - Status

public enum PodStatus: String, CaseIterable, Sendable {
    case queued, provisioning, running
    case awaitingInput = "awaiting_input"
    case researchReady = "research_ready"
    case validating, validated, failed
    case reviewRequired = "review_required"
    case approved, merging, mergePending = "merge_pending", complete
    case paused
    case handoff
    case killing, killed

    public var label: String {
        switch self {
        case .researchReady: "Research ready"
        case .awaitingInput: "awaiting input"
        case .reviewRequired: "needs review"
        case .mergePending: "merge pending"
        case .handoff: "handing off"
        default: rawValue
        }
    }

    public var color: Color {
        switch self {
        case .queued:        .gray
        case .provisioning:  .blue
        case .running:       .blue
        case .awaitingInput: .orange
        case .validating:    .blue
        case .researchReady: .orange
        case .validated:     .secondary
        case .failed:          .red
        case .reviewRequired:  .orange
        case .approved:        .secondary
        case .merging:       .blue
        case .mergePending:  .orange
        case .complete:      .green
        case .paused:        .gray
        case .handoff:       .blue
        case .killing:       .red
        case .killed:        .gray
        }
    }

    public var needsAttention: Bool {
        switch self {
        case .researchReady, .awaitingInput, .validated, .failed, .reviewRequired: true
        default: false
        }
    }

    public var isActive: Bool {
        switch self {
        case .provisioning, .running, .validating, .merging, .mergePending, .killing, .handoff: true
        default: false
        }
    }

    public var isTerminal: Bool {
        switch self {
        case .complete, .killed, .failed: true
        default: false
        }
    }
}

// MARK: - Supporting types

public enum TokenTelemetryAccuracy: String, Codable, Sendable {
    case complete
    case partial
    case repaired
}

public struct DiffStats: Sendable {
    public let added: Int
    public let removed: Int
    public let files: Int
    public init(added: Int, removed: Int, files: Int) {
        self.added = added; self.removed = removed; self.files = files
    }
}

// MARK: - Screenshot reference (UI model)

/// A screenshot captured during pod validation, resolved to an absolute URL.
/// Set ordering for lightbox navigation: `smoke → fact → review → advisory`.
public struct ScreenshotRef: Hashable, Sendable, Identifiable {
    public var id: String { url.absoluteString }
    public let url: URL
    public let source: Source
    public let label: String  // page path | review index

    public enum Source: String, Sendable {
        case smoke, fact, review, advisory
    }

    public init(url: URL, source: Source, label: String) {
        self.url = url; self.source = source; self.label = label
    }
}

// MARK: - Validation detail types

public struct HealthCheckDetail: Sendable {
    public let status: String
    public let url: String
    public let responseCode: Int?
    public let duration: Int
    public let responseBody: String?
    public init(status: String, url: String, responseCode: Int?, duration: Int, responseBody: String? = nil) {
        self.status = status; self.url = url
        self.responseCode = responseCode; self.duration = duration
        self.responseBody = responseBody
    }
}

public struct AssertionDetail: Sendable {
    public let selector: String
    public let type: String
    public let expected: String?
    public let actual: String?
    public let passed: Bool
    public init(selector: String, type: String, expected: String?, actual: String?, passed: Bool) {
        self.selector = selector; self.type = type
        self.expected = expected; self.actual = actual; self.passed = passed
    }
}

public struct PageDetail: Sendable {
    public let path: String
    public let status: String
    public let consoleErrors: [String]
    public let assertions: [AssertionDetail]
    public let loadTime: Int
    public let screenshot: ScreenshotRef?
    public init(path: String, status: String, consoleErrors: [String], assertions: [AssertionDetail], loadTime: Int, screenshot: ScreenshotRef? = nil) {
        self.path = path; self.status = status
        self.consoleErrors = consoleErrors; self.assertions = assertions; self.loadTime = loadTime
        self.screenshot = screenshot
    }
}

public struct FactCheckDetail: Sendable {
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
    public init(
        factId: String, proves: [String], kind: String? = nil, artifactPath: String, command: String,
        passed: Bool, status: String? = nil, exitCode: Int? = nil, durationMs: Int? = nil,
        artifact: FactEvidenceArtifactResponse? = nil,
        attachments: [FactEvidenceAttachmentResponse]? = nil,
        reasoning: String, stdout: String? = nil, stderr: String? = nil
    ) {
        self.factId = factId; self.proves = proves; self.kind = kind; self.artifactPath = artifactPath
        self.command = command; self.passed = passed; self.status = status; self.exitCode = exitCode
        self.durationMs = durationMs; self.artifact = artifact; self.attachments = attachments
        self.reasoning = reasoning
        self.stdout = stdout; self.stderr = stderr
    }
}

public struct RequirementCheckDetail: Sendable {
    public let criterion: String
    public let met: Bool
    public let note: String?
    public init(criterion: String, met: Bool, note: String?) {
        self.criterion = criterion; self.met = met; self.note = note
    }
}

public struct AdvisoryQaObservationDetail: Sendable {
    public let id: String
    public let scenarioId: String?
    public let status: String
    public let summary: String
    public let details: String?
    public let screenshots: [ScreenshotRef]
    public let suggestedFacts: [String]?
    public init(
        id: String, scenarioId: String?, status: String, summary: String, details: String?,
        screenshots: [ScreenshotRef], suggestedFacts: [String]?
    ) {
        self.id = id; self.scenarioId = scenarioId; self.status = status
        self.summary = summary; self.details = details
        self.screenshots = screenshots; self.suggestedFacts = suggestedFacts
    }
}

public struct AdvisoryQaDetail: Sendable {
    public let status: String
    public let reasoning: String
    public let model: String?
    public let durationMs: Int?
    public let observations: [AdvisoryQaObservationDetail]
    public let screenshots: [ScreenshotRef]
    public init(
        status: String, reasoning: String, model: String?, durationMs: Int?,
        observations: [AdvisoryQaObservationDetail], screenshots: [ScreenshotRef]
    ) {
        self.status = status; self.reasoning = reasoning; self.model = model
        self.durationMs = durationMs; self.observations = observations; self.screenshots = screenshots
    }
}

// MARK: - Validation checks

public struct ValidationChecks: Sendable {
    public let reusedEvidence: [String: ReusedValidationEvidenceResponse]
    public let setup: Bool?
    public let smoke: Bool
    public let build: Bool?
    public let tests: Bool?
    public let lint: Bool?
    public let sast: Bool?
    public let dependencyAudit: DependencyAuditResponse?
    public let review: Bool?
    public let setupOutput: String?
    public let buildOutput: String?
    public let testOutput: String?
    public let lintOutput: String?
    public let sastOutput: String?
    public let reviewIssues: [String]?
    public let reviewFindings: [ValidationFindingResponse]?
    public let reviewCouncil: ReviewCouncil?
    public let dismissedFindingIds: Set<String>
    public let reviewReasoning: String?
    public let reviewSkipReason: String?
    /// Machine-readable kind paired with reviewSkipReason — see backend ValidationResult.
    public let reviewSkipKind: String?
    /// Blocking harness/container failure, distinct from a command that exited non-zero.
    public let infrastructureFailure: ValidationInfrastructureFailureResponse?
    public let operationDiagnostic: ValidationOperationDiagnosticResponse?
    /// Autopod validation suite used for this attempt.
    public let validationSuite: String?
    public let healthCheck: HealthCheckDetail?
    public let pages: [PageDetail]?
    public let factValidation: Bool?
    public let factChecks: [FactCheckDetail]?
    public let requirementsCheck: [RequirementCheckDetail]?
    public let taskReviewScreenshots: [ScreenshotRef]?
    public let advisoryQa: AdvisoryQaDetail?
    /// Smoke-page screenshots surfaced on the Summary tab as proof-of-work (independent of pass/fail).
    public let proofOfWorkScreenshots: [ScreenshotRef]?
    /// The formatted markdown feedback that was sent back to the agent after a failed validation attempt.
    public let correctionMessage: String?
    public init(
        smoke: Bool, reusedEvidence: [String: ReusedValidationEvidenceResponse] = [:], setup: Bool? = nil, build: Bool? = nil,
        tests: Bool? = nil, lint: Bool? = nil, sast: Bool? = nil,
        dependencyAudit: DependencyAuditResponse? = nil, review: Bool? = nil,
        setupOutput: String? = nil, buildOutput: String? = nil, testOutput: String? = nil,
        lintOutput: String? = nil, sastOutput: String? = nil,
        reviewIssues: [String]? = nil, reviewFindings: [ValidationFindingResponse]? = nil, reviewCouncil: ReviewCouncil? = nil,
        dismissedFindingIds: Set<String> = [],
        reviewReasoning: String? = nil,
        reviewSkipReason: String? = nil,
        reviewSkipKind: String? = nil,
        infrastructureFailure: ValidationInfrastructureFailureResponse? = nil,
        operationDiagnostic: ValidationOperationDiagnosticResponse? = nil,
        validationSuite: String? = nil,
        healthCheck: HealthCheckDetail? = nil,
        pages: [PageDetail]? = nil,
        factValidation: Bool? = nil,
        factChecks: [FactCheckDetail]? = nil,
        requirementsCheck: [RequirementCheckDetail]? = nil,
        taskReviewScreenshots: [ScreenshotRef]? = nil,
        advisoryQa: AdvisoryQaDetail? = nil,
        proofOfWorkScreenshots: [ScreenshotRef]? = nil,
        correctionMessage: String? = nil
    ) {
        self.reusedEvidence = reusedEvidence
        self.setup = setup; self.smoke = smoke; self.build = build
        self.tests = tests; self.lint = lint; self.sast = sast
        self.dependencyAudit = dependencyAudit
        self.review = review ?? Self.failedReviewInfrastructureState(reviewSkipKind)
        self.setupOutput = setupOutput
        self.buildOutput = buildOutput; self.testOutput = testOutput
        self.lintOutput = lintOutput; self.sastOutput = sastOutput
        self.reviewIssues = reviewIssues; self.reviewFindings = reviewFindings
        self.reviewCouncil = reviewCouncil
        self.dismissedFindingIds = dismissedFindingIds
        self.reviewReasoning = reviewReasoning
        self.reviewSkipReason = reviewSkipReason
        self.reviewSkipKind = reviewSkipKind
        self.infrastructureFailure = infrastructureFailure
        self.operationDiagnostic = operationDiagnostic
        self.validationSuite = validationSuite
        self.healthCheck = healthCheck; self.pages = pages
        self.factValidation = factValidation; self.factChecks = factChecks
        self.requirementsCheck = requirementsCheck
        self.taskReviewScreenshots = taskReviewScreenshots
        self.advisoryQa = advisoryQa
        self.proofOfWorkScreenshots = proofOfWorkScreenshots
        self.correctionMessage = correctionMessage
    }

    private static func failedReviewInfrastructureState(_ skipKind: String?) -> Bool? {
        switch skipKind {
        case "review-failed", "review-timeout": false
        default: nil
        }
    }

    public var validationPhaseCount: Int { dependencyAudit == nil ? 9 : 10 }

    public var allPassed: Bool {
        infrastructureFailure == nil
        && (setup ?? true) && smoke && (build ?? true) && (tests ?? true)
        && (lint ?? true) && (sast ?? true) && (review ?? true) && (factValidation ?? true)
        && dependencyAudit?.thresholdFailed != true
    }
}

// MARK: - Live validation progress (streams as phases complete)

public enum PhaseStatus: Sendable, Equatable {
    case notStarted, running, passed, failed, skipped, pendingHuman

    public var icon: String {
        switch self {
        case .notStarted: return "circle"
        case .running:    return "arrow.triangle.2.circlepath"
        case .passed:     return "checkmark.circle.fill"
        case .failed:     return "xmark.circle.fill"
        case .skipped:    return "minus.circle"
        case .pendingHuman: return "questionmark.circle.fill"
        }
    }

    public var color: Color {
        switch self {
        case .notStarted: return .secondary
        case .running:    return .accentColor
        case .passed:     return .green
        case .failed:     return .red
        case .skipped:    return .secondary
        case .pendingHuman: return .orange
        }
    }

    public var isTerminal: Bool { self != .notStarted && self != .running }
}

public struct ValidationPhaseState: Sendable {
    public let status: PhaseStatus
    /// Duration in milliseconds (only set for phases that report it: build, test, health).
    public let duration: Int?
    public init(status: PhaseStatus, duration: Int? = nil) {
        self.status = status; self.duration = duration
    }
    public static let notStarted = ValidationPhaseState(status: .notStarted)
}

/// Detail data for the Review phase chip.
public struct ReviewPhaseDetail: Sendable {
    public let status: String   // "pass" | "fail" | "uncertain"
    public let reasoning: String
    public let issues: [String]
    public let requirementsCheck: [RequirementCheckDetail]?
    public let screenshots: [ScreenshotRef]
    public let council: ReviewCouncil?
    public init(
        status: String, reasoning: String, issues: [String],
        requirementsCheck: [RequirementCheckDetail]?, screenshots: [ScreenshotRef], council: ReviewCouncil? = nil
    ) {
        self.status = status; self.reasoning = reasoning; self.issues = issues
        self.requirementsCheck = requirementsCheck; self.screenshots = screenshots
        self.council = council
    }
}

public enum LiveReviewStage: String, Sendable, Equatable {
    case axes
    case synthesis
    case closure
    case finalizing

    public var displayName: String {
        switch self {
        case .axes: "Review council"
        case .synthesis: "Synthesizing findings"
        case .closure: "Verifying prior findings"
        case .finalizing: "Finalizing review"
        }
    }
}

public enum LiveReviewAxisStatus: String, Sendable, Equatable {
    case queued
    case running
    case completed
    case unavailable
}

public struct LiveReviewAxis: Identifiable, Sendable, Equatable {
    public var id: String { axis }
    public let axis: String
    public let status: LiveReviewAxisStatus
    public let attempt: Int
    public let durationMs: Int?
    public let failureKind: String?

    public init(
        axis: String,
        status: LiveReviewAxisStatus,
        attempt: Int,
        durationMs: Int? = nil,
        failureKind: String? = nil
    ) {
        self.axis = axis
        self.status = status
        self.attempt = attempt
        self.durationMs = durationMs
        self.failureKind = failureKind
    }

    public var displayName: String {
        switch axis {
        case "contract_completeness": "Contract"
        case "security_authority": "Security"
        case "lifecycle_reliability": "Reliability"
        case "persistence_reproducibility": "Persistence"
        case "tests_integration": "Tests"
        default: axis.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }
}

public struct LiveReviewProgress: Sendable, Equatable {
    public let attempt: Int
    public let startedAt: Date
    public let updatedAt: Date
    public let elapsedMs: Int
    public let guardrailMs: Int
    public let stage: LiveReviewStage
    public let axes: [LiveReviewAxis]

    public init(
        attempt: Int,
        startedAt: Date,
        updatedAt: Date,
        elapsedMs: Int,
        guardrailMs: Int,
        stage: LiveReviewStage,
        axes: [LiveReviewAxis]
    ) {
        self.attempt = attempt
        self.startedAt = startedAt
        self.updatedAt = updatedAt
        self.elapsedMs = elapsedMs
        self.guardrailMs = guardrailMs
        self.stage = stage
        self.axes = axes
    }

    public var settledCount: Int {
        axes.count { $0.status == .completed || $0.status == .unavailable }
    }

    public var completedCount: Int { axes.count { $0.status == .completed } }
    public var runningCount: Int { axes.count { $0.status == .running } }
    public var unavailableCount: Int { axes.count { $0.status == .unavailable } }

    public func currentElapsedMs(at date: Date = Date()) -> Int {
        max(elapsedMs, Int(date.timeIntervalSince(startedAt) * 1_000))
    }

    public func timeLabel(at date: Date = Date()) -> String {
        "\(Self.duration(currentElapsedMs(at: date))) / \(Self.duration(guardrailMs)) guardrail"
    }

    public func summary(at date: Date = Date()) -> String {
        "\(stage.displayName) · \(settledCount)/\(axes.count) settled · \(timeLabel(at: date))"
    }

    public var activityDetail: String {
        axes.map { axis in
            var state = axis.status.rawValue
            if axis.status == .running, axis.attempt > 0 { state += " · attempt \(axis.attempt)" }
            if axis.status == .unavailable { state += " · \(axis.attempt) attempts" }
            if let duration = axis.durationMs { state += " · \(Self.duration(duration))" }
            return "\(axis.displayName): \(state)"
        }.joined(separator: "\n")
    }

    private static func duration(_ milliseconds: Int) -> String {
        let seconds = max(0, milliseconds / 1_000)
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        let remainder = seconds % 60
        return remainder == 0 ? "\(minutes)m" : "\(minutes)m \(remainder)s"
    }
}

public struct ValidationPhaseTiming: Sendable {
    public let startedAt: Date
    public let estimate: ValidationPhaseEstimateResponse?

    public init(startedAt: Date, estimate: ValidationPhaseEstimateResponse? = nil) {
        self.startedAt = startedAt
        self.estimate = estimate
    }
}

/// Live per-phase state built up as `pod.validation_phase_*` events arrive.
public struct ValidationProgress: Sendable {
    public var attempt: Int

    // Phase status (updated by events)
    public var setup: ValidationPhaseState
    public var build: ValidationPhaseState
    public var test: ValidationPhaseState
    public var lint: ValidationPhaseState
    public var sast: ValidationPhaseState
    public var dependencyAudit = ValidationPhaseState.notStarted
    public var health: ValidationPhaseState
    public var pages: ValidationPhaseState
    public var facts: ValidationPhaseState
    public var review: ValidationPhaseState
    public var advisory: ValidationPhaseState

    // Phase result data (populated on completion, used by detail panel)
    public var reusedEvidence: [String: ReusedValidationEvidenceResponse] = [:]
    public var setupOutput: String?          // setup logs
    public var buildOutput: String?          // build logs
    public var testOutput: String?           // combined stdout/stderr
    public var lintOutput: String?           // lint stdout/stderr
    public var sastOutput: String?           // SAST stdout/stderr
    public var dependencyAuditResult: DependencyAuditResponse?
    public var healthDetail: HealthCheckDetail?
    public var pageDetails: [PageDetail]?
    public var factChecks: [FactCheckDetail]?
    public var reviewDetail: ReviewPhaseDetail?
    public var advisoryDetail: AdvisoryQaDetail?
    public var reviewProgress: LiveReviewProgress?

    // Counts for chip sub-labels
    public var pageCount: Int
    public var factTotalCount: Int

    // The currently running phase (drives auto-selection in the chip row)
    public var activePhase: ValidationPhase?
    public private(set) var activePhaseTiming: ValidationPhaseTiming?
    public private(set) var phaseEventId: Int?

    public static func initial(attempt: Int) -> ValidationProgress {
        let idle = ValidationPhaseState.notStarted
        return ValidationProgress(
            attempt: attempt,
            setup: idle,
            build: idle, test: idle, lint: idle, sast: idle,
            health: idle, pages: idle, facts: idle, review: idle, advisory: idle,
            pageCount: 0, factTotalCount: 0
        )
    }

    public func state(for phase: ValidationPhase) -> ValidationPhaseState {
        switch phase {
        case .setup:   return setup
        case .build:   return build
        case .test:    return test
        case .lint:    return lint
        case .sast:    return sast
        case .dependencyAudit: return dependencyAudit
        case .health:  return health
        case .pages:   return pages
        case .facts:   return facts
        case .review:  return review
        case .advisory: return advisory
        }
    }

    public var hasRunningPhase: Bool {
        setup.status == .running
        || build.status == .running
        || test.status == .running
        || lint.status == .running
        || sast.status == .running
        || dependencyAudit.status == .running
        || health.status == .running
        || pages.status == .running
        || facts.status == .running
        || review.status == .running
        || advisory.status == .running
    }

    /// REST snapshots and replayed WebSocket events share the daemon's event cursor.
    @discardableResult
    public mutating func advancePhaseEvent(_ eventId: Int?) -> Bool {
        guard let eventId else { return true }
        guard phaseEventId.map({ eventId > $0 }) ?? true else { return false }
        phaseEventId = eventId
        return true
    }

    public mutating func clearRunningPhase() {
        if let phase = activePhase, state(for: phase).status == .running {
            setState(.notStarted, for: phase)
            if phase == .review { reviewProgress = nil }
        }
        activePhase = nil
        activePhaseTiming = nil
    }

    public mutating func markStarted(_ phase: ValidationPhase, timing: ValidationPhaseTiming? = nil) {
        if activePhase != phase { clearRunningPhase() }
        activePhase = phase
        if let timing { activePhaseTiming = timing }
        setState(ValidationPhaseState(status: .running), for: phase)
    }

    private mutating func setState(_ s: ValidationPhaseState, for phase: ValidationPhase) {
        switch phase {
        case .setup:   setup   = s
        case .build:   build   = s
        case .test:    test    = s
        case .lint:    lint    = s
        case .sast:    sast    = s
        case .dependencyAudit: dependencyAudit = s
        case .health:  health  = s
        case .pages:   pages   = s
        case .facts:   facts   = s
        case .review:  review  = s
        case .advisory: advisory = s
        }
    }

    public mutating func markCompleted(
        _ phase: ValidationPhase,
        result: ValidationPhaseResult,
        resolveScreenshot: (ScreenshotRefResponse?) -> ScreenshotRef? = { _ in nil }
    ) {
        let ps: PhaseStatus = result.phaseStatus == "pass" ? .passed
            : result.phaseStatus == "fail" ? .failed
            : result.phaseStatus == "pending_human" ? .pendingHuman
            : .skipped
        switch phase {
        case .setup:
            setup = ValidationPhaseState(status: ps, duration: result.setupResult?.duration)
            setupOutput = result.setupResult?.failureOutput
            if ps == .failed {
                markNotStartedDownstreamPhasesSkipped()
            }
        case .build:
            build = ValidationPhaseState(status: ps, duration: result.buildResult?.duration)
            buildOutput = result.buildResult.map { $0.output.isEmpty ? nil : $0.output } ?? nil
        case .test:
            reusedEvidence["test"] = result.testResult?.reusedEvidence
            test = ValidationPhaseState(status: ps, duration: result.testResult?.duration)
            let stdout = result.testResult?.stdout ?? ""
            let stderr = result.testResult?.stderr ?? ""
            testOutput = [stdout, stderr].filter { !$0.isEmpty }.joined(separator: "\n")
            if testOutput?.isEmpty == true { testOutput = nil }
        case .lint:
            reusedEvidence["lint"] = result.lintResult?.reusedEvidence
            lint = ValidationPhaseState(status: ps, duration: result.lintResult?.duration)
            lintOutput = result.lintResult.flatMap { $0.output.isEmpty ? nil : $0.output }
        case .sast:
            sast = ValidationPhaseState(status: ps, duration: result.sastResult?.duration)
            sastOutput = result.sastResult.flatMap { $0.output.isEmpty ? nil : $0.output }
        case .dependencyAudit:
            dependencyAudit = ValidationPhaseState(status: ps)
            dependencyAuditResult = result.dependencyAuditResult
        case .health:
            health = ValidationPhaseState(status: ps, duration: result.healthResult?.duration)
            if let h = result.healthResult {
                healthDetail = HealthCheckDetail(
                    status: h.status, url: h.url,
                    responseCode: h.responseCode, duration: h.duration,
                    responseBody: h.responseBody
                )
            }
        case .pages:
            pages = ValidationPhaseState(status: ps)
            pageCount = result.pageResults?.count ?? 0
            pageDetails = result.pageResults?.map { page in
                PageDetail(
                    path: page.path,
                    status: page.status,
                    consoleErrors: page.consoleErrors,
                    assertions: page.assertions.map { a in
                        AssertionDetail(
                            selector: a.selector, type: a.type,
                            expected: a.expected, actual: a.actual, passed: a.passed
                        )
                    },
                    loadTime: page.loadTime,
                    screenshot: resolveScreenshot(page.screenshot)
                )
            }
        case .facts:
            facts = ValidationPhaseState(status: ps)
            factTotalCount = result.factResult?.results.count ?? 0
            factChecks = result.factResult?.results.map { check in
                FactCheckDetail(
                    factId: check.factId, proves: check.proves, kind: check.kind,
                    artifactPath: check.artifactPath, command: check.command, passed: check.passed,
                    status: check.status, exitCode: check.exitCode, durationMs: check.durationMs,
                    artifact: check.artifact, attachments: check.attachments, reasoning: check.reasoning,
                    stdout: check.stdout, stderr: check.stderr
                )
            }
        case .review:
            review = ValidationPhaseState(status: ps)
            reviewProgress = nil
            if let r = result.reviewResult {
                reviewDetail = ReviewPhaseDetail(
                    status: r.status, reasoning: r.reasoning, issues: r.issues,
                    requirementsCheck: r.requirementsCheck?.map { rc in
                        RequirementCheckDetail(criterion: rc.criterion, met: rc.met, note: rc.note)
                    },
                    screenshots: r.screenshots.compactMap { resolveScreenshot($0) },
                    council: reviewCouncil(from: r)
                )
            }
        case .advisory:
            advisory = ValidationPhaseState(status: ps)
            if let advisoryResult = result.advisoryResult {
                advisoryDetail = AdvisoryQaDetail(
                    status: advisoryResult.status,
                    reasoning: advisoryResult.reasoning,
                    model: advisoryResult.model,
                    durationMs: advisoryResult.durationMs,
                    observations: advisoryResult.observations.map { observation in
                        AdvisoryQaObservationDetail(
                            id: observation.id,
                            scenarioId: observation.scenarioId,
                            status: observation.status,
                            summary: observation.summary,
                            details: observation.details,
                            screenshots: observation.screenshots.compactMap { resolveScreenshot($0) },
                            suggestedFacts: observation.suggestedFacts
                        )
                    },
                    screenshots: advisoryResult.screenshots.compactMap { resolveScreenshot($0) }
                )
            }
        }
        if activePhase == phase {
            activePhase = nil
            activePhaseTiming = nil
        }
    }

    private mutating func markNotStartedDownstreamPhasesSkipped() {
        let skipped = ValidationPhaseState(status: .skipped)
        if lint.status == .notStarted { lint = skipped }
        if sast.status == .notStarted { sast = skipped }
        if build.status == .notStarted { build = skipped }
        if test.status == .notStarted { test = skipped }
        if health.status == .notStarted { health = skipped }
        if pages.status == .notStarted { pages = skipped }
        if facts.status == .notStarted { facts = skipped }
        if review.status == .notStarted { review = skipped }
    }
}

public struct SessionPlan: Sendable {
    public let summary: String
    public let steps: [String]
    public init(summary: String, steps: [String]) {
        self.summary = summary; self.steps = steps
    }
}

public struct PhaseProgress: Sendable {
    public let current: Int
    public let total: Int
    public let description: String
    public init(current: Int, total: Int, description: String) {
        self.current = current; self.total = total; self.description = description
    }
}

public struct AttemptInfo: Sendable {
    public let current: Int
    public let max: Int
    public let reworkCount: Int
    public let lastRecordedAttempt: Int?
    public let workerExecution: WorkerExecutionSummary?
    public init(
        current: Int,
        max: Int,
        reworkCount: Int = 0,
        lastRecordedAttempt: Int? = nil,
        workerExecution: WorkerExecutionSummary? = nil
    ) {
        self.current = current
        self.max = max
        self.reworkCount = reworkCount
        self.lastRecordedAttempt = lastRecordedAttempt
        self.workerExecution = workerExecution
    }
}

public struct WorkerExecutionSummary: Sendable, Equatable {
    public let totalRuns: Int
    public let completed: Int
    public let didNotStart: Int
    public let interrupted: Int
    public let active: Int

    public init(
        totalRuns: Int,
        completed: Int,
        didNotStart: Int,
        interrupted: Int,
        active: Int
    ) {
        self.totalRuns = totalRuns
        self.completed = completed
        self.didNotStart = didNotStart
        self.interrupted = interrupted
        self.active = active
    }
}

func validationAttemptLabel(_ attempts: AttemptInfo) -> String {
    let cycle = attempts.reworkCount > 0 ? "Rework cycle \(attempts.reworkCount) — " : ""
    if let recorded = attempts.lastRecordedAttempt, recorded != attempts.current {
        return "\(cycle)Last check #\(recorded) · Budget used \(attempts.current)/\(attempts.max)"
    }
    return "\(cycle)Validation budget used \(attempts.current) of \(attempts.max)"
}

func workerExecutionLabel(_ summary: WorkerExecutionSummary?) -> String? {
    guard let summary, summary.totalRuns > 0 else { return nil }
    var parts: [String] = []
    if summary.completed > 0 { parts.append("\(summary.completed) completed") }
    if summary.didNotStart > 0 { parts.append("\(summary.didNotStart) did not start") }
    if summary.interrupted > 0 { parts.append("\(summary.interrupted) interrupted") }
    if summary.active > 0 { parts.append("\(summary.active) active") }
    return "Workers: \(parts.joined(separator: " · "))"
}

public struct DeviationItem: Sendable {
    public let step: String
    public let planned: String
    public let actual: String
    public let reason: String
    public init(step: String, planned: String, actual: String, reason: String) {
        self.step = step; self.planned = planned; self.actual = actual; self.reason = reason
    }
}

public struct FactDeviationReplacement: Sendable {
    public let artifactPath: String
    public let command: String
    public let proves: [String]?
    public init(artifactPath: String, command: String, proves: [String]? = nil) {
        self.artifactPath = artifactPath; self.command = command; self.proves = proves
    }
}

public struct FactDeviationItem: Sendable {
    public let factId: String
    public let action: String
    public let reason: String
    public let whyImpossible: String
    public let decision: String?
    public let replacement: FactDeviationReplacement?
    public init(
        factId: String, action: String, reason: String, whyImpossible: String,
        decision: String? = nil, replacement: FactDeviationReplacement? = nil
    ) {
        self.factId = factId; self.action = action; self.reason = reason
        self.whyImpossible = whyImpossible; self.decision = decision; self.replacement = replacement
    }
}

public struct TaskSummary: Sendable {
    public let actualSummary: String
    public let deviations: [DeviationItem]
    public let factEvidence: [FactEvidenceResponse]?
    public let factDeviations: [FactDeviationItem]
    public var deviationCount: Int { deviations.count + factDeviations.count }
    public init(
        actualSummary: String, deviations: [DeviationItem],
        factEvidence: [FactEvidenceResponse]? = nil,
        factDeviations: [FactDeviationItem] = []
    ) {
        self.actualSummary = actualSummary; self.deviations = deviations
        self.factEvidence = factEvidence
        self.factDeviations = factDeviations
    }
}

// MARK: - Pod

/// Fleet-only copy, separate from the recorded failure reason and live activity.
public struct FleetBlocker: Sendable {
    public let title: String?
    public let context: String?
    public let sourcePreservationRecorded: Bool?

    public init(title: String?, context: String? = nil, sourcePreservationRecorded: Bool? = nil) {
        self.title = title
        self.context = context
        self.sourcePreservationRecorded = sourcePreservationRecorded
    }
}

public struct Pod: Identifiable, Sendable {
    public var completionPolicy: String? = nil
    public var researchFindings: ResearchFindingsResponse? = nil
    public var failureClosedAt: String? = nil
    // The original daemon string is used for the compare-and-set request.
    public var failureRevision: String? = nil
    public var isClosedFailure: Bool { status == .failed && failureClosedAt != nil }
    public var hasPendingAzureKill: Bool {
        operatorDisposal?.intent == "azure-sandbox-kill" && operatorDisposal?.state == "cleanup_pending"
    }
    public var needsAttention: Bool {
        hasPendingAzureKill || ((status.needsAttention || isBudgetPaused) && !isClosedFailure && operatorDisposal == nil)
    }
    public var isInCompletedFleet: Bool { status == .complete || status == .killed || isClosedFailure }
    public let id: String
    /// Visibility only. Does not certify termination or release retained resources.
    public var fleetArchivedAt: String? = nil
    public var operatorDisposal: OperatorDisposalReceipt? = nil
    public var status: PodStatus
    public var pod: PodConfig
    public var hasWorktree: Bool
    public var artifactCollectionPending: Bool
    public var branch: String
    /// Compatibility identity key (UUID on composable daemons), not a presentation label.
    public var profileName: String
    public var profileDisplay: PodProfileDisplayResponse? = nil
    public var profileLabel: String { profileDisplay?.label ?? profileName }
    public var task: String
    public var model: String
    public var createdAt: Date? = nil
    public var startedAt: Date
    public var runningAt: Date?
    public var updatedAt: Date

    /// Base branch this pod was forked from (workspace handoff)
    public var baseBranch: String?
    /// Executable contract for contract-based pods.
    public var contract: SpecContractResponse?

    public var diffStats: DiffStats?
    /// Exact unanswered decision identity; compact summaries may not provide it.
    public var escalationId: String?
    /// Durable decision can remain pending even when the visible escalation was cleared.
    public var pendingDecisionId: String?
    public var questionActivity: QuestionActivityResponse?
    public var implementationHoldOffer: ImplementationHoldOffer?
    public var implementationHolds: [ImplementationHoldReceipt]?

    public var questionActivityCaption: String? {
        guard status == .awaitingInput, !isFixDeliveryFailure,
              escalationType == "ask_human" || (escalationType == nil && questionActivity != nil) else { return nil }
        let evidence = questionActivity.flatMap { activity in
            escalationId == activity.decisionId ? activity : nil
        }
        if let settledAt = evidence?.agentSettledAt {
            return "Worker finished its turn at \(settledAt). Waiting for your answer. Source preservation: \(evidence?.sourcePreservedAt == nil ? "not verified" : "verified")."
        }
        if let observedAt = evidence?.workerActivityAt {
            return "Worker activity recorded at \(observedAt) while this question was open."
        }
        return "Question open. Worker activity not confirmed."
    }
    public var escalationQuestion: String?
    public var escalationOptions: [String]?
    public var escalationType: String?
    public var validationChecks: ValidationChecks?
    /// Live per-phase validation state streamed from the daemon as each phase completes.
    public var validationProgress: ValidationProgress?
    public var prUrl: URL?
    public var containerUrl: URL?
    /// Whether this pod's profile has a web UI (gates the Preview card in OverviewTab).
    public var hasWebUi: Bool
    public var plan: SessionPlan?
    public var phase: PhaseProgress?
    public var latestActivity: String?
    public var errorSummary: String?
    public var fleetBlocker: FleetBlocker? = nil
    /// Daemon pause reason ("budget" | "manual" | "provider_limit") from full REST
    /// detail; nil for compact snapshots and older daemons.
    public var pauseReason: String? = nil
    /// Full REST evidence only; fleet previews and socket activity are never saved reasons.
    public var failureDetail: FailureDetail? = nil
    /// Recorded restart/wakeup hold, not a timer-based inference of process exit.
    public var executionRecoveryNote: String? = nil
    public var executionTarget: String? = nil

    /// Positive server-side custody, not a deletion eligibility check. Older daemons
    /// omit it; keep their ordinary explicit controls and let the daemon guard them.
    public var retainedDockerCustody: Bool? = nil
    public var usesRetainedDockerControls: Bool {
        !isWorkspace && executionTarget == "local" && retainedDockerCustody == true
    }
    public var usesValidationHeldDockerControls: Bool {
        !isWorkspace && retainedDockerCustody != true && executionTarget == "local" && status == .reviewRequired &&
          validationChecks?.infrastructureFailure?.code == "EXEC_EXIT_UNVERIFIED"
    }
    public var usesDedicatedDockerControls: Bool {
        usesRetainedDockerControls || usesValidationHeldDockerControls
    }
    public var attempts: AttemptInfo?
    public var queuePosition: Int?

    // Token / cost tracking
    public var inputTokens: Int
    public var outputTokens: Int
    public var costUsd: Double
    public var tokenTelemetryAccuracy: TokenTelemetryAccuracy
    public var commitCount: Int

    /// Task summary reported by the agent at completion
    public var taskSummary: TaskSummary?

    /// Linked pod ID for pod chaining (workspace ↔ worker handoff)
    public var linkedSessionId: String?

    /// Canonical fix pod currently associated with this parent pod.
    public var fixPodId: String?
    /// Number of PR fix sessions spawned/recycled for this parent pod.
    public var prFixAttempts: Int
    /// Maximum PR fix sessions allowed before the parent pod fails.
    public var maxPrFixAttempts: Int

    /// Snapshot of the resolved profile config at pod creation time
    public var profileSnapshot: Profile?
    public var fleetDisplay: PodFleetDisplayResponse?

    /// Host-filesystem path where artifacts were extracted — only set after
    /// an artifact-output pod completes. Used by the Overview tab to offer
    /// "Reveal in Finder".
    public var artifactsPath: String?

    /// Names of sidecars this pod requested at creation (e.g. `["dagger"]`).
    public var requireSidecars: [String]
    /// Map of sidecar name → container id for currently-running sidecars.
    public var sidecarContainerIds: [String: String]
    /// Branches this pod pushed to the configured test repo (cleared on pod end).
    public var testRunBranches: [String]

    /// Set by the daemon when the auto-commit deletion guard aborted a commit —
    /// the host worktree is out of sync with the container. When true, the desktop
    /// must block retry / merge actions and show a recovery banner: the agent's
    /// real work may still live in the container.
    public var worktreeCompromised: Bool

    /// Whether validation is toggled off at runtime — the next validation result will be bypassed.
    public var skipValidation: Bool

    /// Human override recorded when failed validation was approved anyway.
    public var validationWaiver: ValidationWaiver?

    /// Human-readable title from the brief's YAML frontmatter. Nil for standalone pods.
    public var briefTitle: String?

    /// Cached verdict from the agent's `pre_submit_review` MCP tool call.
    /// Surfaced in the pod detail view so reviewers see what the critic flagged
    /// before the daemon's full validation runs.
    public var preSubmitReview: PreSubmitReviewSnapshot?

    /// Latest compact Readiness Review snapshot. Nil means not yet computed or
    /// unavailable from an older daemon/pod.
    public var readinessReview: ReadinessReview?

    /// Iteration counter for the canonical fix pod. 0 for non-fix pods or the
    /// first round; increments each time the fix pod is re-enqueued for a new
    /// round of CI / review feedback.
    public var fixIteration: Int

    /// Number of messages queued for the next fix-pod iteration. Non-zero only on
    /// parent pods that have pending feedback. Driven by the daemon's
    /// `pending_fix_feedback` table (brief 02 serialises this).
    public var queueLength: Int

    /// Up to 10 most-recent queued messages for the popover. Empty when queueLength is 0.
    public var recentQueueMessages: [PodQueueMessage]

    // MARK: - Series (pod dependency DAG)

    /// Series this pod belongs to, or nil for standalone pods.
    public var seriesId: String?
    /// Human-readable series name (shared across all pods in a series).
    public var seriesName: String?
    /// Overall spec description (from context.md), shared across all pods in a series.
    public var seriesDescription: String?
    /// Series design notes (from design.md), shared across all pods in a series.
    public var seriesDesign: String?
    /// Pod IDs this pod depends on. Fan-in supported: a pod is only enqueued
    /// when *all* listed parents reach `validated`.
    public var dependsOnPodIds: [String]
    /// When the dependency gate opened and this pod moved from queued to enqueued.
    public var dependencyStartedAt: Date?

    /// Backward-compat convenience derived from `pod`.
    public var outputMode: OutputMode { pod.legacyOutputMode }

    public var isWorkspace: Bool { pod.agentMode == .interactive }

    public var needsExecutionInspection: Bool {
        status == .running && executionRecoveryNote != nil && errorSummary != nil
    }

    public var hasUnansweredDecision: Bool {
        status == .awaitingInput || escalationId != nil || pendingDecisionId != nil
    }

    public var hasOrphanedValidationDecision: Bool {
        status == .validated && validationWaiver != nil && pendingDecisionId != nil && escalationId == nil
    }

    /// Can this pod be promoted to agent-driven mode (interactive → auto)?
    public var isPromotable: Bool {
        guard pod.isPromotable else { return false }
        switch status {
        case .running, .awaitingInput, .paused: return true
        default: return false
        }
    }

    /// Whether this pod is in a terminal state and can be deleted.
    public var isTerminal: Bool {
        switch status {
        case .complete, .killed, .failed: true
        default: false
        }
    }

    public var duration: String {
        let minutes = Int(Date().timeIntervalSince(startedAt) / 60)
        guard minutes > 0 else { return "<1m" }
        guard minutes >= 60 else { return "\(minutes)m" }
        return "\(minutes / 60)h \(minutes % 60)m"
    }

    public init(
        id: String = UUID().uuidString,
        status: PodStatus,
        pod: PodConfig = PodConfig(),
        hasWorktree: Bool = false,
        artifactCollectionPending: Bool = false,
        branch: String,
        profileName: String,
        task: String = "",
        model: String,
        startedAt: Date,
        updatedAt: Date = Date(),
        baseBranch: String? = nil,
        contract: SpecContractResponse? = nil,
        diffStats: DiffStats? = nil,
        escalationId: String? = nil,
        pendingDecisionId: String? = nil,
        escalationQuestion: String? = nil,
        escalationOptions: [String]? = nil,
        escalationType: String? = nil,
        validationChecks: ValidationChecks? = nil,
        validationProgress: ValidationProgress? = nil,
        prUrl: URL? = nil,
        containerUrl: URL? = nil,
        hasWebUi: Bool = false,
        plan: SessionPlan? = nil,
        phase: PhaseProgress? = nil,
        latestActivity: String? = nil,
        errorSummary: String? = nil,
        attempts: AttemptInfo? = nil,
        queuePosition: Int? = nil,
        inputTokens: Int = 0,
        outputTokens: Int = 0,
        costUsd: Double = 0,
        tokenTelemetryAccuracy: TokenTelemetryAccuracy = .partial,
        commitCount: Int = 0,
        taskSummary: TaskSummary? = nil,
        linkedSessionId: String? = nil,
        fixPodId: String? = nil,
        prFixAttempts: Int = 0,
        maxPrFixAttempts: Int = 0,
        profileSnapshot: Profile? = nil,
        fleetDisplay: PodFleetDisplayResponse? = nil,
        briefTitle: String? = nil,
        seriesId: String? = nil,
        seriesName: String? = nil,
        seriesDescription: String? = nil,
        seriesDesign: String? = nil,
        dependsOnPodIds: [String] = [],
        dependencyStartedAt: Date? = nil,
        artifactsPath: String? = nil,
        requireSidecars: [String] = [],
        sidecarContainerIds: [String: String] = [:],
        testRunBranches: [String] = [],
        worktreeCompromised: Bool = false,
        skipValidation: Bool = false,
        validationWaiver: ValidationWaiver? = nil,
        preSubmitReview: PreSubmitReviewSnapshot? = nil,
        readinessReview: ReadinessReview? = nil,
        fixIteration: Int = 0,
        queueLength: Int = 0,
        recentQueueMessages: [PodQueueMessage] = [],
        runningAt: Date? = nil
    ) {
        self.id = id; self.status = status; self.pod = pod
        self.hasWorktree = hasWorktree
        self.artifactCollectionPending = artifactCollectionPending
        self.branch = branch; self.profileName = profileName; self.task = task
        self.model = model; self.startedAt = startedAt; self.runningAt = runningAt; self.updatedAt = updatedAt
        self.baseBranch = baseBranch
        self.contract = contract
        self.escalationId = escalationId
        self.pendingDecisionId = pendingDecisionId
        self.diffStats = diffStats; self.escalationQuestion = escalationQuestion
        self.escalationOptions = escalationOptions; self.escalationType = escalationType
        self.validationChecks = validationChecks; self.validationProgress = validationProgress; self.prUrl = prUrl
        self.containerUrl = containerUrl; self.hasWebUi = hasWebUi; self.plan = plan; self.phase = phase
        self.latestActivity = latestActivity; self.errorSummary = errorSummary
        self.attempts = attempts; self.queuePosition = queuePosition
        self.inputTokens = inputTokens; self.outputTokens = outputTokens
        self.costUsd = costUsd; self.tokenTelemetryAccuracy = tokenTelemetryAccuracy
        self.commitCount = commitCount
        self.taskSummary = taskSummary; self.linkedSessionId = linkedSessionId
        self.fixPodId = fixPodId
        self.prFixAttempts = prFixAttempts
        self.maxPrFixAttempts = maxPrFixAttempts
        self.profileSnapshot = profileSnapshot
        self.fleetDisplay = fleetDisplay
        self.briefTitle = briefTitle
        self.seriesId = seriesId; self.seriesName = seriesName; self.seriesDescription = seriesDescription
        self.seriesDesign = seriesDesign
        self.dependsOnPodIds = dependsOnPodIds
        self.dependencyStartedAt = dependencyStartedAt
        self.artifactsPath = artifactsPath
        self.requireSidecars = requireSidecars
        self.sidecarContainerIds = sidecarContainerIds
        self.testRunBranches = testRunBranches
        self.worktreeCompromised = worktreeCompromised
        self.skipValidation = skipValidation
        self.validationWaiver = validationWaiver
        self.preSubmitReview = preSubmitReview
        self.readinessReview = readinessReview
        self.fixIteration = fixIteration
        self.queueLength = queueLength
        self.recentQueueMessages = recentQueueMessages
    }

    /// Back-compat init that takes a legacy `OutputMode` and derives a `PodConfig`.
    public init(
        id: String = UUID().uuidString,
        status: PodStatus,
        outputMode: OutputMode,
        branch: String,
        profileName: String,
        task: String = "",
        model: String,
        startedAt: Date,
        updatedAt: Date = Date(),
        baseBranch: String? = nil,
        diffStats: DiffStats? = nil,
        escalationId: String? = nil,
        escalationQuestion: String? = nil,
        escalationOptions: [String]? = nil,
        escalationType: String? = nil,
        validationChecks: ValidationChecks? = nil,
        validationProgress: ValidationProgress? = nil,
        prUrl: URL? = nil,
        containerUrl: URL? = nil,
        plan: SessionPlan? = nil,
        phase: PhaseProgress? = nil,
        latestActivity: String? = nil,
        errorSummary: String? = nil,
        attempts: AttemptInfo? = nil,
        queuePosition: Int? = nil,
        inputTokens: Int = 0,
        outputTokens: Int = 0,
        costUsd: Double = 0,
        commitCount: Int = 0,
        taskSummary: TaskSummary? = nil,
        linkedSessionId: String? = nil,
        fixPodId: String? = nil,
        prFixAttempts: Int = 0,
        maxPrFixAttempts: Int = 0,
        profileSnapshot: Profile? = nil,
        fleetDisplay: PodFleetDisplayResponse? = nil,
        seriesId: String? = nil,
        seriesName: String? = nil,
        seriesDescription: String? = nil,
        dependsOnPodIds: [String] = [],
        dependencyStartedAt: Date? = nil
    ) {
        self.init(
            id: id, status: status,
            pod: PodConfig.fromLegacy(outputMode.rawValue),
            branch: branch, profileName: profileName, task: task, model: model,
            startedAt: startedAt, updatedAt: updatedAt,
            baseBranch: baseBranch,
            diffStats: diffStats,
            escalationId: escalationId,
            escalationQuestion: escalationQuestion, escalationOptions: escalationOptions,
            escalationType: escalationType,
            validationChecks: validationChecks, validationProgress: validationProgress,
            prUrl: prUrl, containerUrl: containerUrl,
            plan: plan, phase: phase,
            latestActivity: latestActivity, errorSummary: errorSummary,
            attempts: attempts, queuePosition: queuePosition,
            inputTokens: inputTokens, outputTokens: outputTokens,
            costUsd: costUsd, commitCount: commitCount,
            taskSummary: taskSummary, linkedSessionId: linkedSessionId,
            fixPodId: fixPodId,
            prFixAttempts: prFixAttempts,
            maxPrFixAttempts: maxPrFixAttempts,
            profileSnapshot: profileSnapshot,
            fleetDisplay: fleetDisplay,
            seriesId: seriesId, seriesName: seriesName, seriesDescription: seriesDescription,
            dependsOnPodIds: dependsOnPodIds,
            dependencyStartedAt: dependencyStartedAt
        )
    }
}

public extension Pod {
    var isFixDeliveryFailure: Bool {
        guard isPrFixPod else { return false }
        switch status {
        case .awaitingInput, .failed:
            return latestActivity?.hasPrefix("Validated fix could not be pushed") == true
        default:
            return false
        }
    }

    var isPrFixPod: Bool {
        linkedSessionId != nil && !isWorkspace
    }

    var hasPrFixContext: Bool {
        isPrFixPod || fixPodId != nil || prFixAttempts > 0
    }

    var prFixAttemptLabel: String? {
        guard prFixAttempts > 0 else { return nil }
        return maxPrFixAttempts > 0
            ? "PR fix attempt \(prFixAttempts)/\(maxPrFixAttempts)"
            : "PR fix attempt \(prFixAttempts)"
    }

    var prFixIterationLabel: String? {
        guard fixIteration > 0 else { return nil }
        return "iteration \(fixIteration)"
    }

    var prFixLifecycleLabel: String? {
        if isPrFixPod, let parent = linkedSessionId {
            let parts = [prFixAttemptLabel, prFixIterationLabel].compactMap { $0 }
            let suffix = parts.isEmpty ? "" : " · \(parts.joined(separator: " · "))"
            return "Fix pod for \(parent)\(suffix)"
        }
        if let fixPodId {
            return [prFixAttemptLabel, "fix pod \(fixPodId)"].compactMap { $0 }
                .joined(separator: " · ")
        }
        return prFixAttemptLabel
    }
}

public struct ValidationWaiver: Sendable, Equatable {
    public var waivedAt: Date
    public var waivedBy: String
    public var reason: String
    public var attempt: Int?
    public var failedPhases: [String]
    public var failedFactIds: [String]
    public var manualDeliveryKind: String?
    public var manualDeliveryCommit: String?
    public var previousBlocker: String?

    public init(
        waivedAt: Date,
        waivedBy: String,
        reason: String,
        attempt: Int?,
        failedPhases: [String],
        failedFactIds: [String],
        manualDeliveryKind: String? = nil,
        manualDeliveryCommit: String? = nil,
        previousBlocker: String? = nil
    ) {
        self.waivedAt = waivedAt
        self.waivedBy = waivedBy
        self.reason = reason
        self.attempt = attempt
        self.failedPhases = failedPhases
        self.failedFactIds = failedFactIds
        self.manualDeliveryKind = manualDeliveryKind
        self.manualDeliveryCommit = manualDeliveryCommit
        self.previousBlocker = previousBlocker
    }
}

/// A single queued feedback message waiting for the next fix-pod iteration.
/// Populated from the daemon's `pending_fix_feedback` table via `recentQueueMessages`
/// on the pod payload.
public struct PodQueueMessage: Sendable, Identifiable {
    public let id: String
    public let message: String
    public let createdAt: Date

    public init(id: String, message: String, createdAt: Date) {
        self.id = id
        self.message = message
        self.createdAt = createdAt
    }
}

/// Cached verdict from the agent's `pre_submit_review` MCP tool call. The
/// daemon stores this snapshot on the pod so its full reviewer can skip
/// Tier 1 when the diff hasn't changed since the agent's pre-submit pass.
public struct PreSubmitReviewSnapshot: Sendable, Equatable {
    public enum Status: String, Sendable {
        case pass, fail, uncertain, skipped
    }
    public var status: Status
    /// Hash of the diff this verdict applies to.
    public var diffHash: String
    public var reasoning: String
    public var issues: [String]
    public var model: String
    public var checkedAt: Date

    public init(
        status: Status,
        diffHash: String,
        reasoning: String,
        issues: [String],
        model: String,
        checkedAt: Date
    ) {
        self.status = status
        self.diffHash = diffHash
        self.reasoning = reasoning
        self.issues = issues
        self.model = model
        self.checkedAt = checkedAt
    }
}
