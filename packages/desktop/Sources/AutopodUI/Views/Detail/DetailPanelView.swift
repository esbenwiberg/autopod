import AppKit
import AutopodClient
import SwiftUI

enum ReviewRequiredPrimaryAction: Equatable {
    case resumeValidation
    case fixReview
    case extendAttempts
}

func reviewRequiredPrimaryAction(for checks: ValidationChecks?) -> ReviewRequiredPrimaryAction {
    if checks?.infrastructureFailure != nil { return .resumeValidation }
    if checks?.review == false,
       checks?.reviewSkipKind != "review-failed",
       checks?.reviewSkipKind != "review-timeout" {
        return .fixReview
    }
    return .extendAttempts
}

func reviewRequiredExplanation(for checks: ValidationChecks?, attempts: AttemptInfo?) -> String {
    if let failure = checks?.infrastructureFailure {
        if ["EXEC_EXIT_UNVERIFIED", "CONTINUATION_OUTCOME_UNVERIFIED",
            "AZURE_SANDBOX_EXEC_INVALID_RESPONSE", "VALIDATION_ENGINE_TERMINATION_UNVERIFIED"]
            .contains(failure.code)
            || ["failed", "unverified"].contains(failure.execution?.cleanup ?? "") {
            return "Validation execution outcome is unknown — preserve source and reports; inspect recovery evidence before retrying."
        }
        return "Validation infrastructure needs attention — inspect the failure before retrying checks."
    }
    if ["review-failed", "review-timeout"].contains(checks?.reviewSkipKind ?? "") {
        return "Review infrastructure needs attention — inspect the failure before requesting another review."
    }
    if reviewRequiredPrimaryAction(for: checks) == .fixReview {
        return "Review findings need attention — inspect the findings before requesting a fix."
    }
    if let attempts, attempts.current >= attempts.max {
        return "Validation attempts exhausted — a human should decide whether to extend or fix manually."
    }
    return "Validation needs human review — inspect the recorded checks and recovery guidance."
}

/// Detail panel — shown when a pod is selected. Tabbed around operator questions:
/// Overview, Work, Validation, Readiness, Evidence, Diff, Logs, and Terminal.
public struct DetailPanelView: View {
    @Environment(\.desktopRedesign) private var redesign
    @Environment(\.desktopRepositories) private var repositories
    @Environment(\.desktopRepositoryFilter) private var filterRepository
    public let pod: Pod
    public let events: [AgentEvent]
    public var configurationActions: LaunchConfigurationActions?
    private var findingsContentLoader: ((String, String) async throws -> SessionFileContent)? {
        guard pod.completionPolicy == "accept-findings" else { return loadContent }
        guard let findings = pod.researchFindings else {
            return { _, _ in throw DaemonError.badRequest("Refresh findings before opening reports") }
        }
        return { id, path in try await actions.loadFindingsContent(id, findings, path) }
    }

    // The fleet mounts only the action presenter, never the detail tabs or terminal.
    @Environment(\.fleetActionDetailIDs) private var hydratedIDs
    @Environment(\.loadFleetActionDetail) private var loadFleetActionDetail
    @State private var hoveringActions = false
    private var presentsOnlyActions = false
    private var needsActionDetails: Bool { presentsOnlyActions && hydratedIDs?.contains(pod.id) == false }
    private var extraFleetActions: AnyView?
    func actionsOnly(extra: AnyView? = nil) -> Self {
        var presenter = self
        presenter.extraFleetActions = extra
        presenter.presentsOnlyActions = true
        return presenter
    }
    public var actions: PodActions
    /// All pods in the currently-selected pod's series, for the Series tab.
    /// Empty when the pod is standalone.
    public var seriesPods: [Pod]
    /// Persisted quality scores keyed by pod id, used by the Series summary tab.
    public var qualityScores: [String: PodQualityScore]
    /// Callback invoked when a node is tapped in the Series tab's pipeline view.
    public var onSelectPod: ((String) -> Void)?
    /// Local navigation only; omitted by standalone and embedded hosts.
    public var onClose: (() -> Void)?
    /// Returns the cached event stream for any pod id — used by the Series tab's
    /// slide-in panel so it can show the activity feed for a sibling pod.
    public var eventsForPod: ((String) -> [AgentEvent])?
    /// Triggers a historical event fetch for a pod whose events haven't been
    /// loaded yet (e.g. when the user opens the panel for a sibling).
    public var loadEventsForPod: ((String) -> Void)?
    /// Returns the historical REST load state for a pod's cached events.
    public var relatedEventLoadStateForPod: ((String) -> RelatedEventLoadState)?
    public var diffResponse: DiffApiResponse?
    public var terminalState: String
    public var terminalDataPipe: TerminalDataPipe?
    public var onTerminalSendData: (([UInt8]) -> Void)?
    public var onTerminalResize: ((Int, Int) -> Void)?
    public var onTerminalConnect: (() -> Void)?
    public var onTerminalDisconnect: (() -> Void)?
    public var onRefreshDiff: (() -> Void)?
    public var loadFiles: ((String) async throws -> [SessionFileEntry])?
    public var loadArtifacts: ((String) async throws -> [SessionFileEntry])?
    public var loadContent: ((String, String) async throws -> SessionFileContent)?
    public var loadQuality: ((String) async throws -> PodQualitySignals)?
    public var loadCost: ((String) async throws -> PodCostBreakdownResponse)?
    public var loadPreviewStatus: ((String) async throws -> PreviewStatus)?
    public var loadValidationHistory: ((String) async throws -> [StoredValidationResponse])?
    public var loadFirewallDenials: ((String, String?) async throws -> [FirewallDenialResponse])?
    public var loadActionAudit: ((String, String?) async throws -> ActionAuditResponse)?
    public var isLoadingLogs: Bool
    public var logsLoadError: String?
    public var limitedLogCount: Int?
    public var onReloadLogs: (() -> Void)?
    public var onLoadAllLogs: (() -> Void)?
    /// Open the Create Series sheet pre-filled with this pod's branch + profile.
    /// Available on workspace pods (interactive) — both running (mid-flight handoff)
    /// and complete (post-hoc spawn). Nil-safe — menu items are gated on this being set.
    public var onLaunchSeriesFromPod: ((Pod) -> Void)?
    @Binding public var selectedTab: DetailTab?
    @Binding public var requestedTab: DetailTab?

    public init(
        pod: Pod, events: [AgentEvent], actions: PodActions = .preview,
        seriesPods: [Pod] = [],
        qualityScores: [String: PodQualityScore] = [:],
        onSelectPod: ((String) -> Void)? = nil,
        eventsForPod: ((String) -> [AgentEvent])? = nil,
        loadEventsForPod: ((String) -> Void)? = nil,
        relatedEventLoadStateForPod: ((String) -> RelatedEventLoadState)? = nil,
        diffResponse: DiffApiResponse? = nil,
        terminalState: String = "disconnected",
        terminalDataPipe: TerminalDataPipe? = nil,
        onTerminalSendData: (([UInt8]) -> Void)? = nil,
        onTerminalResize: ((Int, Int) -> Void)? = nil,
        onTerminalConnect: (() -> Void)? = nil,
        onTerminalDisconnect: (() -> Void)? = nil,
        onRefreshDiff: (() -> Void)? = nil,
        loadFiles: ((String) async throws -> [SessionFileEntry])? = nil,
        loadArtifacts: ((String) async throws -> [SessionFileEntry])? = nil,
        loadContent: ((String, String) async throws -> SessionFileContent)? = nil,
        loadQuality: ((String) async throws -> PodQualitySignals)? = nil,
        loadCost: ((String) async throws -> PodCostBreakdownResponse)? = nil,
        loadPreviewStatus: ((String) async throws -> PreviewStatus)? = nil,
        loadValidationHistory: ((String) async throws -> [StoredValidationResponse])? = nil,
        loadFirewallDenials: ((String, String?) async throws -> [FirewallDenialResponse])? = nil,
        loadActionAudit: ((String, String?) async throws -> ActionAuditResponse)? = nil,
        isLoadingLogs: Bool = false,
        logsLoadError: String? = nil,
        limitedLogCount: Int? = nil,
        onReloadLogs: (() -> Void)? = nil,
        onLoadAllLogs: (() -> Void)? = nil,
        onLaunchSeriesFromPod: ((Pod) -> Void)? = nil,
        selectedTab: Binding<DetailTab?> = .constant(nil),
        requestedTab: Binding<DetailTab?> = .constant(nil),
        configurationActions: LaunchConfigurationActions? = nil,
        onClose: (() -> Void)? = nil
    ) {
        self.onClose = onClose
        self.configurationActions = configurationActions
        self.pod = pod; self.events = events; self.actions = actions
        self.seriesPods = seriesPods
        self.qualityScores = qualityScores
        self.onSelectPod = onSelectPod
        self.eventsForPod = eventsForPod
        self.loadEventsForPod = loadEventsForPod
        self.relatedEventLoadStateForPod = relatedEventLoadStateForPod
        self.diffResponse = diffResponse
        self.terminalState = terminalState
        self.terminalDataPipe = terminalDataPipe
        self.onTerminalSendData = onTerminalSendData
        self.onTerminalResize = onTerminalResize
        self.onTerminalConnect = onTerminalConnect
        self.onTerminalDisconnect = onTerminalDisconnect
        self.onRefreshDiff = onRefreshDiff
        self.loadFiles = loadFiles
        self.loadArtifacts = loadArtifacts
        self.loadContent = loadContent
        self.loadQuality = loadQuality
        self.loadCost = loadCost
        self.loadPreviewStatus = loadPreviewStatus
        self.loadValidationHistory = loadValidationHistory
        self.loadFirewallDenials = loadFirewallDenials
        self.loadActionAudit = loadActionAudit
        self.isLoadingLogs = isLoadingLogs
        self.logsLoadError = logsLoadError
        self.limitedLogCount = limitedLogCount
        self.onReloadLogs = onReloadLogs
        self.onLoadAllLogs = onLoadAllLogs
        self.onLaunchSeriesFromPod = onLaunchSeriesFromPod
        self._selectedTab = selectedTab
        self._requestedTab = requestedTab
    }

    @State private var requestedEvidenceSection: EvidenceSection?
    @State private var deviationsPodID: String?
    @State private var showSavedWorkDraft = false
    @State private var isInfrastructureResumePending = false
    @State private var didCopyName: Bool = false
    @State private var showRelatedEventsDebug: Bool = false

    private var pendingControl: PendingPodControl? { actions.pendingControl(pod.id) }

    private var isTerminalAvailable: Bool { pod.pod.agentMode == .interactive }
    private var activeTab: DetailTab { selectedTab == .series ? Self.defaultTab(for: pod) : selectedTab ?? Self.defaultTab(for: pod) }
    private var isEvidenceAvailable: Bool {
        redesign || pod.hasWorktree
        || pod.pod.output == .artifact
        || !(pod.validationChecks?.proofOfWorkScreenshots?.isEmpty ?? true)
        || !(pod.validationChecks?.taskReviewScreenshots?.isEmpty ?? true)
        || pod.artifactsPath != nil
        || pod.readinessReview?.findings.contains(where: { finding in
            finding.id.hasPrefix("actions-") || finding.id == "network-denied-egress"
        }) == true
    }
    private var relatedEventReferences: [RelatedEventReference] {
        Self.relatedEventReferences(for: pod, seriesPods: seriesPods)
    }
    private var seriesReadiness: SeriesReadinessReview? {
        SeriesReadinessReview.rollup(for: pod, seriesPods: seriesPods)
    }
    private var activeReadinessStatus: ReadinessStatus? {
        pod.readinessApprovalStatus(seriesReadiness: seriesReadiness)
    }
    private var readinessPillTitle: String {
        if seriesReadiness != nil {
            return "Series Readiness: \(activeReadinessStatus?.label ?? "pending")"
        }
        return "Readiness: \(activeReadinessStatus?.label ?? "pending")"
    }
    @State private var showPromoteMenu: Bool = false

    /// Artifact payload beats Overview; series membership does not change the landing tab.
    /// Applied on first appear and as the fallback when the selected pod changes.
    nonisolated static func defaultTab(for pod: Pod) -> DetailTab {
        if pod.completionPolicy == "accept-findings" { return .overview }
        if pod.pod.output == .artifact { return .evidence }
        return .overview
    }

    nonisolated static func isTabSelectable(
        _ tab: DetailTab,
        for pod: Pod,
        evidenceAvailable: Bool,
        terminalAvailable: Bool
    ) -> Bool {
        switch tab {
        case .series: return false
        case .evidence: return evidenceAvailable
        case .terminal: return terminalAvailable
        default: return true
        }
    }

    nonisolated static func selectedTabAfterPodChange(
        currentTab: DetailTab?,
        pod: Pod,
        evidenceAvailable: Bool,
        terminalAvailable: Bool
    ) -> DetailTab {
        guard
            let currentTab,
            isTabSelectable(
                currentTab,
                for: pod,
                evidenceAvailable: evidenceAvailable,
                terminalAvailable: terminalAvailable
            )
        else {
            return defaultTab(for: pod)
        }

        return currentTab
    }

    nonisolated static func relatedEventReferences(
        for pod: Pod,
        seriesPods: [Pod]
    ) -> [RelatedEventReference] {
        var knownPods: [String: Pod] = [pod.id: pod]
        for seriesPod in seriesPods {
            knownPods[seriesPod.id] = seriesPod
        }

        var seen: Set<String> = [pod.id]
        var references: [RelatedEventReference] = []

        func append(id: String?, relationship: String) {
            guard let id, !id.isEmpty, seen.insert(id).inserted else { return }
            references.append(
                RelatedEventReference(id: id, relationship: relationship, pod: knownPods[id])
            )
        }

        if let linked = pod.linkedSessionId {
            let relationship = pod.isWorkspace
                ? "linked worker"
                : pod.hasPrFixContext ? "parent pod" : "linked workspace"
            append(id: linked, relationship: relationship)
        }

        append(id: pod.fixPodId, relationship: "current fix pod")

        for seriesPod in seriesPods where seriesPod.id != pod.id {
            append(id: seriesPod.id, relationship: seriesRelationship(from: pod, to: seriesPod))
        }

        return references
    }

    nonisolated private static func seriesRelationship(from pod: Pod, to related: Pod) -> String {
        if pod.dependsOnPodIds.contains(related.id) {
            return "series parent"
        }
        if related.dependsOnPodIds.contains(pod.id) {
            return "series child"
        }
        return "series sibling"
    }

    private func relatedEventLoadState(for id: String) -> RelatedEventLoadState {
        if id == pod.id {
            if isLoadingLogs { return .loading }
            if let logsLoadError { return .failed(logsLoadError) }
            return events.isEmpty ? .notLoaded : .loaded
        }

        if let state = relatedEventLoadStateForPod?(id) {
            if state == .notLoaded, let cachedEvents = eventsForPod?(id), !cachedEvents.isEmpty {
                return .loaded
            }
            return state
        }

        if let cachedEvents = eventsForPod?(id), !cachedEvents.isEmpty {
            return .loaded
        }
        return .notLoaded
    }

    private func resolveSelectedTabForCurrentPod() {
        selectedTab = Self.selectedTabAfterPodChange(
            currentTab: selectedTab,
            pod: pod,
            evidenceAvailable: isEvidenceAvailable,
            terminalAvailable: isTerminalAvailable
        )
    }

    private func consumeRequestedTab(_ tab: DetailTab?) {
        guard let tab else { return }
        guard Self.isTabSelectable(
            tab,
            for: pod,
            evidenceAvailable: isEvidenceAvailable,
            terminalAvailable: isTerminalAvailable
        ) else {
            requestedTab = nil
            return
        }
        selectedTab = tab
        requestedTab = nil
    }

    public var body: some View {
        if presentsOnlyActions {
            if configurationActions?.namedRunnerStaging?.attempts.contains(where: { $0.id == pod.id }) == true || configurationActions?.namedRunnerFixtures?.attempts.contains(where: { $0.id == pod.id }) == true {
                Menu("Pod actions", systemImage: "ellipsis") { Button("Open runner details") { onSelectPod?(pod.id) } }.labelStyle(.iconOnly)
            } else {
                presentingActions(actionMenu)
            }
        } else if let staging = configurationActions?.namedRunnerStaging,
           let submission = staging.attempts.first(where: { $0.id == pod.id }) {
            NamedRunnerStagingDetail(staging: staging, submission: submission, onClose: onClose)
        } else if let fixtures = configurationActions?.namedRunnerFixtures,
           let attempt = fixtures.attempts.first(where: { $0.id == pod.id }) {
            NamedRunnerAttemptDetail(fixtures: fixtures, attempt: attempt, onClose: onClose)
        } else {
            presentingActions(ordinaryDetail)
        }
    }

    private var ordinaryDetail: some View {
        VStack(spacing: 0) {
            // Pod header
            detailHeader

            if RecoveryHubModel.available(actions, workspace: pod.isWorkspace) &&
                (pod.usesDedicatedDockerControls || [.running, .failed, .reviewRequired, .validated, .complete, .killed].contains(pod.status)) {
                RecoveryHubCard(pod: pod, actions: actions,
                    onOpenValidation: { selectedTab = .validation },
                    onOpenEvidence: isEvidenceAvailable ? { selectedTab = .evidence } : nil)
                    .id(RecoveryHubModel.scope(actions) + ":" + pod.id)
            }

            // Tab bar
            tabBar

            Divider()

            // Tab content — terminal is kept alive across tab switches so the
            // SwiftTerm NSView (and its scrollback buffer) isn't destroyed.
            ZStack {
                switch activeTab {
                case .overview:   OverviewTab(
                    pod: pod,
                    events: events,
                    actions: actions,
                    seriesReadiness: seriesReadiness,
                    loadQuality: loadQuality,
                    loadPreviewStatus: loadPreviewStatus,
                    onOpenLogs: { selectedTab = .logs },
                    onOpenDeviations: { deviationsPodID = pod.id; selectedTab = .work },
                    onOpenReadiness: { selectedTab = .readiness },
                    onOpenResearchReports: {
                        requestedEvidenceSection = .artifacts
                        selectedTab = .evidence
                    }
                )
                case .logs:       LogStreamView(
                    events: events,
                    sessionBranch: pod.branch,
                    isLoading: isLoadingLogs,
                    loadError: logsLoadError,
                    limitedEventCount: limitedLogCount,
                    onReload: onReloadLogs,
                    onLoadAll: onLoadAllLogs
                )
                case .diff:       DiffTab(pod: pod, diffResponse: diffResponse, onRefresh: onRefreshDiff)
                case .work:       WorkTab(
                    pod: pod,
                    actions: actions,
                    loadQuality: loadQuality,
                    loadCost: loadCost,
                    configurationActions: configurationActions,
                    deviationsPodID: $deviationsPodID
                )
                case .validation: ValidationTab(
                    pod: pod,
                    actions: actions,
                    loadValidationHistory: loadValidationHistory
                )
                case .readiness:
                    ReadinessTab(
                        pod: pod,
                        seriesReadiness: seriesReadiness,
                        actions: actions,
                        loadFirewallDenials: loadFirewallDenials,
                        onOpenTab: { selectedTab = $0 },
                        onOpenEvidence: { anchor in
                            requestedEvidenceSection = anchor
                                .flatMap(EvidenceSection.init(rawValue:)) ?? .screenshots
                            selectedTab = .evidence
                        }
                    )
                case .evidence:   EvidenceTab(
                    pod: pod,
                    loadFiles: loadFiles,
                    loadArtifacts: loadArtifacts,
                    loadContent: findingsContentLoader,
                    loadFirewallDenials: loadFirewallDenials,
                    loadActionAudit: loadActionAudit,
                    requestedSection: $requestedEvidenceSection,
                    researchActions: actions
                )
                .id("\(pod.id):\(pod.researchFindings?.evidenceHash ?? "current")")
                case .terminal:   EmptyView()
                case .series: EmptyView() // Retained as an input compatibility case; never selectable.
                }

                if isTerminalAvailable {
                    TerminalTab(
                        pod: pod,
                        terminalState: terminalState,
                        dataPipe: terminalDataPipe,
                        onSendData: onTerminalSendData,
                        onResize: onTerminalResize,
                        onConnect: onTerminalConnect,
                        onDisconnect: onTerminalDisconnect,
                        isSelected: activeTab == .terminal
                    )
                    .opacity(activeTab == .terminal ? 1 : 0)
                    .allowsHitTesting(activeTab == .terminal)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        // Hard floor on the panel's intrinsic height so transient content
        // (banners, expanded headers) can't propagate a larger min upwards
        // through NavigationSplitView and grow the whole window.
        .frame(maxWidth: .infinity, minHeight: 320, maxHeight: .infinity)
        .background(redesign ? DesktopTheme.surface : Color(nsColor: .windowBackgroundColor))
        .onAppear {
            resolveSelectedTabForCurrentPod()
            consumeRequestedTab(requestedTab)
        }
        .onChange(of: pod.id) { _, _ in
            resolveSelectedTabForCurrentPod()
            requestedEvidenceSection = nil
            deviationsPodID = nil
        }
        .onChange(of: requestedTab) { _, tab in
            consumeRequestedTab(tab)
        }
    }

    private func presentingActions<Content: View>(_ content: Content) -> some View {
        content
        .confirmationDialog("Delete pod \(pod.id)?", isPresented: $showDeleteConfirmation) {
            Button("Delete", role: .destructive) {
                Task { await actions.delete(pod.id) }
            }
            .disabled(pendingControl != nil)
            .accessibilityIdentifier("pod-control-delete-confirm-\(pod.id)")
        } message: {
            Text("Request stop and permanent discard of this pod’s unpublished files and resources. History remains; cleanup may still be pending.")
        }
        .sheet(isPresented: $showSavedWorkDraft) {
            SavedWorkDraftView(podId: pod.id, actions: actions.savedWorkDraft)
                .id(pod.id + actions.savedWorkDraft.scope)
        }
        .sheet(isPresented: $showSpawnFixSheet) {
            if redesign {
              PodRepairSheet(isPresented: $showSpawnFixSheet, pod: pod, kind: .prFix, relatedPods: seriesPods,
                actions: actions, configuration: configurationActions, onSelect: onSelectPod)
            } else { SpawnFixSheet(
                podId: pod.id,
                message: $spawnFixMessage,
                isPresented: $showSpawnFixSheet,
                onSpawn: { message in
                    await actions.spawnFix(pod.id, message.isEmpty ? nil : message)
                }
            ) }
        }
        .sheet(item: $repairKind) { kind in
          PodRepairSheet(isPresented: Binding(get: { repairKind != nil }, set: { if !$0 { repairKind = nil } }),
            pod: pod, kind: kind, relatedPods: seriesPods, actions: actions, configuration: configurationActions, onSelect: onSelectPod)
        }
        .sheet(isPresented: $showForkComposer) {
          if let configurationActions {
            FollowUpLaunchSheet(isPresented: $showForkComposer, kind: .fork, initiator: pod, candidatePods: [],
              actions: configurationActions, onCreated: onSelectPod)
          } else {
            VStack(spacing: 20) {
              ContentUnavailableView("Connect to fork this pod", systemImage: "arrow.triangle.branch", description: Text("Source configuration must be available before reviewing a fork."))
              Button("Close") { showForkComposer = false }
            }.padding(24).frame(width: 500, height: 300)
          }
        }
        .sheet(isPresented: $showForceCompleteSheet) {
            forceCompleteSheet
        }
        .sheet(isPresented: $showKickSheet) {
            kickSheet
        }
        .sheet(isPresented: $showRejectFeedback) { rejectFeedbackSheet }
        .sheet(isPresented: $showNudgeInput) { nudgeSheet }
        .sheet(isPresented: $showHandoffSheet) { handoffSheet }
        .sheet(isPresented: $showSingleSpecHandoffSheet) { singleSpecHandoffSheet }
        .sheet(isPresented: $showRelatedEventsDebug) {
            RelatedEventsDebugSheet(
                currentPodId: pod.id,
                references: relatedEventReferences,
                eventsForPod: { id in
                    id == pod.id ? events : (eventsForPod?(id) ?? [])
                },
                loadStateForPod: relatedEventLoadState(for:),
                loadEventsForPod: loadEventsForPod,
                onOpenPod: onSelectPod,
                onOpenLogs: onSelectPod == nil ? nil : { id in
                    onSelectPod?(id)
                    DispatchQueue.main.async { requestedTab = .logs }
                }
            )
        }
        .alert("Resume pod", isPresented: $showResumeInput) {
            TextField("Message for the agent…", text: $resumeInputText)
            Button("Resume") {
                let message = resumeInputText.isEmpty ? "Continue where you left off." : resumeInputText
                resumeInputText = ""
                Task { await actions.reply(pod.id, message) }
            }
            Button("Cancel", role: .cancel) {
                resumeInputText = ""
            }
        } message: {
            Text("Send a message to resume the agent. Leave blank for a default resume.")
        }
        .alert(
            recoverWorktreeSuccess ? "Worktree recovered" : "Recovery failed",
            isPresented: Binding(
                get: { recoverWorktreeResult != nil },
                set: { if !$0 { recoverWorktreeResult = nil } }
            )
        ) {
            Button("OK", role: .cancel) { recoverWorktreeResult = nil }
        } message: {
            Text(recoverWorktreeResult ?? "")
        }
    }

    // MARK: - Header

    @ViewBuilder
    private var detailHeader: some View {
        if redesign { redesignedHeader } else { legacyDetailHeader }
    }

    private var actionMenu: some View {
        Menu {
            if needsActionDetails {
                Button("Load pod actions…") { Task { await loadFleetActionDetail?(pod.id) } }
                Button("Open pod details") { onSelectPod?(pod.id) }
            } else {
                headerActions
                extraFleetActions
            }
        } label: { Image(systemName: "ellipsis").frame(width: 24, height: 22) }
            .onHover { hoveringActions = $0 }
            .task(id: hoveringActions && needsActionDetails) {
                guard hoveringActions && needsActionDetails else { return }
                do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
                await loadFleetActionDetail?(pod.id)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .help("Pod actions").accessibilityLabel("Pod actions")
            .accessibilityIdentifier(presentsOnlyActions ? "fleet-actions-\(pod.id)" : "detail-pod-actions")
    }

    private var redesignedHeader: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Circle().fill(pod.status.color).frame(width: 5, height: 5)
                Text(pod.status.label.capitalized).font(.system(size: 10, weight: .semibold)).foregroundStyle(pod.status.color)
                creationTimestamp
                Spacer()
                Button { copyPodName() } label: {
                    Text(pod.id).font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary)
                }.buttonStyle(.plain).help(didCopyName ? "Copied" : "Copy pod ID")
                actionMenu
                closeButton
            }
            Text(pod.desktopTitle).font(.system(size: 25, weight: .semibold)).tracking(-0.5)
                .lineLimit(3).textSelection(.enabled)
            if let repository = repositories[pod.id] {
                Button { filterRepository?(repository.id) } label: {
                    Label(repository.label, systemImage: "folder").font(.callout.weight(.medium))
                        .foregroundStyle(DesktopTheme.accent).lineLimit(1).truncationMode(.middle)
                }.buttonStyle(.plain).help(repository.isSnapshot ? "Filter by captured repository" : "Current profile repository; original snapshot unavailable")
            } else { Text(pod.desktopRepositoryPlaceholder).font(.caption).foregroundStyle(.secondary) }
            // Branch is shown in the Overview snapshot.
            // Full task and launch details live in Work.
            if let fixLifecycle = pod.prFixLifecycleLabel {
                Text(fixLifecycle).font(.caption2).foregroundStyle(.secondary)
            }
            if offersSavedWorkDraft { savedWorkDraftAction }
            if let pendingControl { PendingControlNotice(kind: pendingControl, podId: pod.id) }
        }.padding(24).frame(maxWidth: .infinity, alignment: .leading).background(DesktopTheme.surface)
    }

    @ViewBuilder
    private var creationTimestamp: some View {
        if let createdAt = pod.createdAt {
            Text("Created \(createdAt.formatted(date: .abbreviated, time: .shortened))")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var legacyDetailHeader: some View {
        VStack(alignment: .leading, spacing: 0) {
            if onClose != nil {
                HStack { Spacer(); closeButton }
            }
            // Pick whichever fits horizontally — wide single row, else wrap
            // the action buttons onto a second (scrollable) row so they can't
            // squeeze the identity column to zero or push the header off
            // screen when there are many actions (failed pods can show 6+).
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    podIdentity
                    Spacer(minLength: 8)
                    readinessHeaderPill
                    HStack(spacing: 6) { headerActions }
                }

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                        podIdentity
                        Spacer(minLength: 0)
                        readinessHeaderPill
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) { headerActions }
                    }
                }
            }

            if let pendingControl {
                PendingControlNotice(kind: pendingControl, podId: pod.id)
                    .padding(.top, 6)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    @ViewBuilder private var closeButton: some View {
        if let onClose {
            Button(action: onClose) {
                Image(systemName: "xmark").frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .help("Close pod details")
            .accessibilityLabel("Close pod details")
            .accessibilityIdentifier("detail-close")
        }
    }

    private var podIdentity: some View {
        HStack(spacing: 10) {
            StatusDot(status: pod.status)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(pod.id)
                        .font(.system(.title3, design: .monospaced).weight(.semibold))
                        .foregroundStyle(pod.status == .complete ? .green : pod.status == .killed ? .red.opacity(0.6) : .primary)
                        .lineLimit(1)
                    Image(systemName: didCopyName ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 10))
                        .foregroundStyle(didCopyName ? Color.green : Color.secondary.opacity(0.6))
                        .transition(.opacity)
                }
                .contentShape(Rectangle())
                .onTapGesture { copyPodName() }
                .help(didCopyName ? "Copied!" : "Click to copy name")
                HStack(spacing: 6) {
                    Text(pod.profileLabel)
                        .lineLimit(1)
                    Text("·")
                        .foregroundStyle(.quaternary)
                    Text(pod.model)
                        .lineLimit(1)
                    Text("·")
                        .foregroundStyle(.quaternary)
                    Text(pod.duration)
                        .contentTransition(.numericText())
                        .lineLimit(1)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                creationTimestamp

                if let fixLifecycle = pod.prFixLifecycleLabel {
                    Label(fixLifecycle, systemImage: "arrow.triangle.2.circlepath")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.indigo)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(fixLifecycle)
                }

                if let tagline = taskTagline {
                    Text(tagline)
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .help(tagline)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .layoutPriority(1)
        }
    }

    private var taskTagline: String? {
        let generatedCandidates = [
            pod.briefTitle,
            pod.plan?.summary,
            pod.taskSummary?.actualSummary,
            pod.latestActivity,
        ]
        .compactMap { $0 }
        .map { cleanTaskLine($0) }
        .filter { !$0.isEmpty && !isBoilerplateTaskLine($0) }

        let taskCandidates = pod.task
            .split(whereSeparator: \.isNewline)
            .map { cleanTaskLine(String($0)) }
            .filter { !$0.isEmpty && !isBoilerplateTaskLine($0) }

        let chosen = generatedCandidates.first ?? taskCandidates.first
        guard let chosen else { return nil }
        return truncateTagline(chosen)
    }

    private var readinessHeaderPill: some View {
        let status = activeReadinessStatus ?? .notAvailable
        return Button {
            selectedTab = .readiness
        } label: {
            Text(readinessPillTitle)
                .font(.system(.caption2, design: .monospaced).weight(.semibold))
                .foregroundStyle(status.color)
                .lineLimit(1)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(status.color.opacity(0.12), in: Capsule())
                .overlay(Capsule().stroke(status.color.opacity(0.22), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help("Open Readiness Review")
    }

    private func routeApprovalFromHeader() {
        guard !pod.hasUnansweredDecision, activeReadinessStatus?.canApproveFromHeader == true else {
            selectedTab = .readiness
            return
        }
        Task { await actions.approve(pod.id, nil) }
    }

    private func cleanTaskLine(_ line: String) -> String {
        line
            .replacingOccurrences(of: #"^\s*[#>*\-\u{2022}\u{25CF}\u{25CB}]+\s*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func isBoilerplateTaskLine(_ line: String) -> Bool {
        let lower = line.lowercased()
        return lower == "task"
            || lower == "summary"
            || lower == "plan"
            || lower.hasPrefix("## ")
            || lower.hasPrefix("previous session died")
            || lower.hasPrefix("read ")
            || lower.hasPrefix("loaded ")
            || lower.hasPrefix("searched ")
            || lower.hasPrefix("explore(")
            || lower.hasPrefix("update(")
            || lower.hasPrefix("auto mode ")
            || lower.contains("ctrl+o to expand")
    }

    private func truncateTagline(_ line: String) -> String {
        let maxLength = 180
        guard line.count > maxLength else { return line }
        return String(line.prefix(maxLength - 3)).trimmingCharacters(in: .whitespacesAndNewlines) + "..."
    }

    private func formatRecoverWorktreeResult(_ result: RecoverWorktreeResponse) -> String {
        guard let blockers = result.blockers, !blockers.isEmpty else {
            return result.message
        }
        let preview = blockers.prefix(8).map { "  \($0.status) \($0.path)" }.joined(separator: "\n")
        let suffix = blockers.count > 8 ? "\n  ... \(blockers.count - 8) more" : ""
        return "\(result.message)\n\nBlocking paths:\n\(preview)\(suffix)"
    }

    private var reviewRequiredAction: ReviewRequiredPrimaryAction {
        reviewRequiredPrimaryAction(for: pod.validationChecks)
    }

    private var shouldFixReviewFindings: Bool {
        reviewRequiredAction == .fixReview
    }

    private var reworkActionTitle: String {
        if pod.isBudgetStopped { return "Continue coding" }
        return shouldFixReviewFindings ? "Fix Review Findings" : "Rework"
    }

    private var reworkActionHelp: String {
        pod.isBudgetStopped
        ? "Review task budget and retry permission, then continue coding in the retained environment. This is not a checks-only retry."
        : shouldFixReviewFindings
        ? "Re-run the agent with the failed review findings as feedback. Spends tokens."
        : "Re-run the agent from scratch with feedback. Spends tokens."
    }


    private var offersSavedWorkDraft: Bool {
        pod.pod.output == .pr && [.failed, .reviewRequired, .validated, .complete, .killed].contains(pod.status)
    }

    private var savedWorkDraftAction: some View {
        Button("Create draft PR from saved work…") { showSavedWorkDraft = true }
            .buttonStyle(.bordered).controlSize(.small)
            .accessibilityIdentifier("saved-work-draft-action")
    }

    @ViewBuilder
    private var headerActions: some View {
        Group {
            // Recover Worktree — surfaced whenever the worktree is compromised,
            // regardless of pod status. Every other action path (Create PR,
            // Resume, Rework, Restart) is disabled while the flag is set, so
            // without this the operator has no in-app way out. The daemon
            // endpoint validates that worktreeCompromised is true, so showing
            // the button is safe even if the flag has been cleared elsewhere.
            if pod.worktreeCompromised && pod.hasWorktree {
                Button {
                    Task {
                        if let result = await actions.recoverWorktree(pod.id) {
                            recoverWorktreeResult = formatRecoverWorktreeResult(result)
                            recoverWorktreeSuccess = result.recovered
                        }
                    }
                } label: {
                    Label("Recover Worktree", systemImage: "arrow.triangle.2.circlepath")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(.orange)
                .help("Repopulate the host worktree from the live container or, if the container is gone, restore deleted files from the agent's last commit on the bare repo. Clears the compromised flag on success.")
            }
            // The redesigned header surfaces this directly, not in its closed overflow menu.
            if !redesign && offersSavedWorkDraft { savedWorkDraftAction }
            switch pod.status {
            case .queued:
                // Kick — re-enqueues a stuck queued pod (e.g. orphaned by a missing
                // profile or a transient queue hiccup). Safe, no state change.
                Button {
                    Task { await actions.kick(pod.id, nil) }
                } label: {
                    Label("Kick", systemImage: "bolt")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(.blue)
                .help("Re-enqueue this pod. Use if it's stuck queued while slots are free.")
                Button {
                    Task { await actions.kill(pod.id) }
                } label: {
                    Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.red)

            case .provisioning:
                // Kick — stops the container and force-fails. Use when provisioning is hung.
                Button {
                    kickReasonText = ""
                    showKickSheet = true
                } label: {
                    Label("Kick", systemImage: "bolt")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.orange)
                .help("Stop the container and mark this pod failed so the slot frees up.")
                Button {
                    Task { await actions.kill(pod.id) }
                } label: {
                    Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.red)

            case .running:
                if pod.pod.agentMode == .interactive {
                    Menu {
                        Button("Complete (push branch)") {
                            Task { await actions.complete(pod.id) }
                        }
                        if pod.isPromotable {
                            Divider()
                            Button("Hand off → Open PR") {
                                handoffTarget = "pr"
                                showHandoffSheet = true
                            }
                            Button("Hand off → Branch only") {
                                handoffTarget = "branch"
                                showHandoffSheet = true
                            }
                            Button("Hand off → Artifact") {
                                handoffTarget = "artifact"
                                showHandoffSheet = true
                            }
                            Divider()
                            Button("Submit as-is → Open PR") {
                                Task { await actions.promote(pod.id, "pr", nil, true) }
                            }
                        }
                        Divider()
                        Button("Hand off → Single spec") {
                            openSingleSpecHandoffSheet()
                        }
                        // Spawn a series from this workspace's briefs. Doesn't change
                        // this pod — just opens the Create Series sheet pre-filled
                        // with the workspace's branch + profile so the new pods stack
                        // on top of the user's in-flight work. The sheet syncs the
                        // branch after it appears so the user gets immediate feedback.
                        if let onLaunchSeriesFromPod {
                            Button("Hand off → Series") {
                                onLaunchSeriesFromPod(pod)
                            }
                        }
                    } label: {
                        Label("Complete", systemImage: "checkmark.circle")
                    }
                    .menuStyle(.borderedButton)
                    .controlSize(.small)
                    .tint(.green)
                } else {
                    Button {
                        showNudgeInput = true
                    } label: {
                        Label("Nudge", systemImage: "hand.tap")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    Button {
                        Task { await actions.pause(pod.id) }
                    } label: {
                        Label(pendingControl == .pause ? "Pausing…" : "Pause", systemImage: "pause.circle")
                    }
                    .disabled(pendingControl != nil)
                    .accessibilityIdentifier("pod-control-pause-\(pod.id)")
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.yellow)
                }
                Button {
                    Task { await actions.kill(pod.id) }
                } label: {
                    Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.red)
                Button {
                    kickReasonText = ""
                    showKickSheet = true
                } label: {
                    Label("Kick", systemImage: "bolt")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.orange)
                .help("Force-fail this pod (stops the container) so its slot frees up. Reach for this when the pod looks hung.")

            case .validating:
                Button {
                    Task { await actions.kill(pod.id) }
                } label: {
                    Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.red)
                Button {
                    kickReasonText = ""
                    showKickSheet = true
                } label: {
                    Label("Kick", systemImage: "bolt")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.orange)
                .help("Force-fail this pod so its slot frees up. The worktree is preserved for Resume.")

            case .paused:
                Button {
                    showResumeInput = true
                } label: {
                    Label("Resume", systemImage: "play.circle")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(.green)
                Button {
                    Task { await actions.kill(pod.id) }
                } label: {
                    Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.red)

            case .awaitingInput:
                if pod.isFixDeliveryFailure {
                    Button {
                        routeRepair(.resume)
                    } label: {
                        Label("Retry Push", systemImage: "arrow.up.circle")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.blue)
                    .disabled(pod.worktreeCompromised || !pod.hasWorktree)
                    .help(pod.worktreeCompromised
                        ? "Worktree is compromised — recover it before retrying delivery."
                        : !pod.hasWorktree
                        ? "Pod has no worktree to push from."
                        : "Retry pushing the already-validated fix branch. No agent rework.")
                } else {
                    // Reply is handled in OverviewTab inline
                    EmptyView()
                }

            case .researchReady:
                Button("Open reports") { requestedEvidenceSection = .artifacts; selectedTab = .evidence }
            case .validated:
                if pod.validationChecks?.allPassed != false || pod.validationWaiver != nil {
                    // All checks passed, or a human explicitly waived the failures.
                    Button {
                        routeApprovalFromHeader()
                    } label: {
                        Label(pod.hasUnansweredDecision ? "Review decision" : actions.approvalPending(pod.id) ? "Preparing approval…" : activeReadinessStatus?.canApproveFromHeader == true ? "Approve" : "Review & Approve", systemImage: "checkmark")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(activeReadinessStatus?.canApproveFromHeader == true ? .green : .orange)
                    .disabled(actions.approvalPending(pod.id))
                    Button("Reject") {
                        showRejectFeedback = true
                    }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                } else {
                    // Validation failed — rework/fix actions are primary
                    Button {
                        routeRepair(.rework)
                    } label: {
                        Label(reworkActionTitle, systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.orange)
                    .help(reworkActionHelp)
                    Button {
                        routeRepair(.manual)
                    } label: {
                        Label("Fix Manually", systemImage: "wrench.and.screwdriver")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    forkButton
                    Button {
                        routeApprovalFromHeader()
                    } label: {
                        Label("Review & Approve", systemImage: "checkmark")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

            case .reviewRequired:
                Button {
                    Task {
                        switch reviewRequiredAction {
                        case .resumeValidation:
                            guard !isInfrastructureResumePending else { return }
                            isInfrastructureResumePending = true
                            defer { isInfrastructureResumePending = false }
                            if redesign { repairKind = .resume } else { await actions.resume(pod.id) }
                        case .fixReview:
                            routeRepair(.rework)
                        case .extendAttempts:
                            await actions.extendAttempts(pod.id, 2)
                        }
                    }
                } label: {
                    Label(
                        reviewRequiredAction == .resumeValidation
                            ? "Resume Validation"
                            : shouldFixReviewFindings ? "Fix Review Findings" : "Extend Attempts",
                        systemImage: "arrow.clockwise"
                    )
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(.orange)
                .disabled(reviewRequiredAction == .resumeValidation && isInfrastructureResumePending)
                .help(reviewRequiredAction == .resumeValidation
                    ? "Retry validation only without changing attempt budget or rerunning the agent."
                    : shouldFixReviewFindings
                        ? "Start agent rework with the failed review findings as feedback."
                        : "Add validation attempts and retry checks without starting a coding agent.")
                Button {
                    routeRepair(.manual)
                } label: {
                    Label("Fix Manually", systemImage: "wrench.and.screwdriver")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                forkButton
                if !pod.usesDedicatedDockerControls {
                    Button {
                        Task { await actions.kill(pod.id) }
                    } label: {
                        Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                    }
                    .disabled(pendingControl != nil)
                    .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.red)
                }

            case .mergePending:
                Button {
                    spawnFixMessage = ""
                    showSpawnFixSheet = true
                } label: {
                    Label("Spawn Fix", systemImage: "hammer.circle")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(.orange)
                .help("Spawn a fix pod — optionally include reviewer comments")
                Button {
                    Task { await actions.kill(pod.id) }
                } label: {
                    Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.red)

            case .failed:
                if pod.isWorkspace {
                    // Restart — workspace pods have no agent, so the "Resume" /
                    // "Rework" distinction doesn't apply. The same /validate
                    // endpoint re-provisions a fresh container against the
                    // existing worktree. No tokens spent.
                    Button {
                        routeRepair(.rework)
                    } label: {
                        Label("Restart", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.blue)
                    .disabled(pod.worktreeCompromised || !pod.hasWorktree)
                    .help(pod.worktreeCompromised
                        ? "Worktree is compromised — recover it before restarting."
                        : !pod.hasWorktree
                        ? "Pod has no worktree to restart from."
                        : "Spin up a fresh container against the same worktree. No agent runs, no tokens spent.")
                } else {
                    if !pod.isBudgetStopped {
                        // Resume — token-free recovery. Promoted to primary because it's the
                        // cheapest path: pushes/opens the PR if validation passed, otherwise
                        // re-runs validation only. Disabled when the worktree is unrecoverable.
                        Button {
                            routeRepair(.resume)
                        } label: {
                            Label(pod.isFixDeliveryFailure ? "Retry Push" : "Resume",
                                  systemImage: pod.isFixDeliveryFailure ? "arrow.up.circle" : "arrow.uturn.forward")
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(.blue)
                        .disabled(pod.worktreeCompromised || !pod.hasWorktree)
                        .help(pod.worktreeCompromised
                            ? "Worktree is compromised — recover it before resuming."
                            : !pod.hasWorktree
                            ? "Pod has no worktree to resume from."
                            : pod.isFixDeliveryFailure
                            ? "Retry pushing the already-validated fix branch. No agent rework, no token spend."
                            : "Retry the cheapest recovery path — push + open PR if validation passed, otherwise re-run validation. No agent rework, no token spend.")
                    }
                    Button {
                        routeRepair(.rework)
                    } label: {
                        Label(reworkActionTitle, systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.orange)
                    .help(reworkActionHelp)
                }
                Button {
                    routeRepair(.manual)
                } label: {
                    Label("Fix Manually", systemImage: "wrench.and.screwdriver")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                forkButton
                if pod.latestActivity?.contains("PR fix attempts") == true {
                    Button {
                        Task { await actions.extendPrAttempts(pod.id, 3) }
                    } label: {
                        Label("Extend PR Attempts", systemImage: "arrow.clockwise.circle")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.orange)
                }
                // This override is not a substitute for research acceptance or failure closeout.
                if pod.completionPolicy != "accept-findings" {
                    Button {
                        forceCompleteReasonText = ""
                        showForceCompleteSheet = true
                    } label: {
                        Label("Force Complete", systemImage: "checkmark.shield")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.red)
                    .help("Admin override — mark this pod complete without pushing/PR/merge. May unblock dependent pods.")
                }
                if !pod.usesDedicatedDockerControls {
                    Button(role: .destructive) {
                        showDeleteConfirmation = true
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    .disabled(pendingControl != nil)
                    .accessibilityIdentifier("pod-control-delete-\(pod.id)")
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

            case .killed:
                Button {
                    routeRepair(.rework)
                } label: {
                    Label(pod.isWorkspace ? "Restart" : "Rework",
                          systemImage: "arrow.clockwise")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(pod.isWorkspace ? .blue : .orange)
                .help(pod.isWorkspace
                    ? "Spin up a fresh container against the same worktree. No agent runs, no tokens spent."
                    : "Re-run the agent from scratch with feedback. Spends tokens.")
                forkButton
                if !pod.usesDedicatedDockerControls {
                    Button(role: .destructive) {
                        showDeleteConfirmation = true
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    .disabled(pendingControl != nil)
                    .accessibilityIdentifier("pod-control-delete-\(pod.id)")
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

            default:
                if pod.isTerminal {
                    if pod.status == .complete {
                        // Completed workspace pods can spawn a series from their
                        // (now-pushed) branch. Same flow as PodCardFinal's context
                        // menu, exposed here so users don't have to right-click the
                        // card to find it.
                        if pod.isWorkspace, let onLaunchSeriesFromPod {
                            Button {
                                onLaunchSeriesFromPod(pod)
                            } label: {
                                Label("Launch Series", systemImage: "rectangle.3.group.fill")
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .tint(.purple)
                            .help("Open the Create Series sheet pre-filled with this workspace's branch + profile.")
                        }
                        if let prUrl = pod.prUrl {
                            Button {
                                NSWorkspace.shared.open(prUrl)
                            } label: {
                                Label("View PR", systemImage: "arrow.up.right.square")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            Button {
                                spawnFixMessage = ""
                                showSpawnFixSheet = true
                            } label: {
                                Label("Fix with Message", systemImage: "hammer.circle")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .tint(.orange)
                            .help("Spawn a fix pod with explicit reviewer instructions")
                        } else if pod.pod.output == .pr {
                            Button {
                                Task { await actions.retryCreatePr(pod.id) }
                            } label: {
                                Label("Create PR", systemImage: "arrow.up.doc")
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .tint(.blue)
                            .disabled(pod.worktreeCompromised)
                            .help(pod.worktreeCompromised
                                ? "Worktree sync failed — retrying would commit phantom deletions. Use the Recover Worktree button first."
                                : "PR creation failed — retry creating a pull request for this pod's branch")
                        }
                    }
                    forkButton
                    Button(role: .destructive) {
                        showDeleteConfirmation = true
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    .disabled(pendingControl != nil)
                    .accessibilityIdentifier("pod-control-delete-\(pod.id)")
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            if !relatedEventReferences.isEmpty {
                Button {
                    showRelatedEventsDebug = true
                } label: {
                    Image(systemName: "point.3.connected.trianglepath.dotted")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Inspect related pod events")
            }
        }

    }

    @State private var showNudgeInput = false
    @State private var nudgeInputText = ""
    @State private var showResumeInput = false
    @State private var resumeInputText = ""
    @State private var showRejectFeedback = false
    @State private var rejectFeedbackText = ""
    @State private var showDeleteConfirmation = false
    @State private var repairKind: PodRepairKind?
    @State private var showForkComposer = false
    @State private var showSpawnFixSheet = false
    @State private var spawnFixMessage = ""
    @State private var showHandoffSheet = false
    @State private var handoffTarget: String? = nil
    @State private var handoffInstructionsText = ""
    @State private var handoffSkipAgent = false
    @State private var showSingleSpecHandoffSheet = false
    @State private var singleSpecPath = ""
    @State private var singleSpecPreview: ParsedBriefResponse?
    @State private var singleSpecErrorMessage: String?
    @State private var singleSpecSyncWarning: String?
    @State private var isSingleSpecPreviewing = false
    @State private var isSingleSpecSyncing = false
    @State private var isSingleSpecSubmitting = false
    @State private var singleSpecSyncGeneration = 0
    /// Explicit presentation route used by the native preview/interaction harness.
    internal init(pod: Pod, controlDialog: String, actions: PodActions = .preview) {
        self.init(pod: pod, events: [], actions: actions)
        self._showNudgeInput = State(initialValue: controlDialog == "nudge")
        self._showRejectFeedback = State(initialValue: controlDialog == "reject")
        self._showForceCompleteSheet = State(initialValue: controlDialog == "force-complete")
        self._showKickSheet = State(initialValue: controlDialog == "kick")
        self._showHandoffSheet = State(initialValue: controlDialog == "handoff")
        self._showSingleSpecHandoffSheet = State(initialValue: controlDialog == "single-spec")
        self._handoffTarget = State(initialValue: controlDialog == "handoff" ? "pr" : nil)
    }

    @State private var showForceCompleteSheet = false
    @State private var forceCompleteReasonText = ""
    @State private var showKickSheet = false
    @State private var kickReasonText = ""
    @State private var recoverWorktreeResult: String? = nil
    @State private var recoverWorktreeSuccess: Bool = false

    private func copyPodName() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(pod.id, forType: .string)
        withAnimation(.easeOut(duration: 0.15)) { didCopyName = true }
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            await MainActor.run {
                withAnimation(.easeIn(duration: 0.2)) { didCopyName = false }
            }
        }
    }

    private var nudgeSheet: some View {
        VStack(alignment: .leading, spacing: 16) {
            Group { if !redesign { Text("Nudge agent").font(.headline) } }
            Text("Send guidance to the agent. It remains pending until the worker acknowledges receipt. Leave blank for a default nudge.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            TextEditor(text: $nudgeInputText)
                .font(.body)
                .scrollContentBackground(redesign ? .hidden : .automatic)
                .background(redesign ? DesktopTheme.surface : .clear)
                .frame(minHeight: 80)
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(redesign ? DesktopTheme.line : Color(nsColor: .separatorColor), lineWidth: 1)
                )
            if redesign { Divider().overlay(DesktopTheme.line).padding(.top, 8) }
            HStack {
                Button("Cancel") {
                    nudgeInputText = ""
                    showNudgeInput = false
                }
                Spacer()
                Button("Send") {
                    let message = nudgeInputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? "Please refocus on the task."
                        : nudgeInputText
                    nudgeInputText = ""
                    showNudgeInput = false
                    Task { await actions.nudge(pod.id, message) }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
            }
        }
        .desktopDialog("Nudge agent", eyebrow: "Pod / Control",
            width: 680, legacyWidth: 380)
    }

    private var forceCompleteSheet: some View {
        VStack(alignment: .leading, spacing: 16) {
            Group { if !redesign { Label("Force complete pod", systemImage: "checkmark.shield").font(.headline) } }
            Text("Mark **\(pod.id)** as complete without pushing, opening a PR, or merging. The agent's work stays in the worktree as-is. Use this when the work is fine but a downstream step is stuck and re-running would burn tokens.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Text("Reason (optional, persisted for audit)")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextEditor(text: $forceCompleteReasonText)
                .font(.body)
                .scrollContentBackground(redesign ? .hidden : .automatic)
                .background(redesign ? DesktopTheme.surface : .clear)
                .frame(minHeight: 80)
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(redesign ? DesktopTheme.line : Color(nsColor: .separatorColor), lineWidth: 1)
                )
            if redesign { Divider().overlay(DesktopTheme.line).padding(.top, 8) }
            HStack {
                Button("Cancel") {
                    forceCompleteReasonText = ""
                    showForceCompleteSheet = false
                }
                .keyboardShortcut(.escape)
                Spacer()
                Button("Force Complete") {
                    let reason = forceCompleteReasonText
                    forceCompleteReasonText = ""
                    showForceCompleteSheet = false
                    Task { await actions.forceComplete(pod.id, reason) }
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .keyboardShortcut(.defaultAction)
            }
        }
        .desktopDialog("Force complete pod", eyebrow: "Pod / Control",
            width: 680, legacyWidth: 480)
    }

    private var kickSheet: some View {
        VStack(alignment: .leading, spacing: 16) {
            Group { if !redesign { Label("Kick pod", systemImage: "bolt.horizontal").font(.headline) } }
            Text("Force **\(pod.id)** to fail and free its concurrency slot. The container is stopped if present; you can `Resume` or `Force Complete` afterward.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Text("Reason (optional, persisted for audit)")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextEditor(text: $kickReasonText)
                .font(.body)
                .scrollContentBackground(redesign ? .hidden : .automatic)
                .background(redesign ? DesktopTheme.surface : .clear)
                .frame(minHeight: 80)
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(redesign ? DesktopTheme.line : Color(nsColor: .separatorColor), lineWidth: 1)
                )
            if redesign { Divider().overlay(DesktopTheme.line).padding(.top, 8) }
            HStack {
                Button("Cancel") {
                    kickReasonText = ""
                    showKickSheet = false
                }
                .keyboardShortcut(.escape)
                Spacer()
                Button("Kick") {
                    let reason = kickReasonText.trimmingCharacters(in: .whitespacesAndNewlines)
                    kickReasonText = ""
                    showKickSheet = false
                    Task { await actions.kick(pod.id, reason.isEmpty ? nil : reason) }
                }
                .buttonStyle(.borderedProminent)
                .tint(.orange)
                .keyboardShortcut(.defaultAction)
            }
        }
        .desktopDialog("Kick pod", eyebrow: "Pod / Control",
            width: 680, legacyWidth: 480)
    }

    private var handoffTargetLabel: String {
        switch handoffTarget {
        case "pr": return "Open PR"
        case "branch": return "Branch only"
        case "artifact": return "Artifact"
        default: return "agent"
        }
    }

    private var handoffSummaryText: String {
        let commits = pod.commitCount
        let files = pod.diffStats?.files ?? 0
        let added = pod.diffStats?.added ?? 0
        let removed = pod.diffStats?.removed ?? 0
        if commits == 0 && files == 0 {
            return "No commits or diff yet — only your typed instructions will be included."
        }
        return "\(commits) commit\(commits == 1 ? "" : "s"), \(files) file\(files == 1 ? "" : "s") changed (+\(added)/-\(removed)) will be included as session summary."
    }

    private var handoffSheet: some View {
        // Skip-agent only makes sense when there's a downstream output to validate
        // and ship: pr/artifact. With "branch only" the plain Complete button
        // already covers "just push the commits", so we hide the toggle there.
        let skipAgentEligible = handoffTarget == "pr" || handoffTarget == "artifact"
        return VStack(alignment: .leading, spacing: 16) {
            Group { if !redesign { Text("Hand off → \(handoffTargetLabel)").font(.headline) } }
            Text("Tell the agent what to finish and anything tricky about your in-flight changes. Your commits and a diff summary are forwarded automatically — leave blank if there's nothing to add.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                Image(systemName: "arrow.triangle.branch")
                    .foregroundStyle(.secondary)
                Text(handoffSummaryText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if skipAgentEligible {
                VStack(alignment: .leading, spacing: 4) {
                    Toggle("Skip agent — submit human work as-is", isOn: $handoffSkipAgent)
                    Text("Pod goes straight to validation/PR with your commits — no agent run.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            TextEditor(text: $handoffInstructionsText)
                .font(.body)
                .scrollContentBackground(redesign ? .hidden : .automatic)
                .background(redesign ? DesktopTheme.surface : .clear)
                .frame(minHeight: 120)
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(redesign ? DesktopTheme.line : Color(nsColor: .separatorColor), lineWidth: 1)
                )
            if redesign { Divider().overlay(DesktopTheme.line).padding(.top, 8) }
            HStack {
                Button("Cancel") {
                    handoffInstructionsText = ""
                    handoffTarget = nil
                    handoffSkipAgent = false
                    showHandoffSheet = false
                }
                Spacer()
                Button("Hand off") {
                    let trimmed = handoffInstructionsText.trimmingCharacters(in: .whitespacesAndNewlines)
                    let target = handoffTarget
                    let skipAgent = skipAgentEligible && handoffSkipAgent
                    handoffInstructionsText = ""
                    handoffTarget = nil
                    handoffSkipAgent = false
                    showHandoffSheet = false
                    Task {
                        await actions.promote(pod.id, target, trimmed.isEmpty ? nil : trimmed, skipAgent)
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(handoffTarget == nil)
            }
        }
        .desktopDialog("Hand off → \(handoffTargetLabel)", eyebrow: "Pod / Handoff",
            width: 680, legacyWidth: 480)
    }


    private var canLaunchSingleSpec: Bool {
        !isSingleSpecSyncing && !isSingleSpecSubmitting && singleSpecPreview != nil
    }

    private var singleSpecHandoffSheet: some View {
        VStack(alignment: .leading, spacing: 16) {
            Group { if !redesign { Text("Hand off → Single spec").font(.headline) } }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.branch")
                        .foregroundStyle(.secondary)
                    Text("Base branch")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(pod.branch)
                        .font(.system(.caption, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                HStack(spacing: 6) {
                    Image(systemName: "person.crop.circle.badge.checkmark")
                        .foregroundStyle(.secondary)
                    Text("Worker profile")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text("Frozen worker configuration")
                        .font(.system(.caption, design: .monospaced))
                        .lineLimit(1)
                }
            }

            if isSingleSpecSyncing {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Syncing workspace branch...")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else if let warning = singleSpecSyncWarning {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(warning)
                        .font(.caption)
                        .foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Spec path on branch")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                HStack(spacing: 8) {
                    TextField("specs/my-feature", text: $singleSpecPath)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(.callout, design: .monospaced))
                        .onChange(of: singleSpecPath) { _, _ in
                            singleSpecPreview = nil
                            singleSpecErrorMessage = nil
                        }
                    Button(isSingleSpecPreviewing ? "Parsing…" : "Preview") {
                        Task { await previewSingleSpecHandoff() }
                    }
                    .disabled(
                        isSingleSpecPreviewing
                        || isSingleSpecSyncing
                        || isSingleSpecSubmitting
                        || singleSpecPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    )
                }
            }

            if let error = singleSpecErrorMessage {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            if let preview = singleSpecPreview {
                singleSpecPreviewSection(preview)
            }

            if redesign { Divider().overlay(DesktopTheme.line).padding(.top, 8) }
            HStack {
                Button("Cancel") {
                    resetSingleSpecHandoff()
                    showSingleSpecHandoffSheet = false
                }
                .keyboardShortcut(.escape)
                Spacer()
                Button(isSingleSpecSubmitting ? "Launching…" : "Launch pod") {
                    Task { await submitSingleSpecHandoff() }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(!canLaunchSingleSpec)
            }
        }
        .desktopDialog("Hand off → Single spec", eyebrow: "Pod / Handoff",
            width: 860, legacyWidth: 620)
    }

    private func singleSpecPreviewSection(_ brief: ParsedBriefResponse) -> some View {
        let scenarioCount = brief.contract?.scenarios.count ?? 0
        let factCount = brief.contract?.requiredFacts.count ?? 0
        let reviewCount = brief.contract?.humanReview.count ?? 0
        let sidecarCount = brief.requireSidecars?.count ?? 0

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(brief.title)
                    .font(.system(.callout).weight(.semibold))
                    .lineLimit(2)
                Spacer()
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(.green)
            }
            HStack(spacing: 8) {
                singleSpecPreviewChip("\(scenarioCount) scenarios", color: .blue)
                singleSpecPreviewChip("\(factCount) facts", color: .green)
                singleSpecPreviewChip("\(reviewCount) review", color: .purple)
                if sidecarCount > 0 {
                    singleSpecPreviewChip("\(sidecarCount) sidecars", color: .orange)
                }
            }
            Text(brief.task)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(3)
        }
        .padding(10)
        .background(Color.secondary.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private func singleSpecPreviewChip(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .foregroundStyle(color)
            .lineLimit(1)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(color.opacity(0.12))
            .clipShape(Capsule())
    }

    private func resetSingleSpecHandoff() {
        singleSpecSyncGeneration += 1
        singleSpecPath = ""
        singleSpecPreview = nil
        singleSpecErrorMessage = nil
        singleSpecSyncWarning = nil
        isSingleSpecPreviewing = false
        isSingleSpecSyncing = false
        isSingleSpecSubmitting = false
    }

    private func openSingleSpecHandoffSheet() {
        resetSingleSpecHandoff()
        showSingleSpecHandoffSheet = true
        let generation = singleSpecSyncGeneration + 1
        singleSpecSyncGeneration = generation
        Task {
            await syncSingleSpecHandoffBranch(generation: generation)
        }
    }

    private func syncSingleSpecHandoffBranch(generation: Int) async {
        guard singleSpecSyncGeneration == generation else { return }
        singleSpecSyncWarning = nil
        isSingleSpecSyncing = true
        let response = await actions.syncWorkspaceBranch(pod.id)
        guard singleSpecSyncGeneration == generation else { return }
        isSingleSpecSyncing = false
        if response == nil {
            singleSpecSyncWarning = "Could not sync the workspace branch. You can still preview, but branch-path specs may be stale."
        }
    }

    private func previewSingleSpecHandoff() async {
        let path = singleSpecPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty, !isSingleSpecSyncing else { return }
        singleSpecErrorMessage = nil
        singleSpecPreview = nil
        isSingleSpecPreviewing = true
        defer { isSingleSpecPreviewing = false }

        guard let preview = await actions.previewBriefOnBranch(pod.id, pod.branch, path) else {
            singleSpecErrorMessage = actions.lastPreviewError() ?? "Could not parse that spec."
            return
        }
        singleSpecPreview = preview
    }

    private func submitSingleSpecHandoff() async {
        guard let brief = singleSpecPreview else { return }
        isSingleSpecSubmitting = true
        singleSpecErrorMessage = nil
        defer { isSingleSpecSubmitting = false }

        let metadata = BriefPodMetadata(
            contract: brief.contract,
            briefTitle: brief.title,
            touches: brief.touches,
            doesNotTouch: brief.doesNotTouch,
            startBranch: pod.branch
        )
        let id = await actions.launchWorker(pod.id, brief.task, metadata, brief.requireSidecars)

        if let id {
            resetSingleSpecHandoff()
            showSingleSpecHandoffSheet = false
            onSelectPod?(id)
        } else {
            singleSpecErrorMessage = actions.lastCreatePodError() ?? "Pod creation failed."
        }
    }

    private var rejectFeedbackSheet: some View {
        VStack(alignment: .leading, spacing: 16) {
            Group { if !redesign { Text("Reject pod").font(.headline) } }
            Text("Tell the agent what to fix. Leave blank for a generic rejection.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            TextEditor(text: $rejectFeedbackText)
                .font(.body)
                .scrollContentBackground(redesign ? .hidden : .automatic)
                .background(redesign ? DesktopTheme.surface : .clear)
                .frame(minHeight: 80)
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(redesign ? DesktopTheme.line : Color(nsColor: .separatorColor), lineWidth: 1)
                )
            if redesign { Divider().overlay(DesktopTheme.line).padding(.top, 8) }
            HStack {
                Button("Cancel") {
                    rejectFeedbackText = ""
                    showRejectFeedback = false
                }
                Spacer()
                Button("Reject") {
                    let feedback = rejectFeedbackText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? nil
                        : rejectFeedbackText
                    rejectFeedbackText = ""
                    showRejectFeedback = false
                    Task { await actions.reject(pod.id, feedback) }
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .keyboardShortcut(.defaultAction)
            }
        }
        .desktopDialog("Reject pod", eyebrow: "Pod / Control",
            width: 680, legacyWidth: 380)
    }

    private func routeRepair(_ kind: PodRepairKind) {
      if redesign { repairKind = kind; return }
      Task {
        switch kind {
        case .manual: _ = await actions.fixManually(pod.id)
        case .rework: await actions.rework(pod.id)
        case .resume: await actions.resume(pod.id)
        case .revalidate: await actions.revalidate(pod.id)
        case .prFix: showSpawnFixSheet = true
        }
      }
    }

    private var forkButton: some View {
        Button {
            if redesign { showForkComposer = true } else { Task { await actions.fork(pod.id) } }
        } label: {
            Label("Fork", systemImage: "arrow.triangle.branch")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .help("Create a new pod with the same config, starting from this pod's branch")
    }

    // MARK: - Tab bar

    private var visibleTabs: [DetailTab] {
        DetailTab.allCases.filter { tab in
            switch tab {
            case .series: return false
            case .evidence: return isEvidenceAvailable
            default: return true
            }
        }
    }

    @ViewBuilder
    private var tabBar: some View {
        if redesign {
            DetailTabFlowLayout(spacing: 0) {
                ForEach(visibleTabs, id: \.self) { tab in
                    Button { selectedTab = tab } label: {
                        Text(tab.label).font(.system(size: 12, weight: activeTab == tab ? .semibold : .regular))
                            .foregroundStyle(activeTab == tab ? .primary : .secondary)
                            .padding(.horizontal, 10).padding(.vertical, 12)
                            .overlay(alignment: .bottom) {
                                if activeTab == tab { DesktopTheme.accent.frame(height: 2) }
                            }
                    }.buttonStyle(.plain)
                        .disabled(tab == .terminal && !isTerminalAvailable)
                        .accessibilityAddTraits(activeTab == tab ? .isSelected : [])
                        .accessibilityIdentifier("detail-tab-\(tab.label.lowercased())")
                }
            }.padding(.horizontal, 14).background(DesktopTheme.surface)
        } else { legacyTabBar }
    }

    private var legacyTabBar: some View {
        ViewThatFits(in: .horizontal) {
            tabBarRow(showLabels: true)
                .fixedSize(horizontal: true, vertical: false)
            tabBarRow(showLabels: false)
                .fixedSize(horizontal: true, vertical: false)
            tabBarFlow
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
    }

    private func tabBarRow(showLabels: Bool) -> some View {
        HStack(spacing: 4) {
            ForEach(visibleTabs, id: \.self) { tab in
                tabButton(tab, showLabel: showLabels)
            }
        }
    }

    private var tabBarFlow: some View {
        DetailTabFlowLayout(spacing: 4) {
            ForEach(visibleTabs, id: \.self) { tab in
                tabButton(tab, showLabel: true)
            }
        }
    }

    private func tabButton(_ tab: DetailTab, showLabel: Bool) -> some View {
        let isSelected = activeTab == tab
        let isDisabled = tab == .terminal && !isTerminalAvailable
        let disabledHelp: String = {
            if tab == .terminal && !isTerminalAvailable { return "Terminal is only available for workspace pods" }
            return ""
        }()

        return Button {
            selectedTab = tab
        } label: {
            HStack(spacing: 5) {
                Image(systemName: tab.icon)
                    .font(.system(size: 11))
                    .frame(width: 14)
                if showLabel {
                    Text(tab.label)
                        .font(.system(.subheadline).weight(isSelected ? .semibold : .regular))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .foregroundStyle(isSelected ? .primary : isDisabled ? .tertiary : .secondary)
            .padding(.horizontal, showLabel ? 12 : 10)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isSelected ? Color.white.opacity(0.08) : .clear)
            )
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(tab.label)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("detail-tab-\(tab.label.lowercased())")
        .help(isDisabled ? disabledHelp : tab.label)
    }

    // MARK: - Placeholder tabs


}

private struct DetailTabFlowLayout: Layout {
    var spacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x + size.width > maxWidth, x > 0 {
                y += rowHeight + spacing
                x = 0
                rowHeight = 0
            }
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }

        return CGSize(width: proposal.width ?? x, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x + size.width > bounds.maxX, x > bounds.minX {
                y += rowHeight + spacing
                x = bounds.minX
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }
    }
}

// MARK: - Worktree-compromised banner

/// Warning banner shown when a pod's worktree has fallen out of sync with its
/// container after the auto-commit deletion guard tripped. Lives inside the
/// Overview tab's ScrollView so its multi-line text can't propagate a vertical
/// minimum upwards through NavigationSplitView and grow the window.
struct WorktreeCompromisedBanner: View {
    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("Worktree out of sync with container")
                    .font(.caption.weight(.semibold))
                Text("The auto-commit deletion guard blocked a phantom mass-delete. The agent's real work may still live in the container — don't retry the PR; use the Recover Worktree button in the header first.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(8)
        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .strokeBorder(Color.orange.opacity(0.35), lineWidth: 1)
        )
    }
}

// MARK: - Tab enum

public enum DetailTab: CaseIterable, Sendable {
    case overview, work, validation, readiness, evidence, diff, logs, terminal, series

    var label: String {
        switch self {
        case .overview:    "Overview"
        case .work:        "Work"
        case .validation:  "Validation"
        case .readiness:   "Readiness"
        case .evidence:    "Evidence"
        case .diff:        "Diff"
        case .logs:        "Logs"
        case .terminal:    "Terminal"
        case .series:      "Series"
        }
    }

    var icon: String {
        switch self {
        case .overview:    "square.text.square"
        case .work:        "doc.text.below.ecg"
        case .validation:  "checkmark.seal"
        case .readiness:   "checkmark.shield"
        case .evidence:    "photo.on.rectangle.angled"
        case .diff:        "doc.text.magnifyingglass"
        case .logs:        "text.line.last.and.arrowtriangle.forward"
        case .terminal:    "terminal"
        case .series:      "rectangle.3.group.fill"
        }
    }
}

// MARK: - Previews

#Preview("Detail — running") {
    DetailPanelView(pod: MockData.running, events: MockEvents.running)
        .frame(width: 600, height: 500)
}

#Preview("Detail — awaiting input") {
    DetailPanelView(pod: MockData.awaitingInput, events: MockEvents.awaitingInput)
        .frame(width: 600, height: 500)
}

#Preview("Detail — failed") {
    DetailPanelView(pod: MockData.failed, events: MockEvents.failed)
        .frame(width: 600, height: 500)
}
