import AutopodClient
import AutopodUI
import SwiftUI

/// Explicit fixture mode for native visual review; never wires a daemon or provider.
public struct DesktopDesignPreview: View {
  @State private var knowledge = DesktopKnowledgeFixtures()
  @State private var scheduleFixtures = DesktopScheduleFixtures()
  @State private var usePerformanceFleet = false
  @State private var performanceSelectedID: String? = "perf-0000"
  @State private var denseTimeline = ProcessInfo.processInfo.arguments.contains("--dense-timeline")
  @State private var simulateAnalyticsFailure = false
  @State private var scanFixtures = DesktopScanFixtures()
  @State private var fixtureReplyText = ""
  @State private var fixtureReplyID = UUID()
  @State private var recoveryFixtures = DesktopRecoveryFixtures()
  @State private var namedRunnerFixtures = NamedRunnerFixtures.sample()
  @State private var selectedID: String? = {
    let arguments = ProcessInfo.processInfo.arguments
    if arguments.contains("--run-details-preview") { return "run-details-demo" }
    if arguments.contains("--recovery-preview") { return "cleanup-demo" }
    if arguments.contains("--runbook-preview") { return "docs-demo" }
    return "retry-demo"
  }()
  @State private var showRunbook = false
  @State private var showSettings = false
  @State private var configurationDocuments = DesktopConfigurationFixtures.documents
  @State private var simulateConfigurationConflict = false
  @State private var connectionManager = ConnectionManager(restoreConnection: false, allowLiveConnections: false)
  private let onConnect: () -> Void
  private let staging: NamedRunnerStagingStore?
  public init(onConnect: @escaping () -> Void = {}, staging: NamedRunnerStagingStore? = nil) {
    self.onConnect = onConnect
    self.staging = staging
  }
  public var body: some View {
    Group {
      if usePerformanceFleet {
        DesktopPerformanceFixtures.mainView(selection: $performanceSelectedID)
      } else {
    MainView(pods: visiblePods, managedPods: DesktopKnowledgeFixtures.managedPods, managedPodAPI: knowledge.api, selectedManagedPodId: $knowledge.selectedManagedID, scheduledJobs: scheduleFixtures.jobs, scheduledJobTemplates: scheduleFixtures.templates, selectedSessionId: $selectedID,
      isConnected: true, connectionLabel: "Design fixtures", connectionState: staging?.isReal == true ? "Private local VM" : staging == nil ? "Sample data" : "Private staging",
      actions: previewActions,
      profileNames: MockProfiles.all.map(\.name), profileDetails: MockProfiles.all,
      configurationActions: configurationActions,
      selectedSessionEvents: previewEvents(selectedID),
      eventsForPod: { previewEvents($0) },
      sessionDiffs: ["retry-demo": Self.fixtureDiff],
      onShowSettings: { showSettings = true },
      settingsWorkspace: { route in
        AnyView(
          SettingsView(
            connectionManager: connectionManager, profiles: MockProfiles.all,
            configurationActions: configurationActions, isPresented: $showSettings,
            embedded: true, initialRoute: route))
      },
      loadFiles: { id in id == "docs-demo" ? Self.runbookFiles : Self.fixtureFiles }, loadArtifacts: { id in
        if id == "docs-demo" { return Self.runbookFiles }
        if id == "research-demo" {
          return Self.decodeFixture([SessionFileEntry].self, "[{\"path\":\"findings.md\",\"size\":66,\"modified\":\(Date().timeIntervalSince1970 * 1000)}]")
        }
        return Self.fixtureFiles
      },
      loadContent: { id, path in
        if id == "docs-demo" {
          return SessionFileContent(path: path, content: Self.runbookSource, size: Self.runbookSource.utf8.count)
        }
        return SessionFileContent(path: path, content: "# Recovery review\n\nSaved checkpoint restored before reconnecting.\n\n- No repeated side effects\n- Regression checks recorded", size: 130) },
      loadQuality: { id in Self.fixtureQuality(id) },
      loadCost: { id in PodCostBreakdownResponse(podId: id, model: "Codex", totalCostUsd: 1.84, inputTokens: 12000, outputTokens: 3400, segments: [PodCostSegment(bucket: "work", label: "Implementation", costUsd: 1.52, inputTokens: 10000, outputTokens: 2800, sourcePhases: ["worker"]), PodCostSegment(bucket: "validation", label: "Validation", costUsd: 0.32, inputTokens: 2000, outputTokens: 600, sourcePhases: ["review"])]) },
      loadValidationHistory: { _ in Self.validationHistory },
      loadCostAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.cost(days) },
      loadReliabilityAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.reliability(days) },
      loadQualityAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.quality(days) },
      loadSafetyAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.safety(days) },
      loadThroughputAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.throughput(days) },
      loadEscalationsAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.escalations(days) },
      loadModelsAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.models(days) },
      loadMemoryAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.memory(days) },
      loadScheduleAnalytics: { days in if simulateAnalyticsFailure { throw DaemonError.badRequest("Fictional analytics load failure") }; return try DesktopAnalyticsFixtures.schedules(days) },
      verifyAuditChain: { try DesktopAnalyticsFixtures.verify() },
      scheduledWorkspaceActions: scheduleFixtures.actions,
      scanWorkspace: { job, presented in
        AnyView(ScanInboxView(job: job, api: scanFixtures, embedded: true, onClose: { presented.wrappedValue = false }))
      },
      memoryEntries: knowledge.entries, activeMemories: knowledge.entries.filter(\.approved),
      pendingMemoryCandidates: knowledge.candidates, memoryExtractionAttempts: DesktopKnowledgeFixtures.attempts,
      selectedMemoryUsage: knowledge.selectedMemoryID.map { DesktopKnowledgeFixtures.usage($0) } ?? [],
      selectedMemorySourceEvidence: DesktopKnowledgeFixtures.evidence,
      selectedMemoryStaleEvidence: knowledge.selectedMemoryID == "setup-note" ? DesktopKnowledgeFixtures.usage("setup-note").filter { $0.outcome == .harmfulStale } : [],
      selectedMemoryDetailId: knowledge.selectedMemoryID, selectedMemoryCandidateDetailId: knowledge.selectedCandidateID,
      pendingMemoryCount: knowledge.candidates.count + knowledge.entries.filter { !$0.approved }.count,
      onApproveMemory: { knowledge.approve($0) }, onRejectMemory: { id in knowledge.entries.removeAll { $0.id == id } },
      onDeleteMemory: { id in knowledge.entries.removeAll { $0.id == id } },
      onApproveMemoryCandidate: { knowledge.approveCandidate($0) }, onRejectMemoryCandidate: { id in knowledge.candidates.removeAll { $0.id == id } },
      onSelectMemory: { knowledge.selectedMemoryID = $0; knowledge.selectedCandidateID = nil },
      onSelectMemoryCandidate: { knowledge.selectedCandidateID = $0; knowledge.selectedMemoryID = nil },
      memoryWorkspaceActions: knowledge.actions)
      }
    }
      .onChange(of: recoveryFixtures.openedExample) { _, id in
        guard let id else { return }; selectedID = id; recoveryFixtures.openedExample = nil
      }
      .toolbar {
        ToolbarItem(placement: .principal) {
        HStack {
          Text(staging?.isReal == true ? "This MacBook · Real Linux VM" :
            staging == nil ? "Design fixtures · sample data" : "Design fixtures · private staging").font(.caption)
          if staging?.isReal != true { Menu("Fixture options") {
            Button("Run details · Mixed content") {
              usePerformanceFleet = false
              selectedID = "run-details-demo"
            }
            Button("Full pod example · Recovery runbook") {
              usePerformanceFleet = false
              selectedID = "docs-demo"
            }
            Menu("Recovery scenario") {
              ForEach(DesktopRecoveryFixtures.Scenario.allCases) { scenario in
                Button(scenario.rawValue) {
                  recoveryFixtures.scenario = scenario
                  usePerformanceFleet = false
                  selectedID = recoveryFixtures.podId
                }
              }
            }
            Divider()
            Toggle("Busy activity timeline (retry demo)", isOn: $denseTimeline)
            Toggle("Use 1,000 pod performance fixture", isOn: $usePerformanceFleet)
              .onChange(of: usePerformanceFleet) { _, _ in performanceSelectedID = "perf-0000" }
            Toggle("Simulate configuration save conflict", isOn: $simulateConfigurationConflict)
            Toggle("Simulate schedule save failure", isOn: $scheduleFixtures.failWrites)
            Toggle("Simulate memory save failure", isOn: $knowledge.failWrites)
            Toggle("Simulate analytics load failure", isOn: $simulateAnalyticsFailure)
          }.menuStyle(.borderlessButton).fixedSize() }
        }.foregroundStyle(.secondary)
      }
      ToolbarItem(placement: .primaryAction) {
        Button("Connect to a daemon…", action: onConnect).font(.caption)
          .disabled(!connectionManager.allowsLiveConnections)
          .help(connectionManager.allowsLiveConnections ? "Leave sample data and configure a connection" : "This fixture build has live connections and sign-in disabled")
        }
      }
      .sheet(isPresented: $showRunbook) {
        VStack(alignment: .leading, spacing: 16) {
          HStack {
            Label("Document preview · RECOVERY.md", systemImage: "doc.text").foregroundStyle(.secondary)
            Spacer()
            Button("Done") { showRunbook = false }.keyboardShortcut(.cancelAction)
          }
          Divider()
          Text("Hosted daemon recovery").font(.title.bold())
          ForEach(Self.runbookSections, id: \.0) { section in
            VStack(alignment: .leading, spacing: 5) {
              Text(section.0).font(.headline)
              Text(section.1).textSelection(.enabled)
            }
          }
        }.padding(24).frame(width: 520).presentationBackground(DesktopTheme.surface)
      }
      .sheet(isPresented: $showSettings) {
        SettingsView(connectionManager: connectionManager, profiles: MockProfiles.all,
          configurationActions: configurationActions, isPresented: $showSettings)
      }
      .environment(\.controlActiveState, .key)
      .modifier(DesktopAppearanceModifier())
      .task {
        guard let staging else { return }
        var openedOnRelaunch = false
        while !Task.isCancelled {
          await staging.refresh()
          if !openedOnRelaunch {
            if let latest = staging.attempts.last { selectedID = latest.id }
            openedOnRelaunch = staging.errorMessage == nil
          }
          try? await Task.sleep(for: .seconds(1))
        }
      }
  }

  private var visiblePods: [Pod] {
    if staging?.isReal == true { return stagingPods }
    return Self.pods + (recoveryFixtures.continuationPod.map { [$0] } ?? []) + stagingPods
  }

  private var stagingPods: [Pod] {
    if let staging {
      return staging.attempts.map { attempt in
        // This row is a projection for navigation. The detail renders controller evidence.
        let status: PodStatus = switch staging.details[attempt.id]?.status.status {
        case .some(.queued): .queued
        case .some(.running): .running
        case .some(.finished): .complete
        case nil: .awaitingInput
        }
        let created = Date(timeIntervalSince1970: attempt.createdAt / 1000)
        return Pod(id: attempt.id, status: status, branch: "staging/private", profileName: "Private staging",
          task: NamedRunnerStagingAdapter.check, model: "Fixed check", startedAt: created, updatedAt: created)
      }
    }
    return namedRunnerFixtures.attempts.map { attempt in
      let status: PodStatus = switch attempt.state.status {
      case .queued: .queued
      case .running: .running
      case .finished: attempt.state.outcome == .failed ? .failed : .complete
      }
      return Pod(id: attempt.id, status: status, branch: "staging/sample", profileName: "Sample staging",
        task: attempt.preview.check.id, model: "Fixed check", startedAt: attempt.startedAt, updatedAt: attempt.startedAt)
    }
  }

  private var configurationActions: LaunchConfigurationActions {
    let unavailable = DaemonError.badRequest("This fixture has no daemon or provider connection.")
    var actions = LaunchConfigurationActions(
      documents: configurationDocuments, capabilities: DesktopConfigurationFixtures.capabilities,
      reload: {}, resolve: { _ in throw unavailable }, launch: { _ in throw unavailable },
      save: { kind, request in
        let id = request.id ?? UUID().uuidString
        let existing = configurationDocuments.first { $0.id == id }
        if simulateConfigurationConflict, let existing {
          let newer = try DesktopConfigurationFixtures.document(
            kind, id: id, name: existing.name,
            payload: existing.payload, revision: existing.revision + 1)
          configurationDocuments.removeAll { $0.id == id }; configurationDocuments.append(newer)
          throw DaemonError.serverError(
            409, "A newer configuration revision was saved. Your draft has been retained.")
        }
        guard existing?.revision == request.expectedRevision else {
          throw DaemonError.serverError(409, "The saved revision changed.")
        }
        let saved = try DesktopConfigurationFixtures.document(
          kind, id: id, name: request.name,
          payload: request.payload, revision: (existing?.revision ?? 0) + 1)
        configurationDocuments.removeAll { $0.id == id }; configurationDocuments.append(saved)
        return saved
      }, archive: { item in configurationDocuments.removeAll { $0.id == item.id } },
      discoverGitHubRepositories: { [] }, discoverGitHubWorkflows: { _ in [] },
      loadProviderAccounts: { DesktopConfigurationFixtures.accounts },
      discoverPim: { _ in throw unavailable },
      saveFromLaunch: { _ in throw unavailable }, listWatchers: { [] })
    actions.listDeployments = { [] }
    actions.namedRunnerFixtures = staging == nil ? namedRunnerFixtures : nil
    actions.namedRunnerStaging = staging
    return actions
  }

  private static func decodeFixture<T: Decodable>(_ type: T.Type, _ json: String) -> T {
    do { return try JSONDecoder().decode(type, from: Data(json.utf8)) }
    catch { preconditionFailure("Invalid desktop design fixture: \(error)") }
  }

  private var previewActions: PodActions {
    var actions = recoveryFixtures.applying(to: Self.fixtureActions)
    let openPreview = actions.openLiveApp
    actions.openLiveApp = { id in
      if id == "docs-demo" { showRunbook = true } else { await openPreview(id) }
    }
    actions.decisionReply = DecisionReplyActions(contextID: fixtureReplyID,
      pod: { id in Self.pods.first { $0.id == id } },
      snapshot: { id, decision in
        var state = DecisionReplySnapshot()
        guard id == "input-demo", decision == "fixture-db-choice" else { return state }
        state.text = fixtureReplyText; state.recordID = fixtureReplyID
        state.canEdit = true; state.canSubmit = true
        return state
      },
      isCurrent: { id, decision, record in id == "input-demo" && decision == "fixture-db-choice" && record == fixtureReplyID },
      edit: { id, decision, text in if id == "input-demo", decision == "fixture-db-choice" { fixtureReplyText = text } },
      discard: { _, _ in fixtureReplyText = "" },
      submit: { id, decision in
        let admitted = id == "input-demo" && decision == "fixture-db-choice" && !fixtureReplyText.isEmpty
        if admitted { fixtureReplyText = "" }
        return Task { admitted ? .acknowledged : .notAdmitted }
      })
    return actions
  }

  private static var fixtureActions: PodActions {
    var actions = PodActions.preview
    actions.loadFindingsContent = { _, _, path in
      SessionFileContent(path: path, content: "# Recovery findings\n\nRestore the saved checkpoint before reconnecting.", size: 66)
    }
    actions.loadRetryState = { id, stage in decodeFixture(TaskRetryState.self, """
      {"taskId":"\(id)","stage":"\(stage)","admissionCount":0,"executedCount":0,"transientRetryCount":0,"interruptedCount":0,"authorizations":[],"telemetry":"unavailable"}
      """) }
    return actions
  }

  private func previewEvents(_ id: String?) -> [AgentEvent] {
    guard denseTimeline, id == "retry-demo" else { return Self.monitorEvents(id) }
    return Self.busyEvents + Self.events
  }

  private static let busyEvents: [AgentEvent] = {
    let end = events.map(\.timestamp).min() ?? Date()
    let types: [AgentEventType] = [.toolUse, .toolResult, .fileChange, .status, .progress, .error]
    return (0..<240).map { i in
      let cluster = i / 40
      let second = cluster * 120 + (i % 40) * (1 + cluster % 3)
      let type = types[(i % 19 == 0) ? 5 : i % 5]
      return AgentEvent(id: 1000 + i, timestamp: end.addingTimeInterval(Double(second - 720)), type: type, summary: "Sample \(type.label) event")
    }
  }()

  private static func monitorEvents(_ id: String?) -> [AgentEvent] {
    switch id {
    case "retry-demo": events
    case "input-demo": questionEvents
    case "docs-demo": runbookEvents
    default: []
    }
  }

  private static let runbookSections = [
    ("1. Identify the interrupted run", "Match the pod ID and branch to the last saved checkpoint. Record the last confirmed event before reconnecting."),
    ("2. Preserve the checkpoint", "Inspect saved files first. If the checkpoint is missing, keep the workspace and ask the operator before retrying."),
    ("3. Verify before resuming", "Compare the recovered files with the checkpoint and confirm the last completed step. Resume from the first unfinished step.")
  ]
  private static var runbookSource: String {
    (["# Hosted daemon recovery"] + runbookSections.map { "## " + $0.0 + "\n\n" + $0.1 }).joined(separator: "\n\n")
  }
  private static let runbookEnd = Date().addingTimeInterval(-120)
  private static let runbookSteps = ["Trace the recovery path", "Write the operator runbook", "Verify the finished guide"]
  private static let runbookEvents: [AgentEvent] = {
    let rows: [(Double, AgentEventType, String, String?)] = [
      (-1920, .status, "Recovery workspace opened.", nil),
      (-1900, .plan, "Planned a three-step recovery guide.", runbookSteps.joined(separator: "\n")),
      (-1800, .progress, "M1/3 · Trace the recovery path", nil),
      (-1510, .toolUse, "Compared the checkpoint and reconnect flows.", "Read the recovery notes and matched each step to the operator controls."),
      (-1300, .status, "Confirmed the last saved checkpoint.", nil),
      (-1050, .progress, "M2/3 · Write the operator runbook", nil),
      (-930, .fileChange, "Drafted the reconnect sequence.", "RECOVERY.md · Identify the interrupted run"),
      (-670, .fileChange, "Added a missing-checkpoint stop condition.", "RECOVERY.md · Preserve the checkpoint"),
      (-350, .progress, "M3/3 · Verify the finished guide", nil),
      (-280, .status, "Link checker could not reach the external guide.", "Outbound request blocked."),
      (-160, .status, "Verified the guide against a saved copy.", nil),
      (-70, .taskSummary, "Recorded two changes from the plan.", "Added the stop condition and verified with a saved fixture instead of a hosted restart."),
      (0, .complete, "Published the recovery runbook.", "RECOVERY.md · 3 sections")
    ]
    return rows.enumerated().map { index, row in
      AgentEvent(id: index + 1, timestamp: runbookEnd.addingTimeInterval(row.0), type: row.1, summary: row.2, detail: row.3)
    }
  }()

  private static let questionEvents = [
    AgentEvent(id: 1, timestamp: Date().addingTimeInterval(-440), type: .plan, summary: "Planned the integration workspace recovery."),
    AgentEvent(id: 2, timestamp: Date().addingTimeInterval(-180), type: .progress, summary: "Compared the saved snapshot with a fresh database."),
    AgentEvent(id: 3, timestamp: Date().addingTimeInterval(-60), type: .escalation, summary: "Asked which database fixture to use.")
  ]

  private static let events: [AgentEvent] = [
    AgentEvent(id: 1, timestamp: Date().addingTimeInterval(-120), type: .status, summary: "Checkpoint restored after reconnect."),
    AgentEvent(id: 2, timestamp: Date().addingTimeInterval(-100), type: .toolUse, summary: "Read reconnect implementation", detail: "src/pods/reconnect.ts", toolName: "read"),
    AgentEvent(id: 3, timestamp: Date().addingTimeInterval(-80), type: .fileChange, summary: "Updated retry regression coverage."),
    AgentEvent(id: 4, timestamp: Date().addingTimeInterval(-60), type: .progress, summary: "M4/4 · Add regression coverage"),
    AgentEvent(id: 5, timestamp: Date().addingTimeInterval(-30), type: .status, summary: "Validation completed; human review required.")
  ]

  private static let runbookReadiness: ReadinessReview = {
    let source = ReadinessSourceRef(kind: .evidence, label: "Network evidence", anchor: "network")
    let detail = "The link checker could not reach guides.example.test. The guide was checked against a saved copy."
    return ReadinessReview(status: .needsReview, summary: detail, computedAt: runbookEnd,
      areas: [ReadinessAreaReview(area: .network, status: .needsReview, title: "Network", summary: detail, sourceRefs: [source])],
      findings: [ReadinessFinding(id: "network-denied-egress", area: .network, severity: .warning,
        title: "Outbound request blocked", detail: detail, sourceRefs: [source])])
  }()

  private static let fixtureReadiness = ReadinessReview(status: .risky, summary: "Review checkpoint compatibility before approval.", computedAt: Date(), areas: ReadinessArea.allCases.map { area in
    ReadinessAreaReview(area: area, status: area == .validation ? .risky : .ready, title: area.label, summary: area == .validation ? "Confirm compatibility with older saved checkpoints." : "Recorded sources support this area.", sourceRefs: [ReadinessSourceRef(kind: .validation, label: "Validation")])
  }, findings: [ReadinessFinding(id: "checkpoint-compatibility", area: .validation, severity: .warning, title: "Older checkpoint compatibility", detail: "Inspect the fallback path and recorded recovery checks before approving.", sourceRefs: [ReadinessSourceRef(kind: .diff, label: "Changed files")])])

  private static var runbookFiles: [SessionFileEntry] {
    decodeFixture([SessionFileEntry].self, "[{\"path\":\"RECOVERY.md\",\"size\":\(runbookSource.utf8.count),\"modified\":\(runbookEnd.timeIntervalSince1970 * 1000)}]")
  }
  private static var fixtureFiles: [SessionFileEntry] { decodeFixture([SessionFileEntry].self, #"[{"path":"RECOVERY.md","size":130,"modified":\#(Date().timeIntervalSince1970 * 1000)},{"path":"validation-report.txt","size":120,"modified":\#(Date().timeIntervalSince1970 * 1000 - 1000)}]"#) }
  private static var fixtureDiff: DiffApiResponse { decodeFixture(DiffApiResponse.self, #"{"files":[{"path":"src/pods/reconnect.ts","status":"modified","diff":"diff --git a/src/pods/reconnect.ts b/src/pods/reconnect.ts\n--- a/src/pods/reconnect.ts\n+++ b/src/pods/reconnect.ts\n@@ -1,2 +1,3 @@\n function reconnect() {\n+  restoreCheckpoint();\n }"}],"stats":{"added":1,"removed":0,"changed":1},"commits":[]}"#) }
  private static var validationHistory: [StoredValidationResponse] { decodeFixture([StoredValidationResponse].self, #"[{"id":"fixture-run-1","podId":"retry-demo","attempt":1,"sequence":1,"cycle":0,"createdAt":"2026-10-17T10:00:00Z","result":{"podId":"retry-demo","attempt":1,"timestamp":"2026-10-17T10:00:00Z","smoke":{"status":"fail","build":{"status":"fail","output":"Missing checkpoint version","duration":1200},"health":{"status":"skip","url":"http://localhost/health","responseCode":null,"duration":0,"responseBody":null},"pages":[]},"overall":"fail","duration":1200}}]"#) }
  private static func fixtureQuality(_ id: String) -> PodQualitySignals { decodeFixture(PodQualitySignals.self, """
    {"podId":"\(id)","inspectionAvailability":"available","readCount":12,"editCount":3,"modifiedFileCount":3,"readEditRatio":4,"editsWithoutPriorRead":0,"userInterrupts":0,"editChurnCount":0,"tellsCount":0,"prFixAttempts":0,"validationPassed":true,"tokens":{"input":12000,"output":3400,"costUsd":1.84},"grade":"green","score":84,"model":"Codex"}
    """) }

  private static var completedResearch: Pod {
    var pod = Pod(id: "research-demo", status: .complete, branch: "research/recovery", profileName: "research",
        task: "Investigate checkpoint recovery", model: "Codex", startedAt: Date().addingTimeInterval(-3600),
        hasWebUi: true, briefTitle: "Investigate checkpoint recovery")
    pod.completionPolicy = "accept-findings"
    pod.researchFindings = decodeFixture(ResearchFindingsResponse.self,
        #"{"generation":1,"cycle":0,"configDigest":"fixture","evidenceHash":"fixture","readyAt":"2026-10-17T10:00:00Z","summary":{"actualSummary":"Restore the saved checkpoint before reconnecting.","deviations":[]}}"#)
    return pod
  }

  private static var mixedRunDetails: Pod {
    let now = Date()
    var pod = Pod(id: "run-details-demo", status: .failed, branch: "research/native-check", profileName: "backend",
        task: "Qualify PostgreSQL in the native execution environment.", model: "Codex", startedAt: now.addingTimeInterval(-240),
        updatedAt: now, briefTitle: "Qualify the native PostgreSQL run", artifactsPath: "/fixture/daemon/artifacts/native-check")
    pod.completionPolicy = "accept-findings"
    pod.failureClosedAt = "2026-12-03T11:00:00Z"
    pod.failureDetail = .init(podID: pod.id, updatedAt: now, status: .failed, reason: """
        The native check could not find initdb on the worker’s PATH. The attempt stopped before PostgreSQL started and the validation checks did not run.

        The checkout was unchanged. Review the saved output and the execution environment before considering another run.
        """, validationTitle: "Validation stopped before PostgreSQL started")
    pod.taskSummary = TaskSummary(actualSummary: "The native check stopped before startup. The saved report records the tooling and output from the attempted run.", deviations: [])
    pod.readinessReview = .init(status: .notAvailable, summary: "Recovery was not resolved by closeout.", computedAt: now, areas: [],
        findings: [
            .init(id: "recovery-unresolved", area: .validation, severity: .error, title: "Pod recovery unresolved",
                detail: "Execution needs an explicit recovery review.", sourceRefs: []),
            .init(id: "proof-missing", area: .validation, severity: .warning, title: "Current validation proof unavailable",
                detail: "The checks were not run.", sourceRefs: [])
        ])
    return pod
  }

  static let pods: [Pod] = [
    mixedRunDetails,
    completedResearch,
    Pod(id: "retry-demo", status: .validated, branch: "fix/reconnect-retry", profileName: "backend",
        task: "Preserve active work when a daemon connection drops, then resume safely after reconnecting.", model: "Codex", startedAt: Date().addingTimeInterval(-1080),
        diffStats: DiffStats(added: 86, removed: 24, files: 3),
        validationChecks: ValidationChecks(smoke: true, setup: true, build: true, tests: true, lint: true, sast: true, review: true,
            buildOutput: "Workspace packages built successfully.", testOutput: "3 recovery regression checks passed.",
            reviewReasoning: "Checkpoint restore happens before reconnect. Existing checkpoint versions remain supported."), hasWebUi: true,
        phase: PhaseProgress(current: 4, total: 4, description: "Add regression coverage"), costUsd: 1.84, commitCount: 2, taskSummary: TaskSummary(actualSummary: "Restored the saved checkpoint before reconnecting and added regression coverage for repeatable recovery.", deviations: [DeviationItem(step: "Checkpoint format", planned: "Introduce a new handoff schema", actual: "Extend the existing checkpoint contract", reason: "Keep active pods compatible.")]),
        profileSnapshot: MockProfiles.backend, briefTitle: "Fix retry behaviour on reconnect", seriesId: "resilience", seriesName: "Daemon resilience",
        seriesDescription: "Restore saved work, reconnect safely, and verify recovery without repeating completed side effects.",
        seriesDesign: "# Recovery design\n\nRestore the checkpoint before starting the collector. Verify recovery in dependent test pods, then publish the runbook.",
        dependsOnPodIds: ["checkpoint-demo"],
        requireSidecars: ["postgres"], sidecarContainerIds: ["postgres": "fixture-db"], testRunBranches: ["test/reconnect"], readinessReview: Self.fixtureReadiness),
    Pod(id: "mapping-demo", status: .complete, branch: "audit/failure-paths", profileName: "backend", task: "Map interrupted handoff and recovery failure paths.", model: "Codex", startedAt: Date().addingTimeInterval(-3600), costUsd: 0.42, profileSnapshot: MockProfiles.backend, briefTitle: "Map failure paths", seriesId: "resilience", seriesName: "Daemon resilience"),
    Pod(id: "checkpoint-demo", status: .complete, branch: "fix/saved-work", profileName: "backend", task: "Preserve the saved checkpoint across connection loss.", model: "Codex", startedAt: Date().addingTimeInterval(-2400), costUsd: 1.26, profileSnapshot: MockProfiles.backend, briefTitle: "Preserve saved work", seriesId: "resilience", seriesName: "Daemon resilience", dependsOnPodIds: ["mapping-demo"]),
    Pod(id: "recovery-tests-demo", status: .queued, branch: "test/recovery-paths", profileName: "backend", task: "Exercise interrupted recovery paths.", model: "Codex", startedAt: Date().addingTimeInterval(-900), profileSnapshot: MockProfiles.backend, briefTitle: "Exercise recovery paths", seriesId: "resilience", seriesName: "Daemon resilience", dependsOnPodIds: ["retry-demo"]),
    Pod(id: "guide-demo", status: .queued, branch: "docs/recovery-guide", profileName: "webapp", task: "Update the operator recovery guide.", model: "Claude", startedAt: Date().addingTimeInterval(-800), profileSnapshot: MockProfiles.webapp, briefTitle: "Update recovery guide", seriesId: "resilience", seriesName: "Daemon resilience", dependsOnPodIds: ["recovery-tests-demo"]),
    Pod(id: "terminal-demo", status: .running, pod: PodConfig(agentMode: .interactive), branch: "inspect/recovery", profileName: "backend", task: "Inspect recovery in an interactive workspace.", model: "Codex", startedAt: Date().addingTimeInterval(-120), profileSnapshot: MockProfiles.backend, briefTitle: "Interactive recovery workspace"),
    Pod(id: "cleanup-demo", status: .failed, branch: "fix/container-cleanup", profileName: "backend", task: "Preserve active allocations while removing orphaned containers.", model: "Claude", startedAt: Date().addingTimeInterval(-1560),
        validationChecks: ValidationChecks(smoke: false, build: false, buildOutput: "Container validation could not start: Docker socket unavailable."),
        phase: PhaseProgress(current: 3, total: 9, description: "Verify container cleanup"), errorSummary: "The validation container could not start.", costUsd: 2.16,
        profileSnapshot: MockProfiles.backend, briefTitle: "Repair container cleanup"),
    Pod(id: "input-demo", status: .awaitingInput, branch: "fix/integration-fixture", profileName: "backend", task: "Choose a database fixture and verify the integration workspace.", model: "Codex", startedAt: Date().addingTimeInterval(-720),
        escalationId: "fixture-db-choice", escalationQuestion: "Which database fixture should the agent use?",
        escalationOptions: [
          "Restore the last known-good database snapshot so the integration tests can exercise existing migrations and account relationships without writing to the original workspace.",
          "Create a new database with the smallest reproducible dataset. Keep the saved snapshot for comparison, and record which relationships the smaller fixture does not cover."
        ], hasWebUi: true, phase: PhaseProgress(current: 2, total: 3, description: "Choose the database fixture"), costUsd: 0.92,
        profileSnapshot: MockProfiles.backend, briefTitle: "Recover the integration test workspace"),
    Pod(id: "launch-demo", status: .running, branch: "feat/launch-summary", profileName: "my-app", task: "Make repository, model, workflow, and validation choices clear before launch.", model: "Codex", startedAt: Date().addingTimeInterval(-540),
        phase: PhaseProgress(current: 3, total: 4, description: "Build the confirmation view"), costUsd: 0.73,
        profileSnapshot: MockProfiles.myApp, briefTitle: "Polish the profile launch summary"),
    Pod(id: "artifact-demo", status: .running, branch: "fix/artifact-handoff", profileName: "backend", task: "Resume artifact collection after an interrupted connection.", model: "Codex", startedAt: Date().addingTimeInterval(-840),
        plan: SessionPlan(summary: "Recover artifact collection without losing verified outputs.", steps: ["Inspect handoff", "Preserve outputs", "Reconnect collector", "Resume collection", "Handle interrupted downloads", "Check integrity", "Validate sync-back", "Exercise retry paths", "Verify artifacts", "Write summary"]),
        phase: PhaseProgress(current: 3, total: 10, description: "Reconnect the collector"), costUsd: 1.02,
        profileSnapshot: MockProfiles.backend, briefTitle: "Harden artifact collection", artifactsPath: "/fixture/daemon/artifacts/collector"),
    Pod(id: "docs-demo", status: .complete, pod: PodConfig(output: .artifact, validate: false), branch: "docs/recovery", profileName: "webapp", task: "Document hosted recovery and verify the runbook links.", model: "Claude", startedAt: runbookEnd.addingTimeInterval(-1920), updatedAt: runbookEnd,
        hasWebUi: true, plan: SessionPlan(summary: "Publish a verified recovery runbook.", steps: runbookSteps),
        phase: PhaseProgress(current: 3, total: 3, description: runbookSteps[2]), costUsd: 0.46,
        taskSummary: TaskSummary(actualSummary: "Published a three-step recovery guide with an explicit stop condition for missing checkpoints.", deviations: [
          DeviationItem(step: runbookSteps[1], planned: "Document the normal reconnect sequence.", actual: "Added a stop condition for a missing checkpoint.", reason: "Retrying without saved files could repeat completed work."),
          DeviationItem(step: runbookSteps[2], planned: "Verify by restarting the hosted daemon.", actual: "Walked the guide against a saved recovery fixture.", reason: "A hosted restart would interrupt active pods.")
        ]), profileSnapshot: MockProfiles.webapp, briefTitle: "Document hosted daemon recovery", readinessReview: runbookReadiness),
    Pod(id: "queued-demo", status: .queued, branch: "audit/schedule-catchup", profileName: "backend", model: "Codex", startedAt: Date().addingTimeInterval(-120),
        profileSnapshot: MockProfiles.backend, briefTitle: "Review schedule catch-up rules"),
    Pod(id: "setup-demo", status: .provisioning, branch: "audit/job-recovery", profileName: "backend", model: "Claude", startedAt: Date().addingTimeInterval(-60),
        profileSnapshot: MockProfiles.backend, briefTitle: "Audit scheduled-job recovery"),
    Pod(id: "merge-demo", status: .merging, branch: "fix/queue-recovery", profileName: "backend", model: "Codex", startedAt: Date().addingTimeInterval(-1260),
        phase: PhaseProgress(current: 4, total: 4, description: "Verify recovery"), costUsd: 1.62,
        profileSnapshot: MockProfiles.backend, briefTitle: "Deliver the queue recovery fix")
  ]
}
