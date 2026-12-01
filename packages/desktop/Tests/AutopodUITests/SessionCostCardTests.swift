import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

@MainActor
@Test func sessionCostCardExplainsOnlyPhaseCostConflicts() throws {
    let cases: [(code: String?, showsExplanation: Bool)] = [
        ("PHASE_COST_CONFLICT", true),
        ("PHASE_ATTRIBUTION_UNAVAILABLE", false),
        (nil, false),
    ]

    for (code, showsExplanation) in cases {
        let evidence = code.map { code in
            """
            ,"costEvidence":{"basis":"stored_subtotal","billingVerified":false,
            "knownEstimatedCostUsd":0,"unavailablePhaseCount":0,
            "conflictingPodCount":\(showsExplanation ? 1 : 0),"omittedDiagnosticCount":0,
            "diagnostics":[{"podId":"test","code":"\(code)","message":"Cost evidence"}]}
            """
        } ?? ""
        let json = """
        {"podId":"test","totalCostUsd":2,"inputTokens":10,"outputTokens":2,"segments":[
        {"bucket":"unattributed","label":"Unattributed","costUsd":2,"inputTokens":0,
        "outputTokens":0,"sourcePhases":["agent_legacy"],"attribution":"unattributed"}]\(evidence)}
        """
        let breakdown = try JSONDecoder().decode(PodCostBreakdownResponse.self, from: Data(json.utf8))
        #expect(SessionCostCard(breakdown: breakdown).hasPhaseCostConflict == showsExplanation)
    }
}
