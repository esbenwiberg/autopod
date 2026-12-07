import Foundation
import Testing
@testable import AutopodClient
@testable import AutopodDesktop
import AutopodUI

@Suite(.serialized)
struct PodStoreFleetTests {
@MainActor @Test func compactDiscoveryKeepsBudgetApprovalVisibleAndClearsItOnManualPause() async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/held" {
      let detail = fullPod(id: "held").replacingOccurrences(
        of: "\"status\":\"complete\"", with: "\"status\":\"paused\",\"pauseReason\":\"budget\"")
      return SelfResponse.json(detail, for: request)
    }
    let newer = await mode.isNewer
    let page = compactPage(id: "held", hasNext: false, status: "paused",
      updatedAt: newer ? "2026-07-01T00:20:00Z" : "2026-07-01T00:00:00Z")
      .replacingOccurrences(of: "\"status\":", with: "\"pauseContext\":{\"reason\":\"\(newer ? "manual" : "budget")\"},\"status\":")
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  #expect(store.pods.first?.pauseReason == "budget")
  #expect(store.pods.first?.needsAttention == true)
  await store.hydrateSessionIfNeeded("held")
  #expect(store.pods.first?.pauseReason == "budget")
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.pauseReason == "manual")
  #expect(store.pods.first?.needsAttention == false)
}

@MainActor @Test func legacyCompactRefreshRetainsKnownBudgetPauseUntilContextIsExplicit() async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/held" {
      let detail = fullPod(id: "held").replacingOccurrences(
        of: "\"status\":\"complete\"", with: "\"status\":\"paused\",\"pauseReason\":\"budget\"")
      return SelfResponse.json(detail, for: request)
    }
    var page = compactPage(id: "held", hasNext: false,
      status: "paused", updatedAt: "2026-07-01T00:20:00Z")
    if await mode.isNewer {
      page = page.replacingOccurrences(of: "\"status\":", with: "\"pauseContext\":{\"reason\":null},\"status\":")
    }
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.refreshSession("held")
  #expect(store.pods.first?.needsAttention == true)
  await store.loadSessions()
  #expect(store.pods.first?.pauseReason == "budget")
  #expect(store.pods.first?.needsAttention == true)
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.pauseReason == nil)
  #expect(store.pods.first?.needsAttention == false)
}

@MainActor @Test func compactDiscoveryBuildsDependencyDAGWithoutDetailRequests() async throws {
  let recorder = FleetRequestRecorder()
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    await recorder.record(request.url!)
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    let newer = await mode.isNewer
    let parents: [(String, [String])] = [("root", []), ("chain", ["root"]), ("merge", ["root", "chain"])]
    let records = try parents.map { id, dependencies -> [String: Any] in
      let page = compactPage(id: id, hasNext: false,
        updatedAt: newer ? "2026-07-01T00:20:00Z" : "2026-07-01T00:00:00Z")
      let body = try #require(JSONSerialization.jsonObject(with: Data(page.utf8)) as? [String: Any])
      var pod = try #require((body["pods"] as? [[String: Any]])?.first)
      pod["dependsOnPodIds"] = dependencies
      pod["seriesId"] = "dependency-series"
      return pod
    }
    let data = try JSONSerialization.data(withJSONObject: ["pods": records, "nextCursor": NSNull()])
    return SelfResponse.json(String(decoding: data, as: UTF8.self), for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  for refresh in 0..<2 {
    if refresh == 1 { await mode.advance() }
    await store.loadSessions()
    let layout = PipelineDAGLayout.layout(store.pods.map { .init(id: $0.id, parentIds: $0.dependsOnPodIds) })
    #expect(Set(layout.edges.map { "\($0.from)->\($0.to)" }) == ["root->chain", "root->merge", "chain->merge"])
    #expect(layout.nodes.first(where: { $0.id == "root" })?.rank == 0)
    #expect(layout.nodes.first(where: { $0.id == "merge" })?.rank == 2)
    #expect(store.selectedSessionId == nil)
  }
  #expect(await recorder.detailPaths.isEmpty)
}

@MainActor @Test(arguments: [false, true])
func compactDependenciesRespectAbsenceEmptyAndFreshness(hydrate: Bool) async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/child" {
      return SelfResponse.json(fullPod(id: "child").replacingOccurrences(of: "\"task\":", with: "\"dependsOnPodIds\":[\"parent\"],\"task\":"), for: request)
    }
    let newer = await mode.isNewer
    // The first response is from an older daemon. The upgraded response explicitly clears parents.
    var page = compactPage(id: "child", hasNext: false,
      updatedAt: newer ? "2026-07-01T00:30:00Z" : "2026-07-01T00:20:00Z")
    if newer { page = page.replacingOccurrences(of: "\"title\":", with: "\"dependsOnPodIds\":[],\"title\":") }
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions() // Old payload decodes with absent dependency metadata.
  #expect(store.pods.first?.dependsOnPodIds == [])
  if hydrate {
    await store.hydrateSessionIfNeeded("child")
  } else {
    var child = try #require(store.pods.first)
    child.dependsOnPodIds = ["parent"]
    store.upsertSession(child)
  }
  #expect(store.pods.first?.dependsOnPodIds == ["parent"])
  await store.loadSessions() // A newer/equal old-daemon compact response must preserve known parents.
  #expect(store.pods.first?.dependsOnPodIds == ["parent"])
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.dependsOnPodIds == [])
}

@MainActor @Test(arguments: [false, true])
func dependencyMetadataEnrichesEqualVersionsButCannotRegressNewerRecords(hydrate: Bool) async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/child" { return SelfResponse.json(fullPod(id: "child"), for: request) }
    let upgraded = await mode.isNewer
    let page = compactPage(id: "child", hasNext: false,
      updatedAt: upgraded ? "2026-07-01T00:10:00Z" : "2026-07-01T00:00:00Z")
      .replacingOccurrences(of: "\"title\":", with: "\"dependsOnPodIds\":[\"parent\"],\"title\":")
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  if hydrate {
    await store.hydrateSessionIfNeeded("child")
  } else {
    var child = try #require(store.pods.first)
    child.updatedAt = PodMapper.parseDate("2026-07-01T00:10:00Z")
    child.dependsOnPodIds = []
    store.upsertSession(child)
  }
  #expect(store.pods.first?.dependsOnPodIds == [])
  await store.loadSessions() // Older compact metadata must not overwrite a newer record.
  #expect(store.pods.first?.dependsOnPodIds == [])
  await mode.advance()
  await store.loadSessions() // Equal timestamp can acquire newly available dependency metadata.
  #expect(store.pods.first?.dependsOnPodIds == ["parent"])
}

@MainActor
@Test func closedFailureRefreshesHydratedFleetWithoutChangingOutcome() async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    let closed = await mode.isNewer
    let stamp = closed ? "2026-07-01T00:20:00Z" : "2026-07-01T00:10:00Z"
    if request.url?.path == "/pods/failed-pod" {
      var body = try #require(JSONSerialization.jsonObject(with: Data(fullPod(id: "failed-pod").utf8)) as? [String: Any])
      body["status"] = "failed"
      body["updatedAt"] = stamp
      body["failureReason"] = "Build failed"
      if closed { body["failureClosedAt"] = stamp }
      return SelfResponse.json(String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self), for: request)
    }
    var page = compactPage(id: "failed-pod", hasNext: false, status: "failed", updatedAt: stamp)
    if closed {
      page = page.replacingOccurrences(of: "\"title\":", with: "\"failureClosedAt\":\"\(stamp)\",\"title\":")
    }
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  store.selectedSessionId = "failed-pod"
  await store.hydrateSessionIfNeeded("failed-pod")
  #expect(store.attentionSessions.count == 1)
  await mode.advance()
  await store.loadSessions()
  #expect(store.attentionSessions.isEmpty)
  #expect(store.pods.first?.status == .failed)
  #expect(store.pods.first?.isClosedFailure == true)
  #expect(store.pods.first?.failureRevision == "2026-07-01T00:20:00Z")
  #expect(store.pods.first?.errorSummary == "Build failed")
}

@MainActor
@Test func findingsReceiptSurvivesEqualCompactRefreshAndRehydratesAfterAcceptanceEvent() async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  let evidenceHash = String(repeating: "a", count: 64)
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    let accepted = await mode.isNewer
    let stamp = accepted ? "2026-07-01T00:20:00Z" : "2026-07-01T00:10:00Z"
    let status = accepted ? "complete" : "research_ready"
    if request.url?.path == "/pods/findings-pod" {
      var body = try #require(JSONSerialization.jsonObject(with: Data(fullPod(id: "findings-pod").utf8)) as? [String: Any])
      body["status"] = status
      body["updatedAt"] = stamp
      body["completionPolicy"] = "accept-findings"
      body["options"] = ["agentMode": "auto", "output": "none", "validate": false]
      body["researchFindings"] = [
        "generation": 2, "cycle": 3, "configDigest": String(repeating: "b", count: 64),
        "evidenceHash": evidenceHash, "readyAt": "2026-07-01T00:10:00Z",
        "summary": ["actualSummary": "Diagnostic failed; still unresolved", "deviations": []],
        "acceptance": accepted ? ["actor": ["type": "human", "userId": "reviewer"], "acceptedAt": stamp] : NSNull()
      ] as [String: Any]
      return SelfResponse.json(String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self), for: request)
    }
    let page = compactPage(id: "findings-pod", hasNext: false, status: status, updatedAt: stamp)
      .replacingOccurrences(of: "\"profileName\":", with: "\"completionPolicy\":\"accept-findings\",\"profileName\":")
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  store.selectedSessionId = "findings-pod"
  await store.hydrateSessionIfNeeded("findings-pod")
  #expect(store.attentionSessions.count == 1)
  let ready = try #require(store.pods.first?.researchFindings)
  #expect(ready.evidenceHash == evidenceHash)
  #expect(ready.summary.actualSummary.contains("unresolved"))
  #expect(ready.acceptance == nil)
  await store.loadSessions() // equal compact timestamp must keep hydrated receipt
  #expect(store.pods.first?.researchFindings?.evidenceHash == evidenceHash)
  await mode.advance()
  store.updateStatus("findings-pod", to: .complete)
  await store.loadSessions() // newer compact discovery forces selected detail hydration
  let accepted = try #require(store.pods.first?.researchFindings)
  #expect(accepted.evidenceHash == ready.evidenceHash)
  #expect(accepted.generation == ready.generation && accepted.cycle == ready.cycle)
  #expect(accepted.acceptance?.acceptedAt == "2026-07-01T00:20:00Z")
  #expect(store.attentionSessions.isEmpty)
  #expect(store.pods.first?.completionPolicy == "accept-findings")
}

@MainActor
@Test func podStoreLoadsEveryCompactPageAndRemovesPodsMissingFromTheFleet() async throws {
  let recorder = FleetRequestRecorder()
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    await recorder.record(request.url!)
    if request.url?.path == "/pods/scores" {
      return SelfResponse.json("[]", for: request)
    }
    let hasCursor = request.url?.query?.contains("cursor=") == true
    let isNewer = await mode.isNewer
    return SelfResponse.json(
      compactPage(
        id: hasCursor ? "older-pod" : "newer-pod",
        hasNext: !hasCursor,
        updatedAt: isNewer ? "2026-07-01T00:20:00Z" : "2026-07-01T00:00:00Z"
      ),
      for: request
    )
  }
  defer { FleetURLProtocol.handler = nil }

  let api = DaemonAPI(
    baseURL: URL(string: "https://daemon.example.com")!,
    token: "token",
    session: URLSession(configuration: configuration)
  )
  let store = PodStore()
  store.configure(api: api)
  store.upsertSession(
    Pod(
      id: "websocket-pod",
      status: .running,
      branch: "autopod/websocket-pod",
      profileName: "test",
      model: "sonnet",
      startedAt: Date(),
      updatedAt: Date()
    )
  )
  await store.loadSessions()

  #expect(store.pods.map(\.id) == ["newer-pod", "older-pod"])
  let compactPod = store.pods.first(where: { $0.id == "newer-pod" })
  #expect(compactPod?.inputTokens == 1_200)
  #expect(compactPod?.outputTokens == 34)
  #expect(compactPod?.costUsd == 1.25)
  #expect(compactPod?.tokenTelemetryAccuracy == .complete)
  #expect(compactPod?.diffStats?.files == 4)
  #expect(compactPod?.diffStats?.added == 50)
  #expect(compactPod?.diffStats?.removed == 7)
  #expect(await recorder.podPaths == ["/pods", "/pods"])

  store.updateStatus("newer-pod", to: .running)
  await mode.advance()
  await store.loadSessions()
  // A later REST traversal is authoritative; the local event marker only protects
  // against responses that were already in flight when the event arrived.
  #expect(store.pods.first(where: { $0.id == "newer-pod" })?.status == .complete)
}

@MainActor
@Test func podStoreKeepsPodInsertedWhileCompactRefreshIsInFlight() async throws {
  let gate = FleetResponseGate()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" {
      return SelfResponse.json("[]", for: request)
    }
    await gate.holdResponse()
    return SelfResponse.json(compactPage(id: "server-pod", hasNext: false), for: request)
  }
  defer { FleetURLProtocol.handler = nil }

  let api = DaemonAPI(
    baseURL: URL(string: "https://daemon.example.com")!,
    token: "token",
    session: URLSession(configuration: configuration)
  )
  let store = PodStore()
  store.configure(api: api)

  let loading = Task { @MainActor in
    await store.loadSessions()
  }
  await gate.waitUntilStarted()
  store.upsertSession(
    Pod(
      id: "websocket-pod",
      status: .running,
      branch: "autopod/websocket-pod",
      profileName: "test",
      model: "sonnet",
      startedAt: Date(),
      updatedAt: Date()
    )
  )
  await gate.release()
  await loading.value

  #expect(store.pods.map(\.id) == ["websocket-pod", "server-pod"])

  await store.loadSessions()
  #expect(store.pods.map(\.id) == ["server-pod"])
}

@MainActor
@Test func podStoreKeepsVisibleFleetWhenCompactRefreshFails() async throws {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" {
      return SelfResponse.json("[]", for: request)
    }
    return SelfResponse.json(compactPage(id: "visible-pod", hasNext: false), for: request)
  }
  defer { FleetURLProtocol.handler = nil }

  let api = DaemonAPI(
    baseURL: URL(string: "https://daemon.example.com")!,
    token: "token",
    session: URLSession(configuration: configuration)
  )
  let store = PodStore()
  store.configure(api: api)
  await store.loadSessions()
  FleetURLProtocol.handler = { _ in throw URLError(.cannotConnectToHost) }
  await store.loadSessions()

  #expect(store.pods.map(\.id) == ["visible-pod"])
}

@MainActor
@Test func podStoreHydratesSelectedSummaryOnlyOnce() async throws {
  let recorder = FleetRequestRecorder()
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    await recorder.record(request.url!)
    switch request.url?.path {
    case "/pods/scores":
      return SelfResponse.json("[]", for: request)
    case "/pods/selected-pod":
      return SelfResponse.json(fullPod(id: "selected-pod"), for: request)
    default:
      let newer = await mode.isNewer
      return SelfResponse.json(
        compactPage(
          id: "selected-pod",
          hasNext: false,
          status: newer ? "failed" : "complete",
          updatedAt: newer ? "2026-07-01T00:20:00Z" : "2026-07-01T00:00:00Z"
        ),
        for: request
      )
    }
  }
  defer { FleetURLProtocol.handler = nil }

  let api = DaemonAPI(
    baseURL: URL(string: "https://daemon.example.com")!,
    token: "token",
    session: URLSession(configuration: configuration)
  )
  let store = PodStore()
  store.configure(api: api)
  await store.loadSessions()
  await store.hydrateSessionIfNeeded("selected-pod")
  await store.hydrateSessionIfNeeded("selected-pod")
  store.selectedSessionId = "selected-pod"
  await mode.advance()
  await store.loadSessions()

  #expect(store.pods.first?.task == "Full detail task")
  #expect(store.pods.first?.status == .failed)
  #expect(await recorder.detailPaths == ["/pods/selected-pod", "/pods/selected-pod"])
}
@MainActor @Test(arguments: [false, true])
func profileNamesAndAvailabilityRefreshWithoutChangingIdentityOrExecutionTimestamp(hydrate: Bool) async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/profile-pod" { return SelfResponse.json(fullPod(id: "profile-pod"), for: request) }
    let state = await mode.isNewer ? "archived" : "active"
    let profile = #""profileDisplay":{"id":"test","name":"Works Claude","state":"\#(state)"},"title":"#
    let page = compactPage(id: "profile-pod", hasNext: false)
      .replacingOccurrences(of: "\"title\":", with: profile)
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  #expect(store.pods.first?.profileLabel == "Works Claude")
  if hydrate { await store.hydrateSessionIfNeeded("profile-pod") }
  #expect(store.pods.first?.profileLabel == "Works Claude", "Older detail responses must not erase discovery labels")
  let timestamp = store.pods.first?.updatedAt
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.profileLabel == "Works Claude (archived)")
  #expect(store.pods.first?.profileName == "test")
  #expect(store.pods.first?.updatedAt == timestamp)
}

@MainActor @Test func fleetDisplayArrivesBeforeSelectionAndSurvivesHydrationAndRefresh() async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/captured-pod" {
      return SelfResponse.json(fullPod(id: "captured-pod").replacingOccurrences(of: "\"progress\":null", with: #""progress":{"phase":"Work","description":"Reported","currentPhase":3,"totalPhases":9}"#), for: request)
    }
    let newer = await mode.isNewer
    let progress = newer ? "null" : #"{"phase":"Work","description":"Reported","currentPhase":3,"totalPhases":9}"#
    let display = #"{"repository":{"kind":"repository","remote":"https://github.com/acme/captured.git"},"progress":\#(progress)}"#
    return SelfResponse.json(compactPage(id: "captured-pod", hasNext: false,
      updatedAt: newer ? "2026-07-01T00:20:00Z" : "2026-07-01T00:00:00Z", display: display), for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  #expect(store.selectedSessionId == nil)
  #expect(store.pods.first?.phase?.current == 3)
  #expect(store.pods.first?.phase?.total == 9)
  #expect(store.pods.first?.fleetDisplay?.repository.remote == "https://github.com/acme/captured.git")
  await store.hydrateSessionIfNeeded("captured-pod")
  #expect(store.pods.first?.fleetDisplay?.repository.remote == "https://github.com/acme/captured.git")
  #expect(store.pods.first?.phase?.current == 3)
  // A later display envelope with null progress clears a stale hydrated milestone.
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.phase == nil)
  #expect(store.pods.first?.fleetDisplay?.repository.kind == "repository")
}

@MainActor @Test(arguments: [false, true])
func fleetDisplayEnrichesEqualVersionRecordsAfterDaemonUpgrade(hydrate: Bool) async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/upgraded-pod" { return SelfResponse.json(fullPod(id: "upgraded-pod"), for: request) }
    let display: String? = await mode.isNewer
      ? #"{"repository":{"kind":"repository","remote":"https://github.com/acme/captured.git"},"progress":{"phase":"Work","description":"Reported","currentPhase":3,"totalPhases":9}}"# : nil
    return SelfResponse.json(compactPage(id: "upgraded-pod", hasNext: false,
      updatedAt: "2026-07-01T00:10:00Z", display: display), for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  if hydrate { await store.hydrateSessionIfNeeded("upgraded-pod") }
  #expect(store.pods.first?.fleetDisplay == nil)
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.fleetDisplay?.repository.remote == "https://github.com/acme/captured.git")
  #expect(store.pods.first?.phase?.current == 3)
}

@MainActor @Test(arguments: [false, true]) func fleetArchiveRefreshesWithoutAnExecutionTimestampChange(hydrate: Bool) async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    if request.url?.path == "/pods/retained" { return SelfResponse.json(fullPod(id: "retained"), for: request) }
    let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems
    #expect(query?.contains(URLQueryItem(name: "archive", value: "include")) == true)
    let archive = await mode.isNewer ? #""2026-11-01T12:00:00Z""# : "null"
    let page = compactPage(id: "retained", hasNext: false, updatedAt: "2026-07-01T00:10:00Z")
      .replacingOccurrences(of: "\"title\":", with: "\"fleetArchivedAt\":\(archive),\"title\":")
    return SelfResponse.json(page, for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test", session: URLSession(configuration: configuration)))
  await store.loadSessions()
  if hydrate { await store.hydrateSessionIfNeeded("retained") }
  let task = store.pods.first?.task
  let timestamp = store.pods.first?.updatedAt
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.fleetArchivedAt == "2026-11-01T12:00:00Z")
  #expect(store.pods.first?.updatedAt == timestamp)
  #expect(store.pods.first?.task == task)
}

@MainActor @Test(arguments: [false, true])
func observedRetainedCustodySurvivesStaleOrMissingFleetHints(omitHint: Bool) async throws {
  let mode = FleetMode()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [FleetURLProtocol.self]
  FleetURLProtocol.handler = { request in
    if request.url?.path == "/pods/scores" { return SelfResponse.json("[]", for: request) }
    let hint = await mode.isNewer ? (omitHint ? "" : "\"retainedDockerCustody\":false,")
      : "\"retainedDockerCustody\":true,"
    let isDetail = request.url?.path == "/pods/retained"
    let body = isDetail ? fullPod(id: "retained")
      : compactPage(id: "retained", hasNext: false, updatedAt: "2026-07-01T00:10:00Z")
    return SelfResponse.json(body.replacingOccurrences(of: "\"id\":", with: hint + "\"id\":"), for: request)
  }
  defer { FleetURLProtocol.handler = nil }
  let store = PodStore()
  store.configure(api: DaemonAPI(baseURL: URL(string: "https://daemon.example.com")!, token: "test",
    session: URLSession(configuration: configuration)))
  await store.loadSessions()
  await store.hydrateSessionIfNeeded("retained")
  #expect(store.pods.first?.retainedDockerCustody == true)
  await mode.advance()
  await store.loadSessions()
  #expect(store.pods.first?.usesRetainedDockerControls == true)
  await store.refreshSession("retained")
  #expect(store.pods.first?.usesRetainedDockerControls == true)
}

}

private func compactPage(
  id: String,
  hasNext: Bool,
  status: String = "complete",
  updatedAt: String = "2026-07-01T00:00:00Z",
  display: String? = nil
) -> String {
  let nextCursor = hasNext ? #""next-page""# : "null"
  return """
  {"pods":[{
    \(display.map { "\"display\": \($0)," } ?? "")
    "id":"\(id)","title":"\(id) title","taskExcerpt":"Searchable second line","taskSummary":null,"profileName":"test",
    "status":"\(status)","model":"sonnet","runtime":"claude","executionTarget":"local",
    "branch":"autopod/\(id)","baseBranch":"main","seriesId":null,"seriesName":null,
    "options":{"agentMode":"auto","output":"pr","validationSuite":"full"},
    "hasWebUi":false,"previewUrl":null,"containerId":null,"worktreePath":null,
    "createdAt":"2026-07-01T00:00:00Z","startedAt":null,"runningAt":null,
    "updatedAt":"\(updatedAt)","completedAt":null,"lastHeartbeatAt":null,
    "failureReason":null,"mergeBlockReason":null,"lastCorrectionMessage":null,
    "pendingEscalationSummary":null,"progressSummary":null,
    "inputTokens":1200,"outputTokens":34,"costUsd":1.25,
    "tokenTelemetryAccuracy":"complete","filesChanged":4,"linesAdded":50,"linesRemoved":7
  }],"nextCursor":\(nextCursor)}
  """
}

private func fullPod(id: String) -> String {
  """
  {
    "id":"\(id)","profileName":"test","task":"Full detail task","status":"complete",
    "model":"sonnet","runtime":"claude","executionTarget":"local","branch":"autopod/\(id)",
    "containerId":null,"worktreePath":null,"validationAttempts":1,"maxValidationAttempts":3,
    "lastValidationResult":null,"pendingEscalation":null,"escalationCount":0,"skipValidation":false,
    "createdAt":"2026-07-01T00:00:00Z","startedAt":"2026-07-01T00:00:01Z",
    "completedAt":"2026-07-01T00:10:00Z","updatedAt":"2026-07-01T00:10:00Z","userId":"user",
    "filesChanged":1,"linesAdded":2,"linesRemoved":0,"previewUrl":null,"prUrl":null,
    "plan":null,"progress":null,"claudeSessionId":null,"outputMode":"pr",
    "options":{"agentMode":"auto","output":"pr","validate":true,"promotable":false},
    "inputTokens":0,"outputTokens":0,"costUsd":0,"tokenTelemetryAccuracy":"complete","commitCount":1
  }
  """
}

private enum SelfResponse {
  static func json(_ body: String, for request: URLRequest) -> (HTTPURLResponse, Data) {
    let response = HTTPURLResponse(
      url: request.url!,
      statusCode: 200,
      httpVersion: nil,
      headerFields: ["Content-Type": "application/json"]
    )!
    return (response, Data(body.utf8))
  }
}

private actor FleetRequestRecorder {
  private(set) var podPaths: [String] = []
  private(set) var detailPaths: [String] = []

  func record(_ url: URL) {
    if url.path == "/pods" { podPaths.append(url.path) }
    if url.path.hasPrefix("/pods/"), url.path != "/pods/scores" {
      detailPaths.append(url.path)
    }
  }
}

private actor FleetMode {
  private(set) var isNewer = false
  func advance() { isNewer = true }
}

private actor FleetResponseGate {
  private var started = false
  private var released = false

  func holdResponse() async {
    started = true
    while !released { await Task.yield() }
  }

  func waitUntilStarted() async {
    while !started { await Task.yield() }
  }

  func release() {
    released = true
  }
}

private final class FleetURLProtocol: URLProtocol, @unchecked Sendable {
  typealias Handler = @Sendable (URLRequest) async throws -> (HTTPURLResponse, Data)
  nonisolated(unsafe) static var handler: Handler?

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    guard let handler = Self.handler else {
      client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
      return
    }
    let request = self.request
    Task { @Sendable [self, request, handler] in
      do {
        let (response, data) = try await handler(request)
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
      } catch {
        client?.urlProtocol(self, didFailWithError: error)
      }
    }
  }

  override func stopLoading() {}
}
