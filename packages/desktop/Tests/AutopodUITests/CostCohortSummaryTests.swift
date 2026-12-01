import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

@MainActor
@Test func costCohortSummaryDistinguishesMissingEvidenceFromSmallEstimates() throws {
    let legacy = CostCohortSummaryView(total: 10, compute: nil)
    #expect(legacy.computeAmount == "Unavailable")
    #expect(legacy.coverage == "Coverage unavailable")

    let unavailable = try makeCostCohortSummary(estimate: "null", usable: 0)
    #expect(unavailable.computeAmount == "Unavailable")
    #expect(unavailable.coverage == "0 of 2 sandbox pods with usable estimates")

    let partial = try makeCostCohortSummary(estimate: "0.00000015", usable: 1)
    #expect(partial.computeAmount == "<$0.000001")
    #expect(partial.coverage == "1 of 2 sandbox pods with usable estimates")
}

@MainActor
private func makeCostCohortSummary(estimate: String, usable: Int) throws -> CostCohortSummaryView {
    let json = """
    {"estimateUsd":\(estimate),"eligiblePodCount":2,"usablePodCount":\(usable),
    "partialPodCount":\(usable),"unavailablePodCount":\(2 - usable),"observationCutoff":null}
    """
    let compute = try JSONDecoder().decode(SandboxComputeAnalytics.self, from: Data(json.utf8))
    return CostCohortSummaryView(total: 10, compute: compute)
}
