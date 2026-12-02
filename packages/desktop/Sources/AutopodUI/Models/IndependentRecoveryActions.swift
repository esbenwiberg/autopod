import AutopodClient
import Foundation

public struct IndependentRecoveryActions: Sendable {
  let journalScope: String
  let journalDirectory: URL
  let review: @MainActor @Sendable (String, IndependentRecoveryReviewRequest) async throws -> IndependentRecoveryReview
  let confirm: @MainActor @Sendable (String, IndependentRecoveryDecision) async throws -> IndependentRecoveryLaunchReceipt
  let observe: @MainActor @Sendable (String, IndependentRecoveryDecision) async throws -> IndependentRecoveryLaunchReceipt

  public init(journalScope: String, journalDirectory: URL? = nil,
    review: @escaping @MainActor @Sendable (String, IndependentRecoveryReviewRequest) async throws -> IndependentRecoveryReview,
    confirm: @escaping @MainActor @Sendable (String, IndependentRecoveryDecision) async throws -> IndependentRecoveryLaunchReceipt,
    observe: @escaping @MainActor @Sendable (String, IndependentRecoveryDecision) async throws -> IndependentRecoveryLaunchReceipt) {
    self.journalScope = journalScope
    self.journalDirectory = journalDirectory ?? FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".autopod/independent-recovery-v1", isDirectory: true)
    self.review = review
    self.confirm = confirm
    self.observe = observe
  }

  func journal(for id: String) -> RepairContinuationJournal<IndependentRecoveryDecision> {
    .init(scope: journalScope, podId: id, directory: journalDirectory, label: "independent new task")
  }
}
