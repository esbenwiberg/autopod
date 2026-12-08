import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

@MainActor
@Test func sessionProcessHealthMapsUnavailableReasonsToNeutralText() {
    #expect(SessionQualityCard.unavailableReasonDescription("no_activity") == "No quality-relevant activity was retained for this session.")
    #expect(SessionQualityCard.unavailableReasonDescription("ambiguous_inspection") == "An inspection command could not be verified safely.")
    #expect(SessionQualityCard.unavailableReasonDescription("unresolved_write") == "The recorded activity doesn’t show the order or number of edits.")
    #expect(SessionQualityCard.unavailableReasonDescription("mixed_pi_runtime") == "Mixed Pi and non-Pi runtime evidence is unavailable.")
    #expect(SessionQualityCard.unavailableReasonDescription("historical_pi") == "Historical Pi activity does not retain compatible evidence.")
}

@MainActor
@Test func sessionProcessHealthShowsOnlyVerifiedLowerBoundsWhileCoverageIsIncomplete() throws {
    let partial = try signals(evidence: """
        {"coverage":"partial","verifiedReads":2,"verifiedEdits":1}
        """)
    #expect(partial.operationEvidenceStatus == "Partial")
    #expect(partial.verifiedOperationCounts == "At least 2 verified reads · At least 1 verified edit")
    #expect(partial.readEditTile.value == "—")
    #expect(partial.blindEditsTile.value == "—")
    #expect(partial.churnTile.value == "—")

    let pending = try signals(evidence: """
        {"coverage":"pending","verifiedReads":1,"verifiedEdits":null}
        """)
    #expect(pending.operationEvidenceStatus == "Pending")
    #expect(pending.verifiedOperationCounts == "At least 1 verified read")
    let pendingWithoutProof = try signals(evidence: """
        {"coverage":"pending","verifiedReads":null,"verifiedEdits":null}
        """)
    #expect(pendingWithoutProof.operationEvidenceStatus == "Pending")
    #expect(pendingWithoutProof.verifiedOperationCounts == nil)
    let legacy = try signals()
    #expect(legacy.operationEvidenceStatus == nil)
    #expect(legacy.verifiedOperationCounts == nil)
    #expect(legacy.readEditTile.value == "—")
}

private func signals(evidence: String? = nil) throws -> PodQualitySignals {
    let extra = evidence.map { ",\"operationEvidence\":\($0)" } ?? ""
    let json = """
        {"podId":"fixture","inspectionAvailability":"unavailable",
        "inspectionUnavailableReason":"unresolved_write","editCount":0,
        "userInterrupts":0,"editChurnCount":0,"tellsCount":0,"prFixAttempts":0,
        "tokens":{"input":0,"output":0,"costUsd":0},"grade":"green"\(extra)}
        """
    return try JSONDecoder().decode(PodQualitySignals.self, from: Data(json.utf8))
}
