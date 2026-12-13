import Foundation
import AutopodClient
import AutopodUI

/// Maps daemon API response types to AutopodUI display models.
public enum PodMapper {

  nonisolated(unsafe) private static let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()

  nonisolated(unsafe) private static let isoFormatterNoFraction: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  static func parseDate(_ string: String?) -> Date {
    string.flatMap { parseTimestamp($0) } ?? Date()
  }

  private static func parseTimestamp(_ string: String) -> Date? {
    isoFormatter.date(from: string) ?? isoFormatterNoFraction.date(from: string)
  }

  private static func parseCreationTime(_ string: String) -> Date? {
    // pods.created_at defaults to SQLite datetime('now'): YYYY-MM-DD HH:MM:SS in UTC.
    if string.utf8.count == 19, string.dropFirst(10).first == " " {
      return isoFormatterNoFraction.date(from: string.replacingOccurrences(of: " ", with: "T") + "Z")
    }
    return parseTimestamp(string)
  }

  private static func mapFactDeviation(_ dto: FactDeviationRequestResponse) -> FactDeviationItem {
    let replacement = dto.replacement.map {
      FactDeviationReplacement(
        artifactPath: $0.artifactPath,
        command: $0.command,
        proves: $0.proves
      )
    }
    return FactDeviationItem(
      factId: dto.factId,
      action: dto.action,
      reason: dto.reason,
      whyImpossible: dto.whyImpossible,
      decision: dto.decision,
      replacement: replacement
    )
  }

  // MARK: - Screenshot ref mapping

  /// Maps a `ScreenshotRefResponse` DTO to the UI model `ScreenshotRef`.
  /// Returns nil when `dto` is nil or `baseURL` is nil or the source string is unrecognised.
  static func mapScreenshotRef(
    _ dto: ScreenshotRefResponse?,
    baseURL: URL?
  ) -> ScreenshotRef? {
    guard let dto, let baseURL else { return nil }
    let source: ScreenshotRef.Source
    switch dto.source {
    case "smoke": source = .smoke
    case "fact": source = .fact
    case "review": source = .review
    case "advisory": source = .advisory
    default: return nil
    }
    guard let url = URL(string: dto.url, relativeTo: baseURL)?.absoluteURL else { return nil }
    return ScreenshotRef(url: url, source: source, label: dto.path)
  }

  // MARK: - API responses → Pod

  private struct ValidationBlocker {
    let title: String
    let context: String
  }

  private static let factOperationLabels = [
    "artifact-stat": "Facts artifact existence check",
    "artifact-hash": "Facts artifact hashing",
    "command": "Facts command",
    "attachments": "Facts attachment listing"
  ]

  private static func validationBlocker(_ response: SessionResponse, status: PodStatus) -> ValidationBlocker? {
    guard status == .reviewRequired || status == .failed,
          let v = response.lastValidationResult, v.podId == response.id, v.overall == "fail",
          let started = response.runningAt.flatMap(parseTimestamp),
          let timestamp = parseTimestamp(v.timestamp), let updated = parseTimestamp(response.updatedAt),
          timestamp >= started, timestamp <= updated,
          response.lastCommitAt.map({ parseTimestamp($0).map { timestamp >= $0 } ?? false }) ?? true,
          v.attempt == response.validationAttempts
            // The daemon restores an attempt on infrastructure failures.
            || (v.infrastructureFailure != nil && v.attempt > 0 && v.attempt - 1 == response.validationAttempts)
    else { return nil }
    func checks(_ title: String) -> ValidationBlocker {
      ValidationBlocker(title: title, context: "Validation attempt \(v.attempt) · see checks")
    }
    let labels = [
      "setup": "Setup", "lint": "Lint", "sast": "SAST", "build": "Build", "test": "Test",
      "health": "Health", "pages": "Pages", "facts": "Facts", "review": "Review"
    ]
    if let failure = v.infrastructureFailure {
      let phase = labels[failure.phase] ?? "Validation"
      let factOperation = failure.phase == "facts" ? failure.factOperation.flatMap { factOperationLabels[$0] } : nil
      let operation = factOperation ?? phase
      if failure.code == "EXEC_EXIT_UNVERIFIED" && failure.execution?.observedExitCode == nil {
        return ValidationBlocker(title: "\(factOperation ?? "\(phase) command") exit unverified", context: "Inspect recovery before retrying.")
      }
      if ["EXEC_EXIT_UNVERIFIED", "CONTINUATION_OUTCOME_UNVERIFIED",
          "AZURE_SANDBOX_EXEC_INVALID_RESPONSE", "VALIDATION_ENGINE_TERMINATION_UNVERIFIED"].contains(failure.code)
          || ["failed", "unverified"].contains(failure.execution?.cleanup ?? "") {
        return ValidationBlocker(title: "\(operation) termination unverified", context: "Inspect recovery before retrying.")
      }
      if failure.execution?.cause == "timeout" { return checks("\(operation) timed out") }
      switch failure.code {
      case "VALIDATION_RUNNER_CRASHED": return checks("\(operation) runner crashed")
      case "PROCESS_MEMORY_EXHAUSTED", "SANDBOX_MEMORY_EXHAUSTED": return checks("\(operation) process memory exhausted")
      case "PROCESS_KILLED": return checks("\(operation) process killed")
      default: return checks("\(operation) infrastructure failed")
      }
    }
    if v.reviewSkipKind == "review-timeout" { return checks("Review timed out") }
    if v.reviewSkipKind == "review-failed" || v.taskReview?.reviewBatch?.infrastructureUnavailable == true {
      return checks("Review infrastructure failed")
    }
    let phases: [(String, String?)] = [
      ("Setup", v.setup?.status), ("Lint", v.lint?.status), ("SAST", v.sast?.status),
      ("Dependency Audit", v.dependencyAudit?.thresholdFailed == true ? "fail" : nil),
      ("Build", v.smoke.build.status), ("Test", v.test?.status),
      ("Health", v.smoke.health.status),
      ("Pages", v.smoke.pages.contains { $0.status == "fail" } ? "fail" : nil),
      ("Facts", v.factValidation?.status), ("Review", v.taskReview?.status)
    ]
    return phases.first { $0.1 == "fail" }.map { checks("\($0.0) failed") }
  }

  private static func hasFleetBlocker(_ status: PodStatus) -> Bool {
    status == .reviewRequired || status == .failed
  }

  private static func fleetBlocker(
    status: PodStatus, reason: String?, mergeReason: String?, recoveryNote: String?,
    finalization: FinalizationResponse?, validation: ValidationBlocker? = nil
  ) -> FleetBlocker? {
    guard hasFleetBlocker(status) else { return nil }
    let recorded = [reason, mergeReason, recoveryNote]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty }
    // The compact wire exposes the daemon's reason, not the validation result.
    // Match only the known labels, not arbitrary detail from the reason.
    let exitUnverifiedTitle = recorded.flatMap { text -> String? in
      if text.hasPrefix("Validation interrupted; command exit unverified") {
        return "Validation command exit unverified"
      }
      return factOperationLabels.values.first {
        text.hasPrefix("Validation interrupted; exit unverified during \($0):")
      }.map { "\($0) exit unverified" }
    }
    return FleetBlocker(
      title: validation?.title ?? exitUnverifiedTitle ?? recorded,
      context: validation?.context ?? (exitUnverifiedTitle != nil ? "Inspect recovery before retrying." : nil),
      sourcePreservationRecorded: finalization.map { $0.sourcePreservedAt != nil }
    )
  }

  public static func map(_ response: CompactPodResponse, baseURL: URL? = nil) -> Pod {
    let status = PodStatus(rawValue: response.status) ?? .queued
    let searchableTask = [response.taskSummary, response.taskExcerpt]
      .compactMap { $0 }
      .joined(separator: "\n")
    let config = PodConfig(
      agentMode: AgentMode(rawValue: response.options.agentMode) ?? .auto,
      output: OutputTarget(rawValue: response.options.output) ?? .pr,
      validate: response.options.validate,
      validationSuite: response.options.validationSuite
        ?? (response.options.validate ? "full" : "off"),
      advisoryBrowserQaEnabled: response.options.advisoryBrowserQaEnabled,
      promotable: response.options.promotable
    )
    let recoveryNote: String? = response.lastRecoveryTrigger != nil ? response.lastCorrectionMessage : nil
    let evidenceDiagnostic: String? = response.recordDiagnostics.flatMap { records in
      records.isEmpty ? nil : "Saved evidence unavailable in this view: " + records.map { "\($0.field) (\($0.code))" }.joined(separator: ", ")
    }
    let activeProgress = status == .running || status == .validating ? response.progressSummary : nil
    let finalizationActivity = hasFleetBlocker(status) || status == .awaitingInput ? nil : response.finalization?.operatorSummary
    let latestActivity = recoveryNote
      ?? activeProgress
      ?? finalizationActivity
      ?? evidenceDiagnostic
      ?? response.progressSummary
      ?? response.lastCorrectionMessage
      ?? response.mergeBlockReason
      ?? response.failureReason
    var result = Pod(
      id: response.id,
      status: status,
      pod: config,
      hasWorktree: response.worktreePath != nil,
      artifactCollectionPending: response.status == "failed" && (response.options.output == "artifact" || response.completionPolicy == "accept-findings")
        && (response.finalization?.phase == "preserving" || (response.completionPolicy == "accept-findings" && response.finalization?.phase == "ready")) && response.finalization?.agentSettledAt != nil
        && response.finalization?.pendingDecisionId == nil,
      branch: response.branch,
      profileName: response.profileName,
      task: searchableTask.isEmpty ? response.title : searchableTask,
      model: response.model,
      startedAt: parseDate(response.startedAt ?? response.createdAt),
      updatedAt: parseDate(response.updatedAt),
      baseBranch: response.baseBranch,
      diffStats: DiffStats(
        added: response.linesAdded ?? 0,
        removed: response.linesRemoved ?? 0,
        files: response.filesChanged ?? 0
      ),
      pendingDecisionId: response.finalization?.pendingDecisionId,
      escalationQuestion: response.pendingEscalationSummary,
      containerUrl: response.previewUrl.flatMap(URL.init(string:)),
      hasWebUi: response.hasWebUi,
      phase: response.display?.progress.map { PhaseProgress(current: $0.currentPhase, total: $0.totalPhases, description: $0.description) },
      latestActivity: latestActivity,
      errorSummary: response.failureReason,
      inputTokens: response.inputTokens ?? 0,
      outputTokens: response.outputTokens ?? 0,
      costUsd: response.costUsd ?? 0,
      tokenTelemetryAccuracy:
        TokenTelemetryAccuracy(rawValue: response.tokenTelemetryAccuracy ?? "partial") ?? .partial,
      fleetDisplay: response.display,
      briefTitle: response.title,
      seriesId: response.seriesId,
      seriesName: response.seriesName,
      dependsOnPodIds: response.dependsOnPodIds ?? [],
      runningAt: response.runningAt.map { parseDate($0) }
    )
    result.questionActivity = response.questionActivity
    result.implementationHolds = response.implementationHolds
    result.createdAt = parseCreationTime(response.createdAt)
    result.profileDisplay = response.profileDisplay
    result.executionTarget = response.executionTarget
    result.pauseReason = response.pauseContext?.reason
    result.fleetArchivedAt = response.fleetArchivedAt
    result.operatorDisposal = response.operatorDisposal
    result.retainedDockerCustody = response.retainedDockerCustody
    result.fleetBlocker = fleetBlocker(status: status, reason: response.failureReason,
      mergeReason: response.mergeBlockReason, recoveryNote: recoveryNote, finalization: response.finalization)
    result.executionRecoveryNote = recoveryNote
    result.completionPolicy = response.completionPolicy
    result.failureClosedAt = response.failureClosedAt
    result.failureRevision = response.updatedAt
    return result
  }

  public static func map(_ response: SessionResponse, baseURL: URL? = nil) -> Pod {
    let status = PodStatus(rawValue: response.status) ?? .queued
    // The daemon always ships PodOptions under `options` on the wire (Pod.options is
    // non-optional in shared). If it's missing, we're talking to an incompatible
    // daemon — don't silently coerce via the lossy legacy outputMode path, which
    // collapses {interactive, artifact} → {interactive, branch} and has caused
    // real user-visible bugs (wrong badge, missing Markdown tab). Log + default
    // instead, so the failure mode is a stale UI rather than silently-wrong state.
    let pod: PodConfig = {
      if let p = response.pod {
        let agent = AgentMode(rawValue: p.agentMode) ?? .auto
        let output = OutputTarget(rawValue: p.output) ?? .pr
        return PodConfig(
          agentMode: agent,
          output: output,
          validate: p.validate,
          validationSuite: p.validationSuite ?? (p.validate ? "full" : "off"),
          advisoryBrowserQaEnabled: p.advisoryBrowserQaEnabled,
          promotable: p.promotable
        )
      }
      print("[PodMapper] WARNING: pod \(response.id) response missing `options` — daemon/client version skew?")
      return PodConfig()
    }()

    // Map escalation from pending escalation
    let escalationId: String? = {
      guard let escalation = response.pendingEscalation,
            escalation.response == nil, escalation.requiresHumanResponse, !escalation.id.isEmpty else { return nil }
      return escalation.id
    }()

    let escalationQuestion: String? = {
      guard let esc = response.pendingEscalation, esc.response == nil, esc.requiresHumanResponse else { return nil }
      if esc.type == "action_approval", let actionName = esc.payload.actionName {
        // Include params so the reviewer sees which resource is being accessed
        if let params = esc.payload.params, !params.isEmpty {
          let details = params.sorted(by: { $0.key < $1.key })
            .map { "\($0.key): \($0.value.displayValue)" }
            .joined(separator: ", ")
          return "Approve action: \(actionName) (\(details))"
        }
        return "Approve action: \(actionName)"
      }
      // validation_override: payload has findings/attempt/maxAttempts but no
      // question/description — synthesise one so the input card renders. Without
      // this the pod sits in awaiting_input with no UI to respond.
      if esc.type == "validation_override" {
        let findings = esc.payload.findings ?? []
        let counts = Dictionary(grouping: findings) { finding in
          finding.provenance ?? "current"
        }.mapValues(\.count)
        let countSummary = [
          counts["current"].map { "\($0) current" },
          counts["carried"].map { "\($0) historical" },
          counts["human_requirement"].map { "\($0) human-review" },
        ].compactMap { $0 }.joined(separator: ", ")
        let header: String = {
          if let attempt = esc.payload.attempt, let max = esc.payload.maxAttempts {
            return "Validation needs a human decision after \(attempt)/\(max) attempts: \(countSummary)."
          }
          return "Validation needs a human decision: \(countSummary)."
        }()
        let body = findings.isEmpty
          ? ""
          : "\n\n" + findings.enumerated()
              .map {
                let label = switch $0.element.provenance {
                case "carried": "Historical — awaiting closure"
                case "human_requirement": "Human review"
                default: "Current — independently confirmed"
                }
                return "\($0.offset + 1). [\(label)] \($0.element.description)"
              }
              .joined(separator: "\n")
        let provenance: String = {
          guard let adjudication = esc.payload.adjudication else { return "" }
          let head = adjudication.reviewedHead.map { String($0.prefix(7)) } ?? "unknown"
          let diff = adjudication.diffHash.map { String($0.prefix(12)) } ?? "unknown"
          return "\n\nIndependent review: HEAD \(head) · diff \(diff)."
        }()
        let hint = "\n\nReply `dismiss` to override all, `dismiss 1,3` for specific items, or any other text as guidance for the agent."
        return header + body + provenance + hint
      }
      if esc.type == "request_credential" {
        if let reason = esc.payload.reason?.trimmingCharacters(in: .whitespacesAndNewlines),
           !reason.isEmpty {
          return reason
        }
        let service = switch esc.payload.service {
        case "github": "GitHub"
        case "ado": "ADO"
        default: "git provider"
        }
        return "Credential update required for \(service). Update the profile PAT, then reply to retry."
      }
      if let question = esc.payload.question, let recommendation = esc.payload.recommendation {
        return question + "\n\nRecommendation: " + recommendation
      }
      return esc.payload.question ?? esc.payload.description
    }()
    let escalationOptions: [String]? = {
      guard let esc = response.pendingEscalation, esc.response == nil, esc.requiresHumanResponse else { return nil }
      guard let opts = esc.payload.options, !opts.isEmpty else { return nil }
      return opts
    }()
    let escalationType: String? = {
      guard let esc = response.pendingEscalation, esc.response == nil, esc.requiresHumanResponse else { return nil }
      return esc.type
    }()

    // Map validation checks from last validation result
    let validationChecks: ValidationChecks? = {
      guard let v = response.lastValidationResult else { return nil }
      let buildOutput = v.smoke.build.status == "fail" && !v.smoke.build.output.isEmpty
        ? v.smoke.build.output : nil
      let setupOutput = v.setup?.failureOutput
      let testOutput: String? = {
        guard let t = v.test, t.status != "pass" else { return nil }
        let combined = [t.stdout, t.stderr].compactMap { $0 }.joined(separator: "\n")
        return combined.isEmpty ? nil : combined
      }()
      let lintOutput: String? = v.lint?.status == "fail" ? (v.lint?.output.isEmpty == false ? v.lint?.output : nil) : nil
      let sastOutput: String? = v.sast?.status == "fail" ? (v.sast?.output.isEmpty == false ? v.sast?.output : nil) : nil
      let healthCheck = HealthCheckDetail(
        status: v.smoke.health.status,
        url: v.smoke.health.url,
        responseCode: v.smoke.health.responseCode,
        duration: v.smoke.health.duration,
        responseBody: v.smoke.health.responseBody
      )
      let pages: [PageDetail]? = v.smoke.pages.isEmpty ? nil : v.smoke.pages.map { p in
        PageDetail(
          path: p.path,
          status: p.status,
          consoleErrors: p.consoleErrors,
          assertions: p.assertions.map { a in
            AssertionDetail(selector: a.selector, type: a.type, expected: a.expected, actual: a.actual, passed: a.passed)
          },
          loadTime: p.loadTime,
          screenshot: mapScreenshotRef(p.screenshot, baseURL: baseURL)
        )
      }
      let factValidation: Bool? = v.factValidation.flatMap { $0.status == "skip" ? nil : ($0.status == "pass") }
      let factChecks: [FactCheckDetail]? = v.factValidation?.results.map { r in
        FactCheckDetail(
          factId: r.factId, proves: r.proves, kind: r.kind, artifactPath: r.artifactPath,
          command: r.command, passed: r.passed, status: r.status, exitCode: r.exitCode,
          durationMs: r.durationMs, artifact: r.artifact, attachments: r.attachments,
          reasoning: r.reasoning,
          stdout: r.stdout, stderr: r.stderr
        )
      }
      let requirementsCheck: [RequirementCheckDetail]? = v.taskReview?.requirementsCheck?.map { r in
        RequirementCheckDetail(criterion: r.criterion, met: r.met, note: r.note)
      }
      let taskReviewScreenshots: [ScreenshotRef]? = {
        guard let ss = v.taskReview?.screenshots, !ss.isEmpty else { return nil }
        let refs = ss.compactMap { mapScreenshotRef($0, baseURL: baseURL) }
        return refs.isEmpty ? nil : refs
      }()
      let advisoryQa: AdvisoryQaDetail? = v.advisoryBrowserQa.map { advisory in
        AdvisoryQaDetail(
          status: advisory.status,
          reasoning: advisory.reasoning,
          model: advisory.model,
          durationMs: advisory.durationMs,
          observations: advisory.observations.map { observation in
            AdvisoryQaObservationDetail(
              id: observation.id,
              scenarioId: observation.scenarioId,
              status: observation.status,
              summary: observation.summary,
              details: observation.details,
              screenshots: observation.screenshots.compactMap { mapScreenshotRef($0, baseURL: baseURL) },
              suggestedFacts: observation.suggestedFacts
            )
          },
          screenshots: advisory.screenshots.compactMap { mapScreenshotRef($0, baseURL: baseURL) }
        )
      }
      let proofOfWorkScreenshots: [ScreenshotRef]? = {
        let smokeShots = v.smoke.pages.compactMap { p in
          mapScreenshotRef(p.screenshot, baseURL: baseURL)
        }
        let factShots = (v.factValidation?.results ?? []).flatMap { fact in
          (fact.attachments ?? []).compactMap { attachment in
            mapScreenshotRef(attachment.screenshot, baseURL: baseURL)
          }
        }
        let shots = smokeShots + factShots
        return shots.isEmpty ? nil : shots
      }()
      let dismissedFindingIds = Set(
        (response.validationOverrides ?? [])
          .filter { $0.action == "dismiss" }
          .map { $0.findingId }
      )
      return ValidationChecks(
        smoke: v.smoke.status == "pass",
        reusedEvidence: ["lint": v.lint?.reusedEvidence, "test": v.test?.reusedEvidence].compactMapValues { $0 },
        setup: mapTriState(v.setup?.status),
        build: mapTriState(v.smoke.build.status),
        tests: mapTriState(v.test?.status),
        lint: mapTriState(v.lint?.status),
        sast: mapTriState(v.sast?.status),
        dependencyAudit: v.dependencyAudit,
        review: mapTriState(v.taskReview?.status),
        setupOutput: setupOutput,
        buildOutput: buildOutput,
        testOutput: testOutput,
        lintOutput: lintOutput,
        sastOutput: sastOutput,
        reviewIssues: v.taskReview?.issues,
        reviewFindings: response.lastValidationFindings,
        reviewCouncil: reviewCouncil(from: v.taskReview),
        dismissedFindingIds: dismissedFindingIds,
        reviewReasoning: v.taskReview?.reasoning,
        reviewSkipReason: v.reviewSkipReason,
        reviewSkipKind: v.reviewSkipKind,
        infrastructureFailure: v.infrastructureFailure,
        operationDiagnostic: v.operationDiagnostic,
        validationSuite: v.validationSuite,
        healthCheck: healthCheck,
        pages: pages,
        factValidation: factValidation,
        factChecks: factChecks,
        requirementsCheck: requirementsCheck,
        taskReviewScreenshots: taskReviewScreenshots,
        advisoryQa: advisoryQa,
        proofOfWorkScreenshots: proofOfWorkScreenshots,
        correctionMessage: response.lastCorrectionMessage
      )
    }()

    // Map diff stats
    let diffStats: DiffStats? = {
      guard response.filesChanged > 0 || response.linesAdded > 0 || response.linesRemoved > 0
      else { return nil }
      return DiffStats(
        added: response.linesAdded,
        removed: response.linesRemoved,
        files: response.filesChanged
      )
    }()

    // Map plan
    let plan: SessionPlan? = {
      guard let p = response.plan else { return nil }
      return SessionPlan(summary: p.summary, steps: p.steps)
    }()

    // Map phase progress
    let phase: PhaseProgress? = {
      guard let p = response.progress else { return nil }
      return PhaseProgress(
        current: p.currentPhase,
        total: p.totalPhases,
        description: p.description
      )
    }()

    // Map attempt info
    let attempts: AttemptInfo? = {
      let rework = response.reworkCount ?? 0
      // Infrastructure interruptions restore the retry slot. Keep the recorded
      // run and worker history visible even when the charged count is zero.
      guard response.validationAttempts > 0 || rework > 0
        || response.lastValidationResult?.podId == response.id
        || response.providerAttempts?.isEmpty == false else { return nil }
      let workerExecution = response.providerAttempts.flatMap { providerAttempts in
        guard !providerAttempts.isEmpty else { return nil as WorkerExecutionSummary? }
        var completed = 0
        var didNotStart = 0
        var interrupted = 0
        var active = 0

        for attempt in providerAttempts {
          if attempt.outcome == "completed" {
            completed += 1
          } else if attempt.outcome == nil {
            active += 1
          } else if attempt.outcome == "failed",
                    attempt.nativeSessionId == nil,
                    attempt.inputTokens == 0,
                    attempt.outputTokens == 0,
                    attempt.preSubmitReviewRuns == 0 {
            didNotStart += 1
          } else {
            interrupted += 1
          }
        }

        return WorkerExecutionSummary(
          totalRuns: providerAttempts.count,
          completed: completed,
          didNotStart: didNotStart,
          interrupted: interrupted,
          active: active
        )
      }
      return AttemptInfo(
        current: response.validationAttempts,
        max: response.maxValidationAttempts,
        reworkCount: rework,
        lastRecordedAttempt: response.lastValidationResult.flatMap { $0.podId == response.id ? $0.attempt : nil },
        workerExecution: workerExecution
      )
    }()

    // Map task summary
    let taskSummary: TaskSummary? = {
      guard let ts = response.taskSummary else { return nil }
      return TaskSummary(
        actualSummary: ts.actualSummary,
        deviations: ts.deviations.map {
          DeviationItem(step: $0.step, planned: $0.planned, actual: $0.actual, reason: $0.reason)
        },
        factEvidence: ts.factEvidence,
        factDeviations: (ts.factDeviations ?? []).map(Self.mapFactDeviation)
      )
    }()

    let validation = validationBlocker(response, status: status)
    // Error summary for failed pods
    let errorSummary: String? = {
      guard status == .paused || status == .failed || status == .killed || status == .reviewRequired else { return nil }
      if let failureReason = response.failureReason, !failureReason.isEmpty {
        return failureReason
      }
      if hasFleetBlocker(status) { return validation?.title }
      // Preserve the existing detail fallback for paused/killed pods.
      if let issues = response.lastValidationResult?.taskReview?.issues, !issues.isEmpty {
        return issues.first
      }
      if let smoke = response.lastValidationResult?.smoke, smoke.status == "fail" {
        if smoke.build.status == "fail" {
          return "Build failed"
        }
        if smoke.health.status == "fail" {
          return "Health check failed"
        }
      }
      return nil
    }()

    let prUrl: URL? = response.prUrl.flatMap { URL(string: $0) }
    let containerUrl: URL? = response.previewUrl.flatMap { URL(string: $0) }
    let hasWebUi: Bool = response.hasWebUi ?? false
    let evidenceDiagnostic: String? = response.recordDiagnostics.flatMap { records in
      records.isEmpty ? nil : "Saved evidence unavailable in this view: " + records.map { "\($0.field) (\($0.code))" }.joined(separator: ", ")
    }
    let recoveryNote = response.lastRecoveryTrigger != nil ? response.lastCorrectionMessage : nil
    let activeProgress = status == .running || status == .validating ? phase?.description : nil
    let hidesFinalizationActivity = hasFleetBlocker(status) || (status == .awaitingInput && escalationType == "ask_human")
    let latestActivity = recoveryNote
      ?? activeProgress
      ?? evidenceDiagnostic
      ?? (hidesFinalizationActivity ? nil : response.finalization?.operatorSummary)
      ?? response.failureReason
      ?? response.mergeBlockReason
      ?? response.plan?.summary
    let profileSnapshotMapped: Profile? = response.profileSnapshot.map { ProfileMapper.map($0) }
    let dependsOnPodIds: [String] = response.dependsOnPodIds
      ?? (response.dependsOnPodId.map { [$0] } ?? [])
    let dependencyStartedAt: Date? = response.dependencyStartedAt.map { parseDate($0) }
    let runningAt: Date? = response.runningAt.map { parseDate($0) }

    var result = Pod(
      id: response.id,
      status: status,
      pod: pod,
      hasWorktree: response.worktreePath != nil,
      artifactCollectionPending: response.status == "failed" && (pod.output == .artifact || response.completionPolicy == "accept-findings")
        && (response.finalization?.phase == "preserving" || (response.completionPolicy == "accept-findings" && response.finalization?.phase == "ready")) && response.finalization?.agentSettledAt != nil
        && response.finalization?.pendingDecisionId == nil,
      branch: response.branch,
      profileName: response.profileName,
      task: response.task,
      model: response.model,
      startedAt: parseDate(response.startedAt ?? response.createdAt),
      updatedAt: parseDate(response.updatedAt),
      baseBranch: response.baseBranch,
      contract: response.contract,
      diffStats: diffStats,
      escalationId: escalationId,
      pendingDecisionId: response.finalization?.pendingDecisionId,
      escalationQuestion: escalationQuestion,
      escalationOptions: escalationOptions,
      escalationType: escalationType,
      validationChecks: validationChecks,
      prUrl: prUrl,
      containerUrl: containerUrl,
      hasWebUi: hasWebUi,
      plan: plan,
      phase: phase,
      latestActivity: latestActivity,
      errorSummary: errorSummary,
      attempts: attempts,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      costUsd: response.costUsd,
      tokenTelemetryAccuracy:
        TokenTelemetryAccuracy(rawValue: response.tokenTelemetryAccuracy ?? "partial") ?? .partial,
      commitCount: response.commitCount,
      taskSummary: taskSummary,
      linkedSessionId: response.linkedPodId ?? response.linkedSessionId,
      fixPodId: response.fixPodId,
      prFixAttempts: response.prFixAttempts ?? 0,
      maxPrFixAttempts: response.maxPrFixAttempts ?? 0,
      profileSnapshot: profileSnapshotMapped,
      fleetDisplay: response.display,
      briefTitle: response.briefTitle,
      seriesId: response.seriesId,
      seriesName: response.seriesName,
      seriesDescription: response.seriesDescription,
      seriesDesign: response.seriesDesign,
      dependsOnPodIds: dependsOnPodIds,
      dependencyStartedAt: dependencyStartedAt,
      artifactsPath: response.artifactsPath,
      requireSidecars: response.requireSidecars ?? [],
      sidecarContainerIds: response.sidecarContainerIds ?? [:],
      testRunBranches: response.testRunBranches ?? [],
      readinessReview: mapReadinessReview(response.readinessReview),
      runningAt: runningAt
    )
    result.questionActivity = response.questionActivity ?? response.finalization.flatMap { finalization in
      guard let decision = finalization.pendingDecisionId, decision == escalationId,
            escalationType == "ask_human", let settled = finalization.agentSettledAt else { return nil }
      return QuestionActivityResponse(decisionId: decision, agentSettledAt: settled, sourcePreservedAt: finalization.sourcePreservedAt)
    }
    result.implementationHolds = response.implementationHolds
    result.implementationHoldOffer = response.implementationHoldOffer
    result.createdAt = parseCreationTime(response.createdAt)
    result.worktreeCompromised = response.worktreeCompromised ?? false
    result.failureDetail = FailureDetail(
      podID: result.id, updatedAt: result.updatedAt, status: result.status,
      reason: response.failureReason, validationTitle: validation?.title
    )
    result.fleetBlocker = fleetBlocker(status: status, reason: response.failureReason,
      mergeReason: response.mergeBlockReason, recoveryNote: recoveryNote, finalization: response.finalization,
      validation: result.failureOverviewTitle == validation?.title ? validation : nil)
    result.skipValidation = response.skipValidation
    result.pauseReason = response.pauseReason
    result.executionTarget = response.executionTarget
    result.validationWaiver = mapValidationWaiver(response.validationWaiver)
    result.preSubmitReview = mapPreSubmitReview(response.preSubmitReview)
    result.fixIteration = response.fixIteration ?? 0
    result.executionRecoveryNote = recoveryNote
    result.completionPolicy = response.completionPolicy
    result.researchFindings = response.researchFindings
    result.failureClosedAt = response.failureClosedAt
    result.failureRevision = response.updatedAt
    result.queueLength = response.queueLength ?? 0
    result.recentQueueMessages = (response.recentQueueMessages ?? []).map { msg in
      PodQueueMessage(
        id: msg.id,
        message: msg.message,
        createdAt: Date(timeIntervalSince1970: Double(msg.createdAt) / 1000)
      )
    }
    if let snapshot = response.validationPhaseProgress {
      var progress = ValidationProgress.initial(attempt: response.validationAttempts)
      progress.advancePhaseEvent(snapshot.eventId)
      if let active = snapshot.active, let phase = ValidationPhase(rawValue: active.phase) {
        progress.markStarted(phase, timing: mapPhaseTiming(active.startedAt, estimate: active.estimate))
      }
      result.validationProgress = progress
    }
    if let reviewProgress = mapReviewProgress(response.reviewProgress) {
      var validationProgress = result.validationProgress
        ?? ValidationProgress.initial(attempt: reviewProgress.attempt)
      validationProgress.reviewProgress = reviewProgress
      validationProgress.markStarted(.review)
      result.validationProgress = validationProgress
    }
    result.profileDisplay = response.profileDisplay
    result.fleetArchivedAt = response.fleetArchivedAt
    result.operatorDisposal = response.operatorDisposal
    result.retainedDockerCustody = response.retainedDockerCustody
    return result
  }

  static func mapPhaseTiming(_ startedAt: String, estimate: ValidationPhaseEstimateResponse?) -> ValidationPhaseTiming? {
    guard let date = isoFormatter.date(from: startedAt) ?? isoFormatterNoFraction.date(from: startedAt) else {
      return nil
    }
    return ValidationPhaseTiming(startedAt: date, estimate: estimate)
  }

  static func mapReviewProgress(_ response: ReviewProgressResponse?) -> LiveReviewProgress? {
    guard let response, let stage = LiveReviewStage(rawValue: response.stage) else { return nil }
    return LiveReviewProgress(
      attempt: response.attempt,
      startedAt: parseDate(response.startedAt),
      updatedAt: parseDate(response.updatedAt),
      elapsedMs: response.elapsedMs,
      guardrailMs: response.guardrailMs,
      stage: stage,
      axes: response.axes.compactMap { axis in
        guard let status = LiveReviewAxisStatus(rawValue: axis.status) else { return nil }
        return LiveReviewAxis(
          axis: axis.axis,
          status: status,
          attempt: axis.attempt,
          durationMs: axis.durationMs,
          failureKind: axis.failureKind
        )
      }
    )
  }

  static func mapPreSubmitReview(_ snapshot: PreSubmitReviewSnapshotResponse?)
    -> PreSubmitReviewSnapshot?
  {
    guard let snapshot else { return nil }
    let status =
      PreSubmitReviewSnapshot.Status(rawValue: snapshot.status) ?? .skipped
    let checkedAt = isoFormatter.date(from: snapshot.checkedAt) ?? Date()
    return PreSubmitReviewSnapshot(
      status: status,
      diffHash: snapshot.diffHash,
      reasoning: snapshot.reasoning,
      issues: snapshot.issues,
      model: snapshot.model,
      checkedAt: checkedAt
    )
  }

  static func mapValidationWaiver(_ waiver: ValidationWaiverResponse?) -> ValidationWaiver? {
    guard let waiver else { return nil }
    return ValidationWaiver(
      waivedAt: isoFormatter.date(from: waiver.waivedAt) ?? Date(),
      waivedBy: waiver.waivedBy,
      reason: waiver.reason,
      attempt: waiver.attempt,
      failedPhases: waiver.failedPhases,
      failedFactIds: waiver.failedFactIds,
      manualDeliveryKind: waiver.manualDelivery?.kind,
      manualDeliveryCommit: waiver.manualDelivery?.commitSha,
      previousBlocker: waiver.previousBlocker
    )
  }

  static func mapReadinessReview(_ review: ReadinessReviewResponse?) -> ReadinessReview? {
    guard let review else { return nil }
    return ReadinessReview(
      status: ReadinessStatus(rawValue: review.status) ?? .notAvailable,
      summary: review.summary,
      computedAt: parseDate(review.computedAt),
      scope: ReadinessScope(rawValue: review.scope) ?? .pod,
      areas: review.areas.map(mapReadinessArea),
      findings: review.findings.map(mapReadinessFinding),
      approval: mapReadinessApproval(review.approval)
    )
  }

  private static func mapReadinessArea(_ area: ReadinessAreaReviewResponse)
    -> ReadinessAreaReview
  {
    ReadinessAreaReview(
      area: ReadinessArea(rawValue: area.area) ?? .quality,
      status: ReadinessStatus(rawValue: area.status) ?? .notAvailable,
      title: area.title,
      summary: area.summary,
      sourceRefs: area.sourceRefs.map(mapReadinessSourceRef)
    )
  }

  private static func mapReadinessFinding(_ finding: ReadinessFindingResponse)
    -> ReadinessFinding
  {
    ReadinessFinding(
      id: finding.id,
      area: ReadinessArea(rawValue: finding.area) ?? .quality,
      severity: ReadinessSeverity(rawValue: finding.severity) ?? .info,
      title: finding.title,
      detail: finding.detail,
      sourceRefs: finding.sourceRefs.map(mapReadinessSourceRef)
    )
  }

  private static func mapReadinessSourceRef(_ ref: ReadinessSourceRefResponse)
    -> ReadinessSourceRef
  {
    ReadinessSourceRef(
      kind: ReadinessSourceKind(rawValue: ref.kind) ?? .evidence,
      label: ref.label,
      anchor: ref.id,
      href: ref.href.flatMap(URL.init(string:))
    )
  }

  private static func mapReadinessApproval(_ approval: ReadinessApprovalResponse?)
    -> ReadinessApproval?
  {
    guard let approval else { return nil }
    return ReadinessApproval(
      approvedAt: parseDate(approval.approvedAt),
      approvedBy: approval.approvedBy,
      statusAtApproval: ReadinessStatus(rawValue: approval.statusAtApproval) ?? .notAvailable,
      scope: ReadinessScope(rawValue: approval.scope) ?? .pod,
      seriesId: approval.seriesId,
      reason: approval.reason
    )
  }

  // MARK: - Batch mapping

  public static func map(_ responses: [SessionResponse], baseURL: URL? = nil) -> [Pod] {
    responses.map { map($0, baseURL: baseURL) }
  }

  public static func map(_ responses: [CompactPodResponse], baseURL: URL? = nil) -> [Pod] {
    responses.map { map($0, baseURL: baseURL) }
  }

  // MARK: - Helpers

  /// Maps a status string to a tri-state Bool: pass → true, fail → false, skip/uncertain/nil → nil.
  static func mapTriState(_ status: String?) -> Bool? {
    switch status {
    case "pass": true
    case "fail": false
    default: nil
    }
  }
}
