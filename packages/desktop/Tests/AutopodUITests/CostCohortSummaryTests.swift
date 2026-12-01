import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

@Suite @MainActor
struct CostCohortSummaryTests {
    @Test func missingEvidenceIsNotZeroSpend() throws {
        let legacy = CostCohortSummaryView(total: 0, compute: nil)
        #expect(legacy.computeAmount == "Unavailable")
        #expect(legacy.coverage == "Unavailable")
        #expect(legacy.modelAmount == "Unavailable")
        #expect(CostCohortSummaryView(total: 0, compute: nil, completeness: "recorded").modelAmount == 0.formatted(.currency(code: "USD")))
        #expect(CostCohortSummaryView(total: 0, compute: nil, completeness: "partial").modelAmount == "Unavailable")
    }

    @Test func separateComputeEstimateAndPodCoverage() throws {
        let unavailable = try summary(estimate: "null", usable: 0)
        #expect(unavailable.computeAmount == "Unavailable")
        #expect(unavailable.coverage == "0 of 2")
        let partial = try summary(estimate: "0.00000015", usable: 1)
        #expect(partial.computeAmount == "<$0.000001")
        #expect(partial.coverage == "1 of 2")
        let known = try summary(estimate: "3.25", usable: 2)
        #expect(known.coverage == "2 of 2")
        #expect(known.modelAmount == 10.formatted(.currency(code: "USD")))
        #expect(known.computeAmount == 3.25.formatted(.currency(code: "USD")))
    }

    @Test func longWarningListRetainsEveryAffectedPodOncePerReason() throws {
        let diagnostics = (1...120).map { ["podId": "pod-\($0)", "message": "Review cost unavailable", "code": "unknown"] }
        let json: [String: Any] = ["basis": "stored", "billingVerified": false, "knownEstimatedCostUsd": 2.4,
            "unavailablePhaseCount": 120, "conflictingPodCount": 0, "omittedDiagnosticCount": 3,
            "diagnostics": diagnostics + [diagnostics[0]]]
        let evidence = try JSONDecoder().decode(CostEvidence.self, from: JSONSerialization.data(withJSONObject: json))
        let telemetry = try JSONDecoder().decode(CostTelemetry.self, from: Data(#"{"completeness":"partial","infrastructureCost":"unavailable","diagnostics":[{"podId":"archived","code":"unavailable","field":"phaseCost"}]}"#.utf8))
        let groups = CostWarningGroup.grouped(evidence, telemetry)
        #expect(groups.map(\.reason) == ["Review cost unavailable", "phaseCost: unavailable"])
        #expect(groups[0].pods == diagnostics.compactMap { $0["podId"] }.sorted())
        #expect(groups[1].pods == ["archived"])
        #expect(CostWarningGroup.grouped(nil, nil).isEmpty)
    }

    private func summary(estimate: String, usable: Int) throws -> CostCohortSummaryView {
        let json = """
        {"estimateUsd":\(estimate),"eligiblePodCount":2,"usablePodCount":\(usable),
        "partialPodCount":\(usable == 1 ? 1 : 0),"unavailablePodCount":\(2 - usable),"observationCutoff":null}
        """
        let compute = try JSONDecoder().decode(SandboxComputeAnalytics.self, from: Data(json.utf8))
        return CostCohortSummaryView(total: 10, compute: compute)
    }
}
