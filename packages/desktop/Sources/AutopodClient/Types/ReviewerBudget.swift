import Foundation

/// Operator inspection of the per-pod reviewer allowance, not the whole-task budget.
public struct ReviewerBudgetSnapshot: Decodable, Sendable {
  public let podId: String
  public let generation: Int
  public let frozenLimit: Int?
  public let effectiveLimit: Int?
  public let recordedTokens: Int
  public let pendingRunCount: Int
  public let unknownUsageRunCount: Int
  public let operatorReportedUsageRunCount: Int
  public let evidenceHash: String
  public let revision: ReviewerBudgetReceipt?

  public var usageIsComplete: Bool { pendingRunCount == 0 && unknownUsageRunCount == 0 }
  public var canIncrease: Bool {
    frozenLimit != nil && effectiveLimit != nil && usageIsComplete && operatorReportedUsageRunCount == 0
  }
}

public struct ReviewerBudgetIncrease: Encodable, Sendable, Equatable {
  public let requestId: String
  public let expectedGeneration: Int
  public let expectedLimit: Int
  public let expectedEvidenceHash: String
  public let limit: Int
  public let reason: String
  public let acknowledgement = "increase-only-usage-retained"

  /// Bind a decision to the inspected snapshot, not to the latest background refresh.
  public init?(
    snapshot: ReviewerBudgetSnapshot, limit: Int, reason: String, retainsUsage: Bool,
    requestId: String = UUID().uuidString
  ) {
    let reason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let previousLimit = snapshot.effectiveLimit, snapshot.canIncrease, retainsUsage,
          limit > max(previousLimit, snapshot.recordedTokens), limit <= 9_007_199_254_740_991,
          (10...2000).contains(reason.utf16.count) else { return nil }
    self.requestId = requestId
    self.expectedGeneration = snapshot.generation
    self.expectedLimit = previousLimit
    self.expectedEvidenceHash = snapshot.evidenceHash
    self.limit = limit
    self.reason = reason
  }
}

public struct ReviewerBudgetReceipt: Decodable, Sendable {
  public let podId: String
  public let requestId: String
  public let generation: Int
  public let previousLimit: Int
  public let limit: Int
  public let evidenceHash: String

  public func matches(podId: String, decision: ReviewerBudgetIncrease) -> Bool {
    self.podId == podId && requestId == decision.requestId
      && generation == decision.expectedGeneration && previousLimit == decision.expectedLimit
      && limit == decision.limit && evidenceHash == decision.expectedEvidenceHash
  }
}
