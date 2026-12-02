import Foundation
import Testing
@testable import AutopodClient
@testable import AutopodUI

private func operation(_ fields: String, version: Int = 1) throws -> ValidationOperationDiagnosticResponse {
  try JSONDecoder().decode(ValidationOperationDiagnosticResponse.self, from: Data("""
  {"version":\(version),"podId":"worker","generation":2,\(fields)}
  """.utf8))
}

@Test func validationBudgetRefusalIsScopedToOneReservationWithoutAFinding() throws {
  let receipt = try operation("""
  "operation":"reviewer_budget","scope":"task","limit":120000,"recordedTokens":120045,
  "reservation":{"requestId":"request-a","ordinal":2}
  """)
  let checks = ValidationChecks(smoke: true, build: true, tests: true,
                                reviewIssues: ["Earlier finding"], operationDiagnostic: receipt)
  let review = reviewPhasePresentation(progress: nil, checks: checks, council: nil)
  #expect(review.status == .skipped)
  #expect(review.failureLabel.contains("reservation not started"))
  #expect(review.failureLabel.contains("ordinal 2"))
  #expect(!review.failureLabel.contains("flagged issues"))
  #expect(checks.reviewIssues == ["Earlier finding"])
  #expect(receipt.reviewerRunId == nil)
}

@Test func validationProbeAndReviewerReceiptsKeepDifferentFirstFailures() throws {
  let reviewer = try operation("""
  "operation":"reviewer_allocate","reviewerRunId":"review-a","modelDispatch":"not_attempted_proven",
  "cause":{"statusCode":403}
  """)
  let source = try operation("""
  "operation":"workspace_source_probe","stage":"after_preparation","gitOperation":"status",
  "refusal":"exec_failed","probeDispatch":"unknown"
  """)
  let old = try #require(validationOperationPresentation(reviewer))
  let current = try #require(validationOperationPresentation(source))
  #expect(old.title == "Reviewer allocation failed (HTTP 403)")
  #expect(old.detail.contains("review-a"))
  #expect(current.title == "Workspace source not verified")
  #expect(current.detail.contains("Checks not started"))
  #expect(!current.detail.contains("review-a"))
  #expect(validationCheckUnavailable(.build, checks: ValidationChecks(smoke: false, operationDiagnostic: source)))
}

@Test func thrownValidationLeavesUnobservedChecksUnavailableButKeepsEarlierResults() throws {
  let receipt = try operation("""
  "operation":"validation_engine","phase":"test","commandDispatch":"unknown","dispatchId":"dispatch-a"
  """)
  let checks = ValidationChecks(smoke: false, build: true, operationDiagnostic: receipt)
  let display = try #require(validationOperationPresentation(receipt))
  #expect(display.detail.contains("Command exit unverified"))
  #expect(validationCheckUnavailable(.test, checks: checks))
  #expect(!validationCheckUnavailable(.build, checks: checks))
  #expect(!validationCheckUnavailable(.build, checks: ValidationChecks(smoke: false, build: false)))
  let synthetic = ValidationInfrastructureFailureResponse(phase: "build", code: "VALIDATION_ENGINE_TERMINATION_UNVERIFIED",
                                                          statusCode: nil, message: "old result", retryable: false)
  #expect(validationCheckUnavailable(.build, checks: ValidationChecks(smoke: false, build: false, infrastructureFailure: synthetic)))
  #expect(validationOperationPresentation(try operation("\"operation\":\"unknown\"", version: 2)) == nil)
}
