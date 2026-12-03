import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

private func inventoryFixture(_ name: String) throws -> Data {
    let root = (0..<5).reduce(URL(fileURLWithPath: #filePath)) { url, _ in
        url.deletingLastPathComponent()
    }
    return try Data(contentsOf: root.appendingPathComponent("docs/fixtures/runtime-inventory/\(name).synthetic.json"))
}

private func decodeInventory(_ fixture: String, edit: ((inout [String: Any]) throws -> Void)? = nil) throws
    -> RuntimeInventoryReport {
    var data = try inventoryFixture(fixture)
    if let edit {
        var object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        try edit(&object)
        data = try JSONSerialization.data(withJSONObject: object)
    }
    return try JSONDecoder().decode(RuntimeInventoryReport.self, from: data)
}

private func fresh(_ report: RuntimeInventoryReport) throws -> Date {
    try #require(report.expiration).addingTimeInterval(-5)
}

@Test func incidentInventoryPreservesExactEvidenceAndPrioritizesUnmatchedActivity() throws {
    let report = try decodeInventory("azure-incident")
    let now = try fresh(report)
    let all = RuntimeInventoryPresentation(report: report, filter: .all, query: "", now: now, current: true)
    #expect(all.isIncomplete)
    #expect(all.rows.count == 4)
    let first = try #require(all.rows.first)
    #expect(first.resource.state == "running")
    #expect(first.resource.podClaims.isEmpty)
    #expect(first.needsAttention)
    #expect(!all.showsNoRunningResources)

    let stopped = RuntimeInventoryPresentation(report: report, filter: .azure, query: "FIXTURE-CURRENT",
                                               now: now, current: true)
    #expect(!stopped.isIncomplete)
    #expect(!stopped.showsNoRunningResources)
    #expect(stopped.rows.count == 1)
    let omitted = try #require(stopped.rows.first)
    #expect(omitted.resource.discovery == nil)
    #expect(omitted.resource.exact?.state == "stopped")
    #expect(omitted.resource.state == "stopped")
    #expect(omitted.historyPodIDs(known: ["fixture-current"]) == ["fixture-current"])
    #expect(omitted.historyPodIDs(known: ["other-pod"]).isEmpty)

    let archived = RuntimeInventoryPresentation(report: report, filter: .azure, query: "000000000003",
                                                now: now, current: true)
    let gone = try #require(archived.rows.first)
    #expect(archived.rows.count == 1)
    #expect(gone.resource.state == "gone")
    #expect(gone.resource.exact?.state == "gone")
    #expect(gone.historyPodIDs(known: ["fixture-archived"]) == ["fixture-archived"])
    #expect(report.restart.status == "blocked")
}

@Test func unsupportedInventoryDecodesAbsentDockerFieldsWithoutClaimingZero() throws {
    let report = try decodeInventory("no-observer")
    #expect(report.docker.status == "unsupported")
    #expect(report.docker.observedAt == nil)
    #expect(report.docker.reasons == ["observer-not-wired"])
    #expect(report.docker.scopeId == nil)
    #expect(report.docker.sources == nil)
    #expect(report.docker.resources == nil)

    let presentation = RuntimeInventoryPresentation(report: report, filter: .all, query: "",
                                                     now: try fresh(report), current: true)
    #expect(presentation.rows.isEmpty)
    #expect(presentation.isIncomplete)
    #expect(!presentation.showsNoRunningResources)
}

@Test func additiveDockerUsesSharedRowsAndKeepsUnknownReasons() throws {
    let report = try decodeInventory("azure-incident") { json in
        let azure = try #require(json["azure"] as? [String: Any])
        let resources = try #require(azure["resources"] as? [[String: Any]])
        json["docker"] = [
            "status": "complete", "observedAt": "2026-01-01T00:00:00.000Z",
            "reasons": ["future-diagnostic"], "scopeId": "opaque vm scope",
            "sources": try #require(azure["sources"]), "resources": [try #require(resources.first)]
        ]
    }
    let now = try fresh(report)
    #expect(report.docker.scopeId == "opaque vm scope")
    #expect(report.docker.sources?.exact.status == "complete")
    #expect(report.docker.reasons == ["future-diagnostic"])
    let docker = RuntimeInventoryPresentation(report: report, filter: .docker, query: "fixture-current",
                                              now: now, current: true)
    let row = try #require(docker.rows.first)
    #expect(row.id.scope == "opaque vm scope")
    #expect(row.resource.state == "stopped")
    #expect(!docker.isIncomplete)
    let all = RuntimeInventoryPresentation(report: report, filter: .all, query: "fixture-current",
                                           now: now, current: true)
    #expect(Set(all.rows.map(\.id)).count == 2)

    let unscoped = try decodeInventory("no-observer") { json in
        var docker = try #require(json["docker"] as? [String: Any])
        docker["scopeId"] = NSNull()
        json["docker"] = docker
    }
    #expect(unscoped.docker.scopeId == nil)
}

@Test func completeEmptyRequiresFreshCoverageOfTheSelectedScope() throws {
    let report = try decodeInventory("azure-incident") { json in
        var azure = try #require(json["azure"] as? [String: Any])
        azure["resources"] = []
        json["azure"] = azure
    }
    let now = try fresh(report)
    let expiry = try #require(report.expiration)
    for (filter, time, current, expected) in [
        (RuntimeInventoryFilter.azure, now, true, true),
        (.all, now, true, false),
        (.azure, expiry, true, false),
        (.azure, now, false, false),
    ] {
        let view = RuntimeInventoryPresentation(report: report, filter: filter, query: "", now: time, current: current)
        #expect(view.showsNoRunningResources == expected)
        #expect(view.isIncomplete != expected)
        #expect(view.isStale == (time == expiry))
    }
    let missing = RuntimeInventoryPresentation(report: nil, filter: .azure, query: "", now: now, current: false)
    #expect(missing.isIncomplete)
    #expect(!missing.showsNoRunningResources)
}

@Test func expiredAndDisconnectedSnapshotsRetainRows() throws {
    let report = try decodeInventory("azure-incident")
    let expiry = try #require(report.expiration)
    let presentation = RuntimeInventoryPresentation(report: report, filter: .azure, query: "",
                                                     now: expiry, current: false)
    #expect(presentation.isStale)
    #expect(presentation.isIncomplete)
    #expect(!presentation.showsNoRunningResources)
    #expect(presentation.rows.count == 4)
}

@Test func obsoleteRefreshCannotReplaceCurrentConnectionEvidence() throws {
    let previous = NSObject()
    let current = NSObject()
    let oldID = ObjectIdentifier(previous)
    let newID = ObjectIdentifier(current)
    let oldReport = try decodeInventory("azure-incident")
    let newReport = try decodeInventory("no-observer")
    var refresh = RuntimeInventoryRefresh()
    let oldRequest = refresh.begin(connection: oldID, connected: true)
    let old = try #require(oldRequest)
    refresh.finish(old, report: oldReport)
    let obsoleteRequest = refresh.begin(connection: oldID, connected: true)
    let obsolete = try #require(obsoleteRequest)
    #expect(refresh.report(for: newID) == nil)
    let activeRequest = refresh.begin(connection: newID, connected: true)
    let active = try #require(activeRequest)
    refresh.finish(obsolete, report: oldReport)
    #expect(refresh.report == nil)
    #expect(refresh.loading)
    refresh.finish(active, report: newReport)
    let pendingRequest = refresh.begin(connection: newID, connected: true)
    let pending = try #require(pendingRequest)
    let disconnectedRequest = refresh.begin(connection: nil, connected: false)
    #expect(disconnectedRequest == nil)
    refresh.finish(pending, report: oldReport)
    #expect(refresh.report(for: nil)?.restart.status == "unsupported")
    #expect(!refresh.loading)
}
