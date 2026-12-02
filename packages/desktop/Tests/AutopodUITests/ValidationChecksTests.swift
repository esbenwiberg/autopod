import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

@Test func dependencyAuditUsesShortCardTitleWithoutRenamingThePhase() {
  #expect(ValidationPhase.dependencyAudit.shortDisplayName == "SCA")
  #expect(ValidationPhase.dependencyAudit.displayName == "Dependency Audit")
  #expect(ValidationPhase.sast.shortDisplayName == ValidationPhase.sast.displayName)
}

@Test func absentAuditResultDoesNotInheritCurrentSettingsInHistory() {
  let archived = DependencyAuditAvailability(enabled: true, isHistorical: true,
    hasValidationResult: true, isRunning: true)
  #expect(archived.label == "Not recorded")
  #expect(!archived.countsAsCheck)
  let running = DependencyAuditAvailability(enabled: nil, isHistorical: false,
    hasValidationResult: false, isRunning: true)
  #expect(running.label == "Running")
  #expect(running.countsAsCheck)
}

@Test func dependencyAuditLabelsAndGateStatus() throws {
  for (status, blocked, label, warning) in [
    ("clean", false, "Clean", false),
    ("findings", false, "Findings", true),
    ("incomplete", false, "Incomplete", true),
    ("findings", true, "Threshold reached", false),
  ] {
    let data = Data("""
      {"status":"\(status)","failOn":"high","thresholdFailed":\(blocked),
       "totalFindings":1,"findings":[{"package":"@example/lib","severity":"high",
       "advisories":["npm:123"],"fix":"none_reported"}]}
      """.utf8)
    let audit = try JSONDecoder().decode(DependencyAuditResponse.self, from: data)
    let presentation = DependencyAuditPresentation(result: audit)
    #expect(presentation.label == label)
    #expect(presentation.warning == warning)
    #expect(presentation.status == (blocked ? .failed : .passed))
    #expect(ValidationChecks(smoke: true, dependencyAudit: audit).allPassed == !blocked)
    #expect(ValidationChecks(smoke: true, sast: false, dependencyAudit: audit).allPassed == false)
    #expect(audit.findings.first?.package == "@example/lib")
    #expect(audit.findings.first?.severity == "high")
    #expect(DependencyAuditPresentation.fixLabel(audit.findings[0].fix) == "No fix reported")
    let unverified = DependencyAuditPresentation(result: audit, executionFailed: true)
    #expect(unverified.status == .failed)
    #expect(!unverified.warning)
  }
  #expect(DependencyAuditPresentation.fixLabel("available") == "Fix available")
  #expect(DependencyAuditPresentation.fixLabel("unknown") == "Fix status unknown")
}

@Test func reviewInfrastructureFailuresFailValidationChecks() {
  let failed = ValidationChecks(
    smoke: true,
    review: nil,
    reviewSkipKind: "review-failed"
  )
  let timedOut = ValidationChecks(
    smoke: true,
    review: nil,
    reviewSkipKind: "review-timeout"
  )

  #expect(failed.review == false)
  #expect(failed.allPassed == false)
  #expect(timedOut.review == false)
  #expect(timedOut.allPassed == false)
}

@Test func validationInfrastructureFailureBlocksPassWithoutClaimingTestsFailed() {
  let checks = ValidationChecks(
    smoke: true,
    tests: nil,
    infrastructureFailure: ValidationInfrastructureFailureResponse(
      phase: "test",
      code: "AZURE_SANDBOX_HTTP_ERROR",
      statusCode: 403,
      message: "Azure Sandboxes returned an empty 403",
      retryable: true
    )
  )

  #expect(checks.tests == nil)
  #expect(checks.infrastructureFailure?.phase == "test")
  #expect(checks.allPassed == false)
}

@Test func infrastructureFailureUsesValidationOnlyResumeAction() {
  let infrastructure = ValidationChecks(
    smoke: true,
    infrastructureFailure: ValidationInfrastructureFailureResponse(
      phase: "lint",
      code: "AZURE_SANDBOX_HTTP_ERROR",
      statusCode: 403,
      message: "Azure Sandboxes returned an empty 403",
      retryable: true
    )
  )
  let failedReview = ValidationChecks(smoke: true, review: false)
  let exhausted = ValidationChecks(smoke: false)

  #expect(reviewRequiredPrimaryAction(for: infrastructure) == .resumeValidation)
  #expect(reviewRequiredPrimaryAction(for: failedReview) == .fixReview)
  #expect(reviewRequiredPrimaryAction(for: exhausted) == .extendAttempts)
}

@Test func intentionalReviewSkipsRemainNeutral() {
  let disabled = ValidationChecks(
    smoke: true,
    review: nil,
    reviewSkipKind: "profile-skip"
  )

  #expect(disabled.review == nil)
  #expect(disabled.allPassed == true)
}

@Test func reviewFailureLabelDistinguishesInfrastructureFromFindings() {
  let failedInfrastructure = reviewPhasePresentation(
    progress: nil,
    checks: ValidationChecks(smoke: true, review: nil, reviewSkipKind: "review-failed"),
    council: nil
  )
  let timedOutInfrastructure = reviewPhasePresentation(
    progress: nil,
    checks: ValidationChecks(smoke: true, review: nil, reviewSkipKind: "review-timeout"),
    council: nil
  )
  let findings = reviewPhasePresentation(
    progress: nil,
    checks: ValidationChecks(smoke: true, review: false, reviewIssues: ["Missing assertion"]),
    council: nil
  )

  #expect(failedInfrastructure.failureLabel == "Review infrastructure failed")
  #expect(timedOutInfrastructure.failureLabel == "Review timed out")
  #expect(findings.failureLabel == "Review flagged issues")

  let timeoutSummary = reviewInfrastructureSummaryCopy(for: "review-timeout")
  #expect(timeoutSummary?.title == "Review infrastructure needs attention")
  #expect(timeoutSummary?.subtitle == "The reviewer timed out before producing a verdict.")
  #expect(reviewInfrastructureSummaryCopy(for: nil) == nil)
}

@Test func reviewerCapRefusalIsNotAReviewFinding() {
  let reason = "Review failed: Reviewer token limit 80000 exhausted (87472 recorded tokens). Reviewer not started; revise the budget."
  let checks = ValidationChecks(
    smoke: true, reviewSkipReason: reason, reviewSkipKind: "review-failed",
    infrastructureFailure: ValidationInfrastructureFailureResponse(
      phase: "review", code: "REVIEW_UNAVAILABLE", statusCode: nil, message: reason, retryable: false))
  let saved = reviewPhasePresentation(progress: nil, checks: checks, council: nil)
  #expect(saved.status == .failed)
  #expect(saved.failureLabel.hasPrefix("Reviewer didn’t start: token limit reached"))
  #expect(saved.failureLabel.contains(reason))
  #expect(reviewerCapFailureReason(progress: nil, checks: checks) == reason)

  // The streamed result can fail before the persisted report arrives; no old reason or findings leak in.
  var live = ValidationProgress.initial(attempt: 2)
  live.review = ValidationPhaseState(status: .failed)
  let unfinished = reviewPhasePresentation(progress: live, checks: checks, council: nil)
  #expect(unfinished.failureLabel == "Review failed")
  #expect(reviewerCapFailureReason(progress: live, checks: checks) == nil)

  let taskCap = ValidationChecks(
    smoke: true,
    reviewSkipReason: "Task token limit 80000 exhausted (87472 recorded tokens). Reviewer not started.",
    reviewSkipKind: "review-failed")
  #expect(reviewerCapFailureReason(progress: nil, checks: taskCap) == nil)
}

@Test func reviewFailureRetainsActionableReasonAlongsideFindings() {
  let reason = "Foundry tool review unavailable on the selected provider binding; reconcile it before retry."
  let checks = ValidationChecks(
    smoke: true,
    review: false,
    reviewIssues: ["Retained finding from the completed review"],
    reviewReasoning: reason,
    reviewSkipReason: reason,
    reviewSkipKind: "review-failed"
  )
  let presentation = reviewPhasePresentation(progress: nil, checks: checks, council: nil)
  #expect(presentation.status == .failed)
  #expect(presentation.failureLabel.contains(reason))
  #expect(checks.reviewIssues == ["Retained finding from the completed review"])
}

@Test func unknownExecutionCopyPreservesRecoveryFencesWithoutClaimingExhaustedAttempts() {
  for code in ["EXEC_EXIT_UNVERIFIED", "CONTINUATION_OUTCOME_UNVERIFIED",
               "AZURE_SANDBOX_EXEC_INVALID_RESPONSE", "VALIDATION_ENGINE_TERMINATION_UNVERIFIED"] {
    let checks = ValidationChecks(smoke: false,
      infrastructureFailure: ValidationInfrastructureFailureResponse(
        phase: "setup", code: code, statusCode: 409,
        message: "Execution result not observed", retryable: false
      )
    )
    let description = reviewRequiredExplanation(for: checks, attempts: AttemptInfo(current: 3, max: 3))
    #expect(description.contains("outcome is unknown"))
    #expect(description.contains("inspect recovery evidence"))
    #expect(!description.contains("exhausted"))
  }
}

@Test func reviewRequiredCopyUsesRecordedFailureAndActualAttemptLimit() {
  let failure = ValidationChecks(smoke: false)
  #expect(!reviewRequiredExplanation(for: failure, attempts: AttemptInfo(current: 1, max: 3))
    .contains("exhausted"))
  #expect(reviewRequiredExplanation(for: failure, attempts: AttemptInfo(current: 3, max: 3))
    .contains("exhausted"))
  #expect(!reviewRequiredExplanation(for: nil, attempts: nil).contains("exhausted"))
  #expect(reviewRequiredExplanation(for: ValidationChecks(smoke: true, review: false), attempts: nil)
    .contains("Review findings"))
  #expect(reviewRequiredExplanation(
    for: ValidationChecks(smoke: true, reviewSkipKind: "review-timeout"),
    attempts: AttemptInfo(current: 3, max: 3)
  ).contains("Review infrastructure"))
}
