import AppKit
import AutopodClient
import MarkdownUI
import SwiftUI

private extension View {
    /// Keep a visible gutter outside each section as well as space inside its border.
    func overviewInsetBox(fillHeight: Bool = false) -> some View {
        self.padding(.horizontal, 14).padding(.vertical, 10)
            .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: .topLeading)
            .background(DesktopTheme.canvas.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(DesktopTheme.line) }
            .padding(.horizontal, 12).padding(.vertical, 5)
    }
}

/// Overview tab — pod metadata, escalation, plan progress, activity feed.
struct OverviewTab: View {
    @Environment(\.desktopRedesign) private var redesign
    @Environment(\.desktopOpenProfile) private var openProfile
    let pod: Pod
    let events: [AgentEvent]
    var actions: PodActions = .preview
    var seriesReadiness: SeriesReadinessReview?
    var pendingMemories: [MemoryEntry] = []
    var onApproveMemory: (String) -> Void = { _ in }
    var onRejectMemory: (String) -> Void = { _ in }
    /// Optional closure for fetching session-quality signals. When nil
    /// (previews, tests without daemon), the Quality column shows an empty state.
    var loadQuality: ((String) async throws -> PodQualitySignals)? = nil
    /// Optional closure for fetching preview server status. When nil, the
    /// Preview card is static (shows last cached status or nil). Polled every 5 s.
    var loadPreviewStatus: ((String) async throws -> PreviewStatus)? = nil
    var onReviewRecovery: (() -> Void)?
    var onOpenLogs: () -> Void = {}
    var onOpenDeviations: () -> Void = {}
    var onOpenTask: () -> Void = {}
    var onOpenReadiness: () -> Void = {}
    var onOpenResearchReports: (() -> Void)? = nil
    var onOpenValidation: () -> Void = {}
    var loadValidationHistory: ((String) async throws -> [StoredValidationResponse])? = nil

    var outputFiles: [DiffApiFile] = []
    var onOpenOutputFile: (String?) -> Void = { _ in }
    var onOpenProof: (EvidenceSection) -> Void = { _ in }
    var loadOutputArtifacts: ((String) async throws -> [SessionFileEntry])?
    @State private var artifactList: (podID: String, files: [SessionFileEntry])?
    private var outputArtifacts: [SessionFileEntry] { artifactList?.podID == pod.id ? artifactList?.files ?? [] : [] }

    @State private var selectedPanel = OverviewPanel.summary
    @State private var overviewSheet: OverviewPanel?
    @State private var showingActions = false
    @State private var recoveryAfterActions = false
    @State private var reading: OverviewReading?
    @State private var completedValidation: StoredValidationResponse?
    @State private var reviewingQuestion = false
    @State private var reviewingOtherInput = false
    @State private var selectedOption: String?
    @State private var wantsImplementationHold = false
    @State private var reviewedImplementationHold: ImplementationHoldOffer?
    @State private var confirmedImplementationHold = false
    @State private var heldFacts: Set<String> = []

    private var holdChoice: ImplementationHoldChoice? {
        guard wantsImplementationHold, confirmedImplementationHold,
              let offer = reviewedImplementationHold, pod.implementationHoldOffer == offer,
              offer.decisionId == pod.escalationId else { return nil }
        let choice = ImplementationHoldChoice(offer: offer, factIds: Array(heldFacts))
        return choice.isValid ? choice : nil
    }

    private func resetImplementationHold() {
        wantsImplementationHold = false
        reviewedImplementationHold = nil
        confirmedImplementationHold = false
        heldFacts = []
    }
    @State private var customReply = false
    @State private var replySurface = DecisionReplySurface()
    private var replyContext: DecisionReplyContext {
        .init(handlerID: actions.decisionReply.contextID, podID: pod.id, decisionID: pod.escalationId, awaitingInput: pod.status == .awaitingInput)
    }
    private var replySnapshot: DecisionReplySnapshot {
        actions.decisionReply.snapshot(pod.id, pod.escalationId)
    }
    private var replyText: Binding<String> {
        Binding(get: { replySnapshot.text }, set: { text in
            if let decision = pod.escalationId { actions.decisionReply.edit(pod.id, decision, text) }
        })
    }
    private var replyNotice: some View {
        DecisionReplyNotice(snapshot: replySnapshot, surface: replySurface, unknown: pod.escalationId == nil) {
            replySurface.prepareTask(replyContext, actions: actions.decisionReply)
        }
    }
    @State private var infrastructureExpanded = false
    @State private var quality: PodQualitySignals? = nil
    @State private var startingPreviewFor: String?
    @State private var poller = PreviewPoller()
    @State private var parentFamilyModel = ParentFamilyModel()
    @State private var parentReviewSheet: ParentBundleTarget?

    private var parentFamilyScope: ParentFamilyScope? {
        ParentFamilyModel.scope(
            parent: pod.id,
            isWorkspace: pod.isWorkspace,
            connectionID: actions.parentFamilyConnectionID
        )
    }

    private var parentBundleTarget: ParentBundleTarget? {
        guard let target = parentFamilyModel.bundleTarget(for: parentFamilyScope),
              actions.parentBundle?.isCurrent(target.selection) == true else { return nil }
        return target
    }

    private var parentFamilyLoadKey: String? {
        ParentFamilyModel.loadKey(for: parentFamilyScope, status: pod.status)
    }

    var body: some View {
        Group {
            if redesign { monitorCanvas } else { legacyOverview }
        }
        .background(redesign ? DesktopTheme.surface : Color.clear)
        .onChange(of: pod.id) { _, _ in
            selectedPanel = .summary
            overviewSheet = nil
            showingActions = false
            recoveryAfterActions = false
            reading = nil
        }
        .sheet(item: $overviewSheet) { panel in
            monitorSheet(panel.rawValue) { monitorPanel(panel, wide: false, expanded: true) }
        }
        .sheet(isPresented: $showingActions, onDismiss: {
            if recoveryAfterActions {
                recoveryAfterActions = false
                onReviewRecovery?()
            }
        }) {
            runDetailsSheet
                .sheet(isPresented: $reviewingOtherInput) { monitorReplySheet($reviewingOtherInput) }
                .sheet(item: $parentReviewSheet) { parentBundleSheet($0) }
        }
        .onChange(of: runDetails.sections.isEmpty) { _, empty in
            if empty { showingActions = false }
        }
        .sheet(isPresented: $reviewingQuestion) { monitorReplySheet($reviewingQuestion) }
        .sheet(item: $reading) { item in
            monitorSheet(item.title) {
                VStack(alignment: .leading, spacing: 8) {
                    if let timestamp = item.timestamp {
                        Text(timestamp.formatted(date: .abbreviated, time: .standard))
                            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    Text(verbatim: item.text).textSelection(.enabled)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .task(id: validationHistoryKey) {
            guard redesign, let loadOutputArtifacts else { return }
            let id = pod.id
            guard let files = try? await loadOutputArtifacts(id), !Task.isCancelled else { return }
            let pivot = (pod.runningAt ?? pod.startedAt).timeIntervalSince1970 * 1000
            artifactList = (id, Array(files.filter { $0.modified >= pivot }.sorted { $0.modified > $1.modified }.prefix(2)))
        }
        .task(id: validationHistoryKey) {
            guard redesign, let loadValidationHistory else { return }
            let id = pod.id
            guard let history = try? await loadValidationHistory(id), !Task.isCancelled else { return }
            completedValidation = sortedValidationHistory(history).first { $0.podId == id }
        }
        .onChange(of: replyContext) { _, _ in
            reviewingQuestion = false
            reviewingOtherInput = false
            selectedOption = nil
            customReply = false
            resetImplementationHold()
        }
        .onChange(of: showsMonitorQuestion) { _, _ in
            reviewingQuestion = false
            reviewingOtherInput = false
        }
        .onChange(of: parentBundleTarget) { _, target in
            if parentReviewSheet != target { parentReviewSheet = nil }
        }
        .onAppear { prepareReplySurface(replyContext) }
        .onChange(of: replyContext) { _, context in prepareReplySurface(context) }
        .task(id: pod.id) { await fetchQuality() }
        .task(id: parentFamilyLoadKey) {
            guard let scope = parentFamilyScope else {
                parentFamilyModel.invalidate()
                return
            }
            await parentFamilyModel.observe(scope, using: actions.loadParentFamily)
        }
        .onAppear { startPollingIfNeeded() }
        .onDisappear {
            poller.stop()
            parentReviewSheet = nil
            parentFamilyModel.invalidate()
            replySurface.unmount()
        }
        .onChange(of: pod.status) { _, newStatus in
            poller.stopIfTerminal(status: newStatus)
            if !newStatus.isTerminal { startPollingIfNeeded() }
        }
        .onChange(of: pod.id) { _, _ in
            poller.stop()
            startPollingIfNeeded()
        }
    }

    private var legacyOverview: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                researchSection
                overviewStatusStrip
                OperatorDisposalControls(pod: pod, actions: actions)

                if [.failed, .reviewRequired, .killed].contains(pod.status) {
                    OverviewFailureReason(detail: pod.currentFailureDetail)
                    if pod.status == .failed {
                        FailureCloseoutControl(pod: pod, close: actions.closeFailure).id(pod.id)
                    }
                }

                readinessCompactCard

                parentFamilyCard

                if pod.worktreeCompromised {
                    WorktreeCompromisedBanner()
                }

                if pod.status == .awaitingInput, !pod.isFixDeliveryFailure {
                    let question = pod.escalationQuestion ?? "Agent needs input"
                    if pod.escalationType == "action_approval" {
                        actionApprovalCard(question)
                    } else {
                        escalationCard(question)
                    }
                }

                if pod.status == .reviewRequired {
                    reviewRequiredSection
                }

                if let phase = pod.phase {
                    progressSection(phase)
                }

                if !pendingMemories.isEmpty {
                    memorySuggestionsSection
                }

                overviewSnapshotGrid
                if showsAppPreview { compactPreviewCard }
                resourceCards
                if pod.commitCount > 0 || pod.status == .running || pod.status == .paused { commitSection }
                if let checks = pod.validationChecks { validationSummary(checks) }
                if pod.linkedSessionId != nil { chainSection }
                activityFeed
            }
            .padding(20)
        }
        .sheet(item: $parentReviewSheet) { parentBundleSheet($0) }
    }

    private var researchSection: some View { researchContent(compact: false) }

    @ViewBuilder private func researchContent(compact: Bool) -> some View {
        if pod.completionPolicy == "accept-findings" {
            let summary = pod.researchFindings?.summary.actualSummary ?? pod.taskSummary?.actualSummary
            VStack(alignment: .leading, spacing: 8) {
                Text(pod.status == .complete ? "Research result" : "Research findings").font(.headline)
                if compact, let summary, pod.status != .complete || summary.count > 200 {
                    DisclosureGroup("Read findings") {
                        Text(verbatim: summary).textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 6)
                    }
                } else {
                    Text(verbatim: summary ?? "Summary is not yet available.").textSelection(.enabled)
                }
                if pod.status == .complete, pod.researchFindings != nil, let onOpenResearchReports {
                    Button {
                        showingActions = false
                        onOpenResearchReports()
                    } label: {
                        Label("View research result", systemImage: "doc.text")
                    }.buttonStyle(.link).accessibilityIdentifier("view-research-result")
                }
                if pod.status == .researchReady {
                    if let onOpenResearchReports {
                        Button("Open reports") {
                            showingActions = false
                            onOpenResearchReports()
                        }
                    }
                    ResearchFindingsAcceptance(pod: pod, actions: actions)
                        .id(pod.researchFindings?.evidenceHash)
                }
                if let accepted = pod.researchFindings?.acceptance {
                    Text("Accepted by \(accepted.actor["displayName"]?.string ?? accepted.actor["userId"]?.string ?? "human") at \(accepted.acceptedAt)").font(.caption)
                }
            }
        }
    }

    @ViewBuilder private var parentFamilyCard: some View {
        if let family = parentFamilyModel.family(for: parentFamilyScope) {
            ParentFamilyCard(
                family: family,
                isStale: parentFamilyModel.isStale,
                isRefreshing: parentFamilyModel.isLoading,
                refresh: refreshParentFamily,
                openReview: parentBundleTarget.map { target in { parentReviewSheet = target } }
            )
        }
    }

    @ViewBuilder private func parentBundleSheet(_ target: ParentBundleTarget) -> some View {
        if let bundleActions = actions.parentBundle {
            let model = parentFamilyModel
            ParentBundleReviewSheet(target: target, actions: bundleActions) {
                model.bundleTarget(for: target.scope) == target
            }
            .id(target)
        }
    }

    private var hasInfrastructure: Bool {
        !pod.requireSidecars.isEmpty || !pod.sidecarContainerIds.isEmpty || !pod.testRunBranches.isEmpty
    }

    @ViewBuilder private var resourceCards: some View {
        if let artifactsPath = pod.artifactsPath, !artifactsPath.isEmpty {
            artifactsSection(artifactsPath)
        }
        if hasInfrastructure { infrastructureSection }
    }

    // MARK: - Overview summary

    private var overviewStatusStrip: some View {
        let accent = pod.desktopStatusColor(redesigned: redesign)
        return HStack(alignment: .top, spacing: 12) {
            Image(systemName: overviewStatusIcon)
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(accent)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 3) {
                Text(overviewStatusTitle)
                    .font(.callout.weight(.semibold))
                Text(overviewStatusSubtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Text(pod.isBudgetPaused ? pod.desktopStatusLabel : pod.status.label)
                .font(.system(.caption2, design: .monospaced).weight(.semibold))
                .foregroundStyle(accent)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(accent.opacity(0.12), in: Capsule())
        }
        .padding(14)
        .background(accent.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(accent.opacity(0.16), lineWidth: 1))
    }

    private var overviewStatusIcon: String {
        if pod.needsExecutionInspection || pod.isBudgetPaused { return "exclamationmark.triangle.fill" }
        return switch pod.status {
        case .failed: "xmark.seal.fill"
        case .reviewRequired, .awaitingInput: "exclamationmark.triangle.fill"
        case .complete: "checkmark.seal.fill"
        case .running, .validating, .provisioning, .merging, .mergePending, .handoff:
            "arrow.triangle.2.circlepath"
        default: "circle"
        }
    }

    private var overviewStatusTitle: String {
        if let title = pod.failureWarningTitle { return title }
        if let title = pod.failureOverviewTitle { return title }
        if pod.isBudgetPaused { return "Worker finished over the token limit" }
        switch pod.status {
        case .failed: return "Pod failed"
        case .reviewRequired: return "Human review required"
        case .awaitingInput: return pod.questionActivityCaption == nil ? "Agent needs input" : "Decision needed"
        case .complete: return "Pod complete"
        case .validating: return "Validation running"
        case .running: return "Agent running"
        default: return pod.status.label.capitalized
        }
    }

    private var overviewStatusSubtitle: String {
        if pod.needsExecutionInspection { return pod.executionRecoveryNote ?? "Execution state is unverified; inspect recovery before retrying." }
        if pod.worktreeCompromised {
            return "Recover the worktree before retrying or continuing this pod."
        }
        if pod.isFixDeliveryFailure {
            return pod.latestActivity ?? "Retry delivery to push the validated fix branch."
        }
        if let caption = pod.questionActivityCaption { return caption }
        if pod.isBudgetPaused { return "Approve a budget extension to start validation." }
        if [.failed, .reviewRequired, .killed].contains(pod.status) {
            return "See recorded reason and validation evidence below."
        }
        if let phase = pod.phase {
            return phase.description
        }
        return "\(pod.profileLabel) on \(pod.branch)"
    }

    @ViewBuilder private var profileSnapshotTile: some View {
        if redesign, let profile = pod.profileDisplay, profile.canOpen, let id = profile.id, let openProfile {
            Button { openProfile(id) } label: {
                snapshotTile(icon: "person.text.rectangle", label: "Profile", value: pod.profileLabel)
            }
            .buttonStyle(.plain)
            .help("Open profile · \(id)")
            .accessibilityIdentifier("pod-open-profile")
        } else {
            snapshotTile(icon: "person.text.rectangle", label: "Profile", value: pod.profileLabel)
                .help(pod.profileDisplay.map { "Profile \($0.state) · \($0.id ?? pod.profileName)" } ?? pod.profileName)
        }
    }

    private var overviewSnapshotGrid: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 8)], spacing: 8) {
            profileSnapshotTile
            snapshotTile(icon: "arrow.triangle.branch", label: "Branch", value: pod.branch)
            overviewActiveTime { snapshotTile(icon: "clock", label: "Active time", value: $0) }
            snapshotTile(icon: "dollarsign.circle", label: "Cost", value: String(format: "$%.3f", pod.costUsd))
            if let diff = pod.diffStats {
                snapshotTile(icon: "doc.text", label: "Diff", value: "\(diff.files) files, +\(diff.added)/-\(diff.removed)")
            }
            if let quality {
                snapshotTile(icon: "checkmark.seal", label: "Process", value: quality.score.map { "\($0)/100" } ?? quality.grade.capitalized)
            } else {
                snapshotTile(icon: "checkmark.seal", label: "Process", value: "—")
            }
        }
    }

    private var monitorCanvas: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showsMonitorQuestion {
                VStack(alignment: .leading, spacing: 8) {
                    monitorStatus
                    if let caption = pod.questionActivityCaption {
                        Text(caption).font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("monitor-question-activity")
                    }
                    Button {
                        prepareMonitorReply()
                        reviewingQuestion = true
                    } label: { Text("Review question & reply  →") }
                        .buttonStyle(MonitorActionStyle())
                        .accessibilityIdentifier("monitor-review-question")
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)
            }
            if let holds = pod.implementationHolds, !holds.isEmpty {
                DisclosureGroup("Owner implementation decisions") {
                    ForEach(holds, id: \.decisionId) { hold in
                        Text("Hold: \(hold.factIds.joined(separator: ", ")) · \(hold.actor.displayName ?? hold.actor.userId ?? "Owner") · Decision \(hold.decisionId). Check results are recorded separately in Readiness.")
                            .font(.caption).textSelection(.enabled)
                    }
                }.padding(.horizontal, 16).padding(.bottom, 8)
            }
            monitorPanels
        }.tint(DesktopTheme.accent)
    }

    private var monitorPanels: some View {
        GeometryReader { pane in
            let wide = OverviewPanel.isWide(pane.size.width)
            let panels = OverviewPanel.available(hasValidation: hasValidationDetail)
            if wide {
                ViewThatFits(in: .vertical) {
                    VStack(alignment: .leading, spacing: 0) {
                            monitorSummary(wide: true)
                            if !runDetails.sections.isEmpty { runDetailsCard.padding(.horizontal, 12) }
                            OverviewCardPairLayout(width: pane.size.width) {
                                monitorDetails(fillHeight: true)
                                    .overviewInsetBox(fillHeight: true)
                                monitorActivity(expanded: false)
                                    .overviewInsetBox(fillHeight: true)
                            }
                            .padding(.vertical, 4)
                            monitorFooter
                            if hasValidationDetail {
                                monitorPanel(.validation, wide: true)
                            }
                            // Optional output uses only leftover space, never the main layout's fit budget.
                            GeometryReader { _ in
                                ViewThatFits(in: .vertical) {
                                    VStack(spacing: 0) {
                                        outputShelf
                                        if events.count >= 2 {
                                            OverviewEventTimeline(events: events, open: onOpenLogs).overviewInsetBox()
                                        }
                                    }.fixedSize(horizontal: false, vertical: true)
                                    outputShelf.fixedSize(horizontal: false, vertical: true)
                                    Color.clear.frame(height: 0)
                                }
                            }.frame(minHeight: 0, idealHeight: 0)
                    }
                    .frame(maxHeight: .infinity, alignment: .top)
                    monitorCompact(panels, wide: true)
                }
            } else {
                monitorCompact(panels, wide: false)
            }
        }
    }

    private func monitorCompact(_ panels: [OverviewPanel], wide: Bool) -> some View {
        let panel = selectedPanel.resolved(in: panels)
        return OverviewFooterLayout {
            ViewThatFits(in: .vertical) {
                monitorPanel(panel, wide: wide)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Open \(panel.rawValue.lowercased())…") { overviewSheet = panel }
                    .padding(.horizontal, 16).padding(.vertical, 6)
                    .accessibilityIdentifier("overview-open-panel")
            }
            VStack(spacing: 0) {
                if !runDetails.sections.isEmpty {
                    runDetailsCard.padding(.horizontal, 16).padding(.vertical, 5)
                }
                monitorRule
                HStack(spacing: 10) {
                    Text("\(panel.rawValue) · \((panels.firstIndex(of: panel) ?? 0) + 1) of \(panels.count)")
                        .font(.system(size: 14, weight: .medium))
                        .accessibilityIdentifier("overview-panel-position")
                    Spacer(minLength: 0)
                    monitorPageButton("Previous", icon: "arrow.left", offset: -1, panel: panel, panels: panels)
                    monitorPageButton("Next", icon: "arrow.right", offset: 1, panel: panel, panels: panels)
                }.padding(.horizontal, 16).padding(.vertical, 6)
            }
        }
    }

    private func monitorPageButton(_ label: String, icon: String, offset: Int, panel: OverviewPanel, panels: [OverviewPanel]) -> some View {
        let destination = panel.neighbor(offset, in: panels)
        return Button {
            if let destination { selectedPanel = destination }
        } label: {
            Label(label, systemImage: icon).labelStyle(.iconOnly)
                .frame(minWidth: 18, minHeight: 22)
        }
        .buttonStyle(.bordered)
        .disabled(destination == nil)
        .help("\(label) overview panel")
        .accessibilityLabel("\(label) overview panel")
        .accessibilityIdentifier("overview-\(label.lowercased())")
    }

    @ViewBuilder private func monitorPanel(_ panel: OverviewPanel, wide: Bool, expanded: Bool = false) -> some View {
        switch panel {
        case .summary: monitorSummary(wide: wide, expanded: expanded)
        case .details:
            VStack(alignment: .leading, spacing: 6) {
                monitorDetails()
                monitorCaption(commitCaption)
            }.padding(.horizontal, wide ? 30 : 16).padding(.vertical, 14)
        case .activity:
            monitorActivity(expanded: expanded)
                .padding(.horizontal, wide ? 30 : 16).padding(.vertical, 14)
        case .validation: monitorValidation(wide: wide, expanded: expanded)
        }
    }

    private func monitorSummary(wide: Bool, expanded: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if showsMonitorQuestion {
                lastEvent.frame(maxWidth: .infinity, alignment: .trailing)
            } else if wide {
                HStack(spacing: 12) { monitorStatus; Spacer(minLength: 8); lastEvent }
            } else {
                monitorStatus
                lastEvent.frame(maxWidth: .infinity, alignment: .trailing)
            }
            OverviewMilestoneSlot(phase: pod.desktopMilestoneToken == nil ? nil : pod.phase, plan: pod.plan)
                .id(pod.id)
            let layout = wide ? AnyLayout(HStackLayout(alignment: .top, spacing: 12))
                : AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            layout {
                taskBriefInset(minHeight: wide ? 90 : 68, expanded: expanded)
                monitorInset("Latest change", latestChange, minHeight: wide ? 90 : 68, expanded: expanded)
            }
        }.padding(.horizontal, wide ? 30 : 16).padding(.vertical, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var monitorStatus: some View {
        let accent = pod.desktopStatusColor()
        return HStack(spacing: 12) {
            Text(pod.desktopStatusLabel)
                .font(.system(size: 12, weight: .semibold))
                .padding(.horizontal, 8).padding(.vertical, 4)
                .foregroundStyle(accent)
                .background(accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 5))
                .overlay { RoundedRectangle(cornerRadius: 5).strokeBorder(accent.opacity(0.35)) }
            Text(statusHeadline.isEmpty ? overviewStatusTitle : statusHeadline)
                .font(.system(size: 21, weight: .semibold)).tracking(-0.45)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var lastEvent: some View {
        Group {
            if let time = events.last?.timestamp {
                HStack(spacing: 4) {
                    Text("Last event")
                    Text(time, style: .relative)
                    Text("ago")
                }
            } else { Text("No events reported") }
        }.font(.system(size: 12, design: .monospaced)).foregroundStyle(.secondary)
    }

    private var latestChange: String {
        events.last { $0.type == .fileChange || $0.type == .taskSummary }?.summary
            ?? pod.taskSummary?.actualSummary
            ?? "No changes reported."
    }

    private func taskBriefInset(minHeight: CGFloat, expanded: Bool) -> some View {
        let brief = OverviewTaskBrief.text(task: pod.task, planSummary: pod.plan?.summary)
        return Button {
            overviewSheet = nil
            onOpenTask()
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    monitorCaption("TASK BRIEF")
                    Spacer(minLength: 8)
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(DesktopTheme.accent)
                        .accessibilityHidden(true)
                }
                Text(verbatim: brief).lineLimit(expanded ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .font(.system(size: 14))
            .padding(.horizontal, 12).padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .topLeading)
            .background(monitorInsetSurface)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Open Work → Task")
        .accessibilityLabel("Task brief: \(brief)")
        .accessibilityHint("Opens Work, Task")
        .accessibilityIdentifier("overview-task-brief")
    }

    private func monitorInset(_ title: String, _ text: String, minHeight: CGFloat, expanded: Bool) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            monitorCaption(title.uppercased())
            if expanded {
                Text(verbatim: text).textSelection(.enabled)
            } else {
                Button { reading = OverviewReading(title: title, text: text) } label: {
                    Text(verbatim: text).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }.buttonStyle(.plain).help("Read \(title.lowercased())")
                    .accessibilityIdentifier("overview-latest-change")
            }
        }
        .font(.system(size: 14))
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .topLeading)
        .background(monitorInsetSurface)
    }

    private var monitorInsetSurface: some View {
        RoundedRectangle(cornerRadius: 7).fill(DesktopTheme.choice.adaptive(\.text).opacity(0.028))
            .overlay { RoundedRectangle(cornerRadius: 7).strokeBorder(DesktopTheme.line) }
    }

    private var monitorRule: some View { DesktopTheme.line.frame(height: 1) }

    private func monitorCaption(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: 12, design: .monospaced)).foregroundStyle(.secondary)
    }

    private var statusHeadline: String {
        if let title = pod.failureWarningTitle { return title }
        if pod.needsExecutionInspection { return "Execution needs inspection" }
        switch pod.status {
        case .awaitingInput: return pod.escalationType == "action_approval" ? "Approval requested" : "Decision needed"
        case .validated: return "Checks complete"
        case .running: return pod.isWorkspace ? "Workspace active" : "Work in progress"
        case .validating: return "Running checks"
        case .failed, .reviewRequired: return "Run needs attention"
        case .queued: return "Waiting to start"
        case .complete, .killed: return "Run ended"
        default: return ""
        }
    }

    private func monitorActivity(expanded: Bool) -> some View {
        let rows = OverviewActivity.recentEvents(events)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text("Recent activity").font(.system(size: 16, weight: .semibold))
                Spacer(minLength: 8)
                if !rows.isEmpty {
                    Text("Newest first").font(.caption).foregroundStyle(.secondary)
                }
                OverviewDestination("View full logs", action: onOpenLogs)
            }
            if rows.isEmpty {
                Text("No activity yet").font(.system(size: 14)).foregroundStyle(.secondary)
            } else {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(rows) { event in
                            monitorRule
                            monitorActivityRow(event, now: context.date, expanded: expanded)
                        }
                    }
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func monitorActivityRow(_ event: AgentEvent, now: Date, expanded: Bool) -> some View {
        let text = [event.summary, event.detail].compactMap { $0 }.joined(separator: "\n\n")
        let timestamp = event.timestamp.formatted(date: .abbreviated, time: .standard)
        let age = OverviewActivity.age(since: event.timestamp, now: now)
        let row = HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: event.displayIcon)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(event.displayColor)
                .frame(width: 16)
                .accessibilityLabel(event.type.label)
            if expanded {
                Text(verbatim: text).textSelection(.enabled)
            } else {
                Text(verbatim: event.summary).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            monitorCaption(age)
                .fixedSize()
                .frame(minWidth: 30, alignment: .trailing)
                .accessibilityLabel("\(age) ago")
        }
        .font(.system(size: 14))
        .padding(.vertical, 7)
        .contentShape(Rectangle())

        return Group {
            if expanded {
                row
            } else {
                Button {
                    reading = OverviewReading(title: event.type.label, text: text, timestamp: event.timestamp)
                } label: { row }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the event and its exact timestamp")
                .accessibilityIdentifier("overview-event-\(event.id)")
            }
        }.help(timestamp)
    }

    private var validationHistoryKey: String {
        "\(redesign):\(pod.id):\(pod.status.rawValue):\(pod.attempts?.current ?? 0):\(pod.validationChecks != nil)"
    }

    private var lastCompleted: StoredValidationResponse? {
        completedValidation?.podId == pod.id ? completedValidation : nil
    }

    private var hasValidationDetail: Bool { lastCompleted != nil || pod.validationChecks != nil }

    private func monitorValidation(wide: Bool, expanded: Bool) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Validation detail").font(.system(size: 16, weight: .semibold))
                Spacer(minLength: 8)
                OverviewDestination("Open Validation", action: onOpenValidation)
            }
            let layout = wide ? AnyLayout(HStackLayout(alignment: .top, spacing: 28))
                : AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            layout {
                VStack(alignment: .leading, spacing: 8) {
                    monitorCaption(lastCompleted == nil ? "LAST REPORTED RESULTS" : "LAST COMPLETED ATTEMPT")
                    if let result = lastCompleted {
                        HStack(spacing: 8) {
                            Text("Attempt \(result.attempt)").font(.system(size: 16, weight: .semibold))
                            switch result.result.overall {
                            case "pass": monitorVerdict("Passed", color: DesktopTheme.success)
                            case "fail": monitorVerdict("Failed", color: DesktopTheme.statusColor(.failed))
                            default: monitorCaption(result.result.overall)
                            }
                        }
                        if let date = (try? Date(result.result.timestamp, strategy: .iso8601))
                            ?? (try? Date(result.result.timestamp, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) {
                            Text(date.formatted(date: .abbreviated, time: .standard))
                                .font(.system(size: 13)).foregroundStyle(.secondary)
                        } else { monitorCaption(result.result.timestamp) }
                    }
                    if let issue = pod.validationChecks?.correctionMessage, !issue.isEmpty {
                        if expanded {
                            Text(verbatim: issue).textSelection(.enabled)
                        } else {
                            Button("Read validation feedback…") {
                                reading = OverviewReading(title: "Validation feedback", text: issue)
                            }.buttonStyle(.link)
                        }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 0) {
                    monitorCaption("RECORDED CHECKS").padding(.bottom, 3)
                    ForEach(recordedChecks.filter { $0.status != nil }, id: \.name) { check in
                        HStack {
                            Text(check.name).font(.system(size: 14))
                            Spacer(minLength: 6)
                            monitorCaption(check.status ?? "")
                        }.padding(.vertical, 5)
                        monitorRule
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, wide ? 28 : 0)
                    .background(alignment: .leading) {
                        if wide { DesktopTheme.line.frame(width: 1) }
                    }
            }
        }.overviewInsetBox()
    }

    private var recordedChecks: [OverviewCheck] {
        if let result = lastCompleted?.result {
            return [
                .init("Setup", status: result.setup?.status), .init("Build", status: result.smoke.build.status),
                .init("Tests", status: result.test?.status), .init("Lint", status: result.lint?.status),
                .init("SAST", status: result.sast?.status), .init("Health", status: result.smoke.health.status),
                .init("Facts", status: result.factValidation?.status),
                .init("Dependency audit", passed: OverviewCheck.auditPassed(result.dependencyAudit, result.infrastructureFailure)),
                .init("Review", status: result.taskReview?.status)
            ]
        }
        guard let checks = pod.validationChecks else { return [] }
        return [
            .init("Setup", passed: checks.setup), .init("Build", passed: checks.build),
            .init("Tests", passed: checks.tests), .init("Lint", passed: checks.lint),
            .init("SAST", passed: checks.sast), .init("Smoke", passed: checks.smoke),
            .init("Facts", passed: checks.factValidation),
            .init("Dependency audit", passed: OverviewCheck.auditPassed(checks.dependencyAudit, checks.infrastructureFailure)),
            .init("Review", passed: checks.review)
        ]
    }

    private func monitorVerdict(_ text: String, color: Color) -> some View {
        Text(text).font(.system(size: 12, weight: .semibold)).foregroundStyle(color)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(color.opacity(0.4)) }
    }

    private var commitCaption: String {
        let elapsed = (pod.status.isTerminal ? pod.updatedAt : Date()).timeIntervalSince(pod.startedAt)
        let count = "\(pod.commitCount) commit\(pod.commitCount == 1 ? "" : "s")"
        guard elapsed > 0, pod.commitCount > 0 else { return count }
        return count + String(format: " · %.1f/hr", Double(pod.commitCount) * 3600 / elapsed)
    }

    private var proofShot: ScreenshotRef? {
        pod.validationChecks?.proofOfWorkScreenshots?.first ?? pod.validationChecks?.taskReviewScreenshots?.first
    }

    private var outputShelf: some View {
        HStack(alignment: .top, spacing: 0) {
            if !outputFiles.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack { Text("Changed files").font(.headline); Spacer(); OverviewDestination("Open Diff") { onOpenOutputFile(nil) } }
                    ForEach(Array(outputFiles.prefix(3)), id: \.path) { file in
                        Button { onOpenOutputFile(file.path) } label: {
                            HStack {
                                Image(systemName: "doc.text").foregroundStyle(.secondary)
                                Text(verbatim: file.path).lineLimit(1).truncationMode(.middle)
                                Spacer()
                                Text(file.status.capitalized).foregroundStyle(.secondary)
                                Image(systemName: "chevron.right").foregroundStyle(.secondary)
                            }.font(.system(size: 12, design: .monospaced)).contentShape(Rectangle())
                        }.buttonStyle(.plain).help("Open diff for \(file.path)")
                    }
                }.overviewInsetBox()
            }
            if let shot = proofShot {
                VStack(alignment: .leading, spacing: 8) {
                    HStack { Text("Captured evidence").font(.headline); Spacer(); OverviewDestination("Open Evidence") { onOpenProof(.screenshots) } }
                    ScreenshotThumbnail(ref: shot, allRefs: [shot], onOpen: { _ in onOpenProof(.screenshots) }, maxHeight: 84)
                }.overviewInsetBox()
            } else if !outputArtifacts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack { Text("Evidence files").font(.headline); Spacer(); OverviewDestination("Open Evidence") { onOpenProof(.artifacts) } }
                    ForEach(outputArtifacts) { file in
                        Button { onOpenProof(.artifacts) } label: {
                            Label(file.path, systemImage: "doc.text").font(.system(size: 12, design: .monospaced))
                                .lineLimit(1).truncationMode(.middle)
                        }.buttonStyle(.link).help("View artifacts · \(file.path)")
                    }
                }.overviewInsetBox()
            }
        }
    }

    private var monitorFooter: some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                Text("Commits").font(.system(size: 15, weight: .semibold))
                    .accessibilityIdentifier("overview-commits")
                HStack(spacing: 4) {
                    ForEach(0..<max(0, min(pod.commitCount, 12)), id: \.self) { _ in
                        Circle().fill(DesktopTheme.success).frame(width: 11, height: 11)
                    }
                }.accessibilityHidden(true)
                Spacer(minLength: 8)
                monitorCaption(commitCaption)
            }.overviewInsetBox()
        }
    }

    private var runDetails: OverviewRunDetails {
        .init(pod: pod, hasDirectQuestion: showsMonitorQuestion, hasRecoveryAction: onReviewRecovery != nil,
              hasFamily: parentFamilyModel.family(for: parentFamilyScope) != nil, hasMemory: !pendingMemories.isEmpty)
    }

    private var runDetailsCard: some View {
        Button { showingActions = true } label: {
            HStack(spacing: 11) {
                Image(systemName: "doc.text")
                    .font(.system(size: 16, weight: .medium)).foregroundStyle(DesktopTheme.accent)
                    .frame(width: 32, height: 32)
                    .background(DesktopTheme.accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 7))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Run details").font(.system(size: 15, weight: .semibold))
                    Text(verbatim: runDetails.subtitle).font(.callout).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 6)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                    .foregroundStyle(DesktopTheme.accent).accessibilityHidden(true)
            }
            .padding(9).contentShape(Rectangle())
        }
        .buttonStyle(OverviewCardStyle())
        .accessibilityLabel("Run details, \(runDetails.subtitle)")
        .accessibilityIdentifier("overview-actions")
    }

    private var runDetailsSheet: some View {
        let details = runDetails
        return OverviewRunDetailsSheet(podTitle: pod.briefTitle ?? pod.task, podID: pod.id, status: pod.status) {
            VStack(alignment: .leading, spacing: 14) {
                ForEach(details.sections, id: \.self) { runDetailsSection($0, details: details) }
            }
        }
    }

    @ViewBuilder private func runDetailsSection(_ section: OverviewRunDetails.Section, details: OverviewRunDetails) -> some View {
        switch section {
        case .failure: runDetailsFailure(details)
        case .input:
            let prompt = pod.escalationQuestion ?? "Agent needs input"
            if pod.escalationType == "action_approval" {
                actionApprovalCard(prompt)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text(prompt).textSelection(.enabled)
                    Button("Review and respond…") {
                        prepareMonitorReply()
                        reviewingOtherInput = true
                    }.buttonStyle(MonitorActionStyle())
                }.runDetailsBox()
            }
        case .readiness: runDetailsReadiness(details)
        case .research: researchContent(compact: true).runDetailsBox()
        case .family: parentFamilyCard
        case .memory: memorySuggestionsSection
        case .disposal: OperatorDisposalReceiptView(pod: pod, actions: actions)
        case .artifacts:
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Label("Artifacts", systemImage: "archivebox").font(.headline)
                    Spacer(minLength: 6)
                    Button("Open Evidence") {
                        showingActions = false
                        onOpenProof(.artifacts)
                    }.buttonStyle(.link).accessibilityIdentifier("overview-run-details-artifacts")
                }
                Text("Files stored with this run.").font(.callout).foregroundStyle(.secondary)
            }.runDetailsBox()
        case .infrastructure: infrastructureSection
        case .linkedRun: chainSection
        case .recordedReason:
            DisclosureGroup("Recorded reason") {
                if pod.currentFailureDetail?.reason == nil, let summary = pod.errorSummary {
                    Text(verbatim: summary).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 6)
                }
                OverviewFailureReason(detail: pod.currentFailureDetail)
            }
            .accessibilityIdentifier("overview-run-details-reason")
            .runDetailsBox()
        }
    }

    private func runDetailsFailure(_ details: OverviewRunDetails) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 6) {
                Text(details.canReviewRecovery ? "RECOVERY" : "RUN OUTCOME")
                    .font(.caption.monospaced()).foregroundStyle(.secondary)
                Text(overviewStatusTitle).font(.headline)
                if pod.needsExecutionInspection || pod.worktreeCompromised || pod.isFixDeliveryFailure {
                    Text(overviewStatusSubtitle).font(.callout).textSelection(.enabled)
                } else if let reason = pod.currentFailureDetail?.reason ?? pod.errorSummary {
                    Text(verbatim: OverviewRunDetails.reasonPreview(reason))
                        .font(.callout).foregroundStyle(.secondary).lineLimit(3)
                }
                if details.canReviewRecovery {
                    Button("Review recovery…") { recoveryAfterActions = true; showingActions = false }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("overview-run-details-recovery")
                }
            }.runDetailsBox()
            if pod.worktreeCompromised { WorktreeCompromisedBanner() }
            if pod.status == .failed {
                FailureCloseoutControl(pod: pod, close: actions.closeFailure).id(pod.id)
            }
        }
    }

    private func monitorSheet<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        OverviewContentSheet(title: title, content: content())
    }

    private func monitorDetails(fillHeight: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            Text("Details").font(.system(size: 16, weight: .semibold))
            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 0) {
                monitorDetailRow("Profile", fillHeight: fillHeight) {
                    if let profile = pod.profileDisplay, profile.canOpen, let id = profile.id, let openProfile {
                        Button { openProfile(id) } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 5) {
                                Text(verbatim: pod.profileLabel).fixedSize(horizontal: false, vertical: true)
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .accessibilityHidden(true)
                            }
                            .foregroundStyle(DesktopTheme.accent)
                        }
                        .buttonStyle(.plain)
                        .help("Open profile")
                        .accessibilityIdentifier("pod-open-profile")
                    } else {
                        Text(verbatim: pod.profileLabel)
                            .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
                monitorDetailRow("Branch", fillHeight: fillHeight) {
                    Text(verbatim: pod.branch).font(.system(size: 12, design: .monospaced))
                        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                monitorDetailRow("Diff", fillHeight: fillHeight) {
                    if let diff = pod.diffStats {
                        Text("\(diff.files) files · +\(diff.added) / −\(diff.removed)")
                            .monospacedDigit().textSelection(.enabled)
                    } else {
                        Text("Not reported").foregroundStyle(.secondary)
                    }
                }
                monitorDetailRow("Deviations", fillHeight: fillHeight) {
                    if let summary = pod.taskSummary {
                        let count = summary.deviationCount
                        if count > 0 {
                            Button(action: onOpenDeviations) {
                                Text(count.formatted())
                                    .font(.system(size: 12, weight: .semibold)).monospacedDigit()
                                    .frame(minWidth: 22)
                                    .padding(.horizontal, 4).padding(.vertical, 2)
                            }
                            .buttonStyle(.bordered).buttonBorderShape(.capsule)
                            .controlSize(.small).tint(DesktopTheme.accent)
                            .help("View deviations").accessibilityLabel("View \(count) deviations")
                        } else {
                            Text("0")
                        }
                    } else {
                        Text("Not reported").foregroundStyle(.secondary)
                    }
                }
            }
            .font(.system(size: 13))
            .frame(maxHeight: fillHeight ? .infinity : nil, alignment: .top)
            HStack(alignment: .top, spacing: 12) {
                overviewActiveTime { metric("Active time", $0).accessibilityIdentifier("overview-active-time") }
                metric("Cost", String(format: "$%.3f", pod.costUsd))
                metric("Process grade", quality?.grade.capitalized ?? "Not reported",
                       color: quality.map { $0.grade.lowercased() == "green" ? DesktopTheme.success : qualityColor($0.grade) } ?? .primary)
            }.padding(.horizontal, 12).frame(minHeight: 62)
                .background(monitorInsetSurface)
            if showsAppPreview {
                Button {
                    openPreview()
                } label: {
                    HStack(spacing: 12) {
                        Label(previewStarting ? "Starting preview…" : poller.status?.reachable == true ? "Open preview" : "Start preview", systemImage: "macwindow")
                            .font(.system(size: 14, weight: .medium)).foregroundStyle(DesktopTheme.accent)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        monitorCaption(previewDetail).lineLimit(1)
                        Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(DesktopTheme.accent)
                    }.padding(.horizontal, 12).frame(minHeight: 42).contentShape(Rectangle())
                }.buttonStyle(OverviewCardStyle())
                    .disabled(previewStarting)
                    .accessibilityIdentifier("overview-preview")
                    .help(previewDetail + (poller.status.map { " · \($0.restartCount) restarts" } ?? ""))
                    .accessibilityHint(previewDetail)
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func runDetailsReadiness(_ details: OverviewRunDetails) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(details.findings.isEmpty ? "Readiness" : "Readiness findings").font(.headline)
                Spacer(minLength: 6)
                Button("Open Readiness") {
                    showingActions = false
                    onOpenReadiness()
                }.buttonStyle(.link)
            }
            if pod.status == .reviewRequired { reviewRequiredSection }
            if details.hasReadinessDestination {
                Text(readinessCardLine).font(.callout).foregroundStyle(.secondary)
            }
            ForEach(details.findings.prefix(2)) { finding in
                Label {
                    Text(finding.title)
                } icon: {
                    Image(systemName: finding.area == .network ? "network" : "exclamationmark.triangle")
                        .foregroundStyle(finding.severity.color)
                }.font(.callout)
            }
            if details.findings.count > 2 {
                Text("+\(details.findings.count - 2) more in Readiness").font(.caption).foregroundStyle(.secondary)
            }
        }.runDetailsBox()
    }

    private var previewDetail: String {
        if poller.status == nil && poller.lastFetchError == nil { return "Status unavailable" }
        return compactPreviewSubtitle(running: poller.status?.running ?? false, reachable: poller.status?.reachable ?? false, urlString: poller.status?.previewUrl)
    }

    private func overviewActiveTime<Content: View>(_ content: @escaping (String) -> Content) -> some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            content(pod.desktopActiveDurationValue(at: context.date) ?? "Not recorded")
        }
        .help("Recorded time in running and validating states across attempts. Excludes provisioning, pauses, and waiting for input, approval, or merge.")
    }

    private func metric(_ label: String, _ value: String, color: Color = .primary) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.system(size: 15, weight: .semibold)).monospacedDigit().foregroundStyle(color)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func monitorDetailRow<Content: View>(
        _ label: String, fillHeight: Bool, @ViewBuilder content: () -> Content
    ) -> some View {
        monitorRule.gridCellUnsizedAxes(.horizontal)
        GridRow(alignment: .firstTextBaseline) {
            Text(label)
                .font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.vertical, 5)
                .accessibilityIdentifier("overview-detail-\(label.lowercased())")
            content()
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: .leading)
                .padding(.vertical, 5)
        }
    }

    private var showsMonitorQuestion: Bool {
        pod.status == .awaitingInput && !pod.isFixDeliveryFailure
            && (pod.escalationType == "ask_human" || (pod.escalationType == nil && pod.escalationQuestion != nil))
    }

    private func prepareMonitorReply() {
        selectedOption = nil
        resetImplementationHold()
        customReply = !replySnapshot.text.isEmpty || (pod.escalationOptions ?? []).isEmpty
    }

    private func monitorReplySheet(_ presented: Binding<Bool>) -> some View {
        VStack(spacing: 0) {
            ScrollView {
                monitorReplyContent
            }
            .scrollBounceBehavior(.basedOnSize)
            DesktopTheme.line.frame(height: 1)
            HStack {
                Spacer()
                Button("Cancel") { presented.wrappedValue = false }.buttonStyle(.plain).keyboardShortcut(.cancelAction)
                Button(wantsImplementationHold ? "Send reply & hold implementation" : "Send reply") {
                    guard !wantsImplementationHold || holdChoice != nil else { return }
                    guard replySurface.context == replyContext, replyContext.awaitingInput else { return }
                    if !customReply { guard let selectedOption, (pod.escalationOptions ?? []).contains(selectedOption) else { return } }
                    let context = replyContext
                    let lease = replySurface.lease
                    let interaction = DecisionReplyInteraction(context: context, actions: actions.decisionReply)
                    let task = interaction.submit(selected: customReply ? nil : selectedOption, hold: holdChoice)
                    let record = interaction.snapshot.recordID
                    Task {
                        if await task.value == .acknowledged,
                           replySurface.canDismiss(context, lease: lease, actions: actions.decisionReply, record: record) {
                            presented.wrappedValue = false
                        }
                    }
                }.buttonStyle(MonitorActionStyle())
                    .disabled(!replySnapshot.canSubmit || (wantsImplementationHold && holdChoice == nil) || (customReply ? replySnapshot.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty : selectedOption == nil))
            }.padding(.horizontal, 24).padding(.vertical, 14).background(DesktopTheme.line.opacity(0.18))
                .fixedSize(horizontal: false, vertical: true)
        }
            // A macOS sheet can size to the scroll view's narrower fitting width instead of its ideal width.
            .frame(width: 580)
            .frame(minHeight: 240, idealHeight: 480, maxHeight: 480)
            .foregroundStyle(DesktopTheme.choice.adaptive(\.text)).tint(DesktopTheme.accent)
            .background(DesktopTheme.surface).presentationBackground(DesktopTheme.surface)
    }

    private var monitorReplyContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("AWAITING INPUT   /   \(pod.id)")
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(DesktopTheme.statusColor(.awaitingInput))
            Markdown(pod.escalationQuestion ?? "Agent needs input")
                .markdownTheme(.autopod)
                .markdownTextStyle { FontSize(15) }
                .textSelection(.enabled)
            let options = pod.escalationOptions ?? []
            Text(options.isEmpty ? "Your reply" : "Choose a reply")
                .font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary)
            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                replyChoice(option, selected: !customReply && selectedOption == option) {
                    selectedOption = option; customReply = false
                }
            }
            if !options.isEmpty {
                replyChoice("Write a different reply…", selected: customReply) { customReply = true; selectedOption = nil }
            }
            if customReply || options.isEmpty {
                TextField("Your reply", text: replyText, axis: .vertical)
                    .textFieldStyle(.roundedBorder).disabled(!replySnapshot.canEdit)
            }
            if let offer = pod.implementationHoldOffer, offer.version == 1, offer.decisionId == pod.escalationId {
                Toggle("Hold implementation for this run", isOn: Binding(get: { wantsImplementationHold }, set: { enabled in
                    resetImplementationHold()
                    wantsImplementationHold = enabled
                    reviewedImplementationHold = enabled ? offer : nil
                }))
                    .accessibilityIdentifier("monitor-implementation-hold")
                    .disabled(!replySnapshot.canSubmit)
                if wantsImplementationHold && reviewedImplementationHold == offer {
                    Text("Choose required checks for the held scope and explain the limit in your reply. This does not interrupt an attached worker or change your answer. Checks are not waived and can fail. This run will not start another coding turn.")
                        .font(.caption).foregroundStyle(.secondary)
                    ForEach(offer.availableFactIds, id: \.self) { fact in
                        Toggle(fact, isOn: Binding(get: { heldFacts.contains(fact) }, set: { selected in
                            if selected { heldFacts.insert(fact) } else { heldFacts.remove(fact) }
                            confirmedImplementationHold = false
                        })).accessibilityIdentifier("monitor-hold-fact-\(fact)")
                    }
                    Toggle("I confirm this hold for the selected checks", isOn: $confirmedImplementationHold)
                        .accessibilityIdentifier("monitor-hold-confirm")
                        .disabled(heldFacts.isEmpty || !replySnapshot.canSubmit)
                } else if wantsImplementationHold {
                    Text("Hold target changed — turn the hold off and review the current scope before choosing it again.").font(.caption)
                }
            } else if wantsImplementationHold {
                Text("Hold target changed — refresh before submitting.").font(.caption)
            }
            replyNotice
        }.padding(20).frame(maxWidth: .infinity, alignment: .leading)
    }

    private func replyChoice(_ text: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                Text(verbatim: text).font(.system(size: 14)).fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                Spacer(minLength: 0)
            }.padding(.horizontal, 12).padding(.vertical, 9)
                .background(selected ? DesktopTheme.statusColor(.awaitingInput).opacity(0.12) : DesktopTheme.surface, in: RoundedRectangle(cornerRadius: 7))
                .overlay { RoundedRectangle(cornerRadius: 7).strokeBorder(selected ? DesktopTheme.statusColor(.awaitingInput) : DesktopTheme.line) }
                .contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(!replySnapshot.canEdit)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var readinessCompactCard: some View {
        HStack(spacing: 10) {
            Image(systemName: "checkmark.shield")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(readinessCardStatus.color)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                Text(readinessCardLine)
                    .font(.callout.weight(.semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Text(readinessCardSubtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            Spacer(minLength: 8)
            Button("Open Readiness") {
                onOpenReadiness()
            }
            .controlSize(.small)
        }
        .padding(12)
        .background(readinessCardStatus.color.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(readinessCardStatus.color.opacity(0.16), lineWidth: 1))
    }

    private var readinessCardStatus: ReadinessStatus {
        pod.readinessApprovalStatus(seriesReadiness: seriesReadiness) ?? .notAvailable
    }

    private var readinessCardLine: String {
        if let hold = pod.readinessReview, hold.status == .notAvailable {
            return "Readiness: \(hold.status.label) - \(hold.summary)"
        }
        if let seriesReadiness {
            return "Series Readiness: \(seriesReadiness.status.label) - \(seriesReadiness.summary)"
        }
        guard let readiness = pod.readinessReview else {
            return "Readiness: pending/unavailable"
        }
        return "Readiness: \(readiness.status.label) - \(readiness.summary)"
    }

    private var readinessCardSubtitle: String {
        if readinessCardStatus == .notAvailable,
           pod.readinessReview?.status == .notAvailable || seriesReadiness?.status == .notAvailable {
            return "Approval is unavailable for this readiness review"
        }
        if let seriesReadiness {
            let count = seriesReadiness.findings.filter { $0.severity != .info }.count
            if count == 0 { return "All member pods are ready" }
            return "\(count) finding\(count == 1 ? "" : "s") across member pods"
        }
        guard let readiness = pod.readinessReview else {
            return "Readiness pending validation"
        }
        let nonInfoFindings = readiness.findings.filter { $0.severity != .info }.count
        if nonInfoFindings == 0 {
            return "No findings need a human decision"
        }
        return "\(nonInfoFindings) finding\(nonInfoFindings == 1 ? "" : "s") before approval"
    }

    private func snapshotTile(icon: String, label: String, value: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .frame(width: 16)
            VStack(alignment: .leading, spacing: 1) {
                Text(label)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                Text(value)
                    .font(.system(.caption, design: label == "Branch" ? .monospaced : .default).weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    // MARK: - Parent-managed family

    private func refreshParentFamily() {
        guard let scope = parentFamilyScope else { return }
        Task {
            await parentFamilyModel.load(
                parent: scope.parent,
                connectionID: scope.connectionID,
                using: actions.loadParentFamily
            )
        }
    }

    // MARK: - Quality

    private func fetchQuality() async {
        guard let loadQuality else { return }
        do {
            quality = try await loadQuality(pod.id)
        } catch {
            quality = nil
        }
    }

    // MARK: - Preview polling

    private var previewStarting: Bool { startingPreviewFor == pod.id }

    private func openPreview() {
        let id = pod.id
        guard startingPreviewFor != id else { return }
        startingPreviewFor = id
        Task {
            await actions.openLiveApp(id)
            if startingPreviewFor == id { startingPreviewFor = nil }
        }
    }

    private var showsAppPreview: Bool {
        pod.hasWebUi && !(pod.completionPolicy == "accept-findings" && pod.status == .complete)
    }

    private var shouldPollPreview: Bool {
        guard showsAppPreview, loadPreviewStatus != nil else { return false }
        switch pod.status {
        case .running, .validating, .validated, .awaitingInput, .paused: return true
        default: return false
        }
    }

    private func startPollingIfNeeded() {
        guard shouldPollPreview, let load = loadPreviewStatus else { return }
        poller.start(podId: pod.id, load: load)
    }

    // MARK: - Preview card

    private var compactPreviewCard: some View {
        let running = poller.status?.running ?? false
        let reachable = poller.status?.reachable ?? false
        let restartCount = poller.status?.restartCount ?? 0
        let urlString = poller.status?.previewUrl
        let accentColor: Color = running && reachable ? .green
            : running && !reachable ? .orange
            : .secondary

        return HStack(spacing: 10) {
            Image(systemName: running && reachable ? "play.circle.fill" : "play.rectangle")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(accentColor)
                .frame(width: 20)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text("Preview")
                        .font(.caption.weight(.semibold))
                    if restartCount > 0 {
                        Text("\(restartCount) restart\(restartCount == 1 ? "" : "s")")
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(.orange)
                    }
                }
                Text(compactPreviewSubtitle(running: running, reachable: reachable, urlString: urlString))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 8)

            if let urlString {
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(urlString, forType: .string)
                } label: {
                    Image(systemName: "doc.on.doc")
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .help("Copy preview URL")
            }

            Button {
                openPreview()
            } label: {
                Label(previewStarting ? "Starting…" : "Open", systemImage: "play.fill")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .tint(running && reachable ? .green : nil)
        }
        .padding(12)
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(accentColor.opacity(0.16), lineWidth: 1))
    }

    private func compactPreviewSubtitle(running: Bool, reachable: Bool, urlString: String?) -> String {
        if previewStarting { return "Waiting for the app to become ready" }
        if let error = poller.lastFetchError { return "Status check failed: \(error)" }
        if let error = poller.status?.lastError, !reachable { return error }
        if let urlString { return urlString }
        if running && !reachable { return "Server is starting or respawning" }
        if running { return "Preview server running" }
        return "No preview active"
    }

    private var previewCard: some View {
        let running = poller.status?.running ?? false
        let reachable = poller.status?.reachable ?? false
        let restartCount = poller.status?.restartCount ?? 0
        let urlString = poller.status?.previewUrl

        let accentColor: Color = running && reachable ? .green
            : running && !reachable ? .orange
            : Color(nsColor: .separatorColor)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "play.rectangle.fill")
                    .foregroundStyle(running && reachable ? .green : running ? .orange : .secondary)
                    .font(.system(size: 12))
                Text("Preview")
                    .font(.system(.subheadline).weight(.semibold))
                Spacer()
                if restartCount > 0 || (running && !reachable) {
                    Text("restarts: \(restartCount)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }

            if let fetchError = poller.lastFetchError {
                Label("Status check failed: \(fetchError)", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.yellow)
                    .lineLimit(2)
            } else if running && !reachable {
                Label("Server unreachable, supervisor respawning", systemImage: "arrow.triangle.2.circlepath")
                    .font(.caption)
                    .foregroundStyle(.orange)
            } else if !running {
                Text("No preview active")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let urlString {
                HStack(spacing: 6) {
                    Text(urlString)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer()
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(urlString, forType: .string)
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 11))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .help("Copy to clipboard")
                }
            }

            Button {
                openPreview()
            } label: {
                Label(previewStarting ? "Starting preview…" : "Open live app", systemImage: "play.fill")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(.green)
            .controlSize(.small)
        }
        .padding(14)
        .background(
            running && reachable ? Color.green.opacity(0.05) :
            running && !reachable ? Color.orange.opacity(0.05) :
            Color(nsColor: .controlBackgroundColor)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(accentColor.opacity(0.2), lineWidth: 1)
        )
    }

    // MARK: - Escalation

    private func escalationCard(_ question: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left.and.exclamationmark.bubble.right.fill")
                    .foregroundStyle(.orange)
                Text("Agent needs input")
                    .font(.system(.subheadline).weight(.semibold))
            }

            Markdown(question)
                .markdownTheme(.autopod)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

            if let options = pod.escalationOptions, !options.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(options, id: \.self) { option in
                        DecisionOptionButton(option: option) { sendReply(option) }
                            .disabled(!replySnapshot.canSubmit)
                            .accessibilityIdentifier("decision-overview-option-\(option)")
                    }
                }

                Divider()

                HStack(spacing: 4) {
                    Image(systemName: "pencil")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text("Or type a custom reply:")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField("Type your reply...", text: replyText, axis: .vertical)
                    .lineLimit(1...8)
                    .disabled(!replySnapshot.canEdit)
                    .textFieldStyle(.plain)
                    .padding(8)
                    .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .onSubmit { sendReply() }

                Button {
                    sendReply()
                } label: {
                    Image(systemName: "paperplane.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(.orange)
                .disabled(!replySnapshot.canSubmit || replySnapshot.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            replyNotice
        }
        .padding(14)
        .background(Color.orange.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.orange.opacity(0.2), lineWidth: 1)
        )
    }

    // MARK: - Action approval

    private func actionApprovalCard(_ question: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "shield.checkered")
                    .foregroundStyle(.purple)
                Text("Action requires approval")
                    .font(.system(.subheadline).weight(.semibold))
            }

            Markdown(question)
                .markdownTheme(.autopod)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                Button {
                    sendReply("approved")
                } label: {
                    Label("Approve", systemImage: "checkmark.circle.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(.green)
                .accessibilityIdentifier("decision-overview-approve")

                Button {
                    sendReply("rejected")
                } label: {
                    Label("Reject", systemImage: "xmark.circle.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .accessibilityIdentifier("decision-overview-reject")
            }
            .disabled(!replySnapshot.canSubmit)
            replyNotice
        }
        .padding(14)
        .background(Color.purple.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.purple.opacity(0.2), lineWidth: 1)
        )
    }

    // MARK: - Progress

    @ViewBuilder
    private func progressSection(_ phase: PhaseProgress) -> some View {
        if redesign { ReportedMilestoneView(phase: phase) }
        else { AgentPhaseProgressView(phase: phase, variant: .compact) }
    }

    // MARK: - Memory suggestions

    private var memorySuggestionsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "brain")
                    .foregroundStyle(.purple)
                Text("Memory Suggestions")
                    .font(.system(.subheadline).weight(.semibold))
                Text("\(pendingMemories.count)")
                    .font(.caption2)
                    .foregroundStyle(.purple)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(.purple.opacity(0.1), in: Capsule())
            }
            ForEach(pendingMemories) { entry in
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 4) {
                        Text(entry.path)
                            .font(.system(.caption, design: .monospaced).weight(.medium))
                        Spacer()
                        Text(entry.scope.label)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(.quaternary, in: Capsule())
                    }
                    Text(entry.content.prefix(120) + (entry.content.count > 120 ? "…" : ""))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                    HStack(spacing: 8) {
                        Button { onApproveMemory(entry.id) } label: {
                            Label("Approve", systemImage: "checkmark")
                                .font(.caption)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                        .tint(.green)
                        Button { onRejectMemory(entry.id) } label: {
                            Label("Reject", systemImage: "xmark")
                                .font(.caption)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .tint(.red)
                    }
                }
                .padding(10)
                .background(Color.purple.opacity(0.05))
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.purple.opacity(0.1), lineWidth: 1))
            }
        }
        .padding(14)
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    // MARK: - Profile metadata

    private var profileMetadataRow: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "person.text.rectangle")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .frame(width: 14)
                Text("Profile")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(width: 42, alignment: .leading)
                Text(pod.profileLabel)
                    .font(.system(.caption, design: .monospaced).weight(.medium))
                    .foregroundStyle(.primary)
                if let version = pod.profileSnapshot?.version {
                    Text("v\(version)")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(.quaternary, in: Capsule())
                }
                Spacer()
            }
            .padding(.vertical, 7)

            Divider()

            HStack(spacing: 8) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .frame(width: 14)
                Text("Branch")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(width: 42, alignment: .leading)
                Text(pod.branch)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(.vertical, 7)
        }
        .padding(.horizontal, 12)
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    // MARK: - Artifacts

    private func artifactsSection(_ artifactsPath: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "archivebox.fill")
                    .foregroundStyle(.blue)
                Text("Artifacts")
                    .font(.system(.subheadline).weight(.semibold))
                Spacer()
                Button {
                    let url = URL(fileURLWithPath: artifactsPath)
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                } label: {
                    Label("Reveal in Finder", systemImage: "folder")
                        .font(.caption)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            Text(artifactsPath)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(.secondary)
                .lineLimit(redesign ? nil : 1)
                .truncationMode(.middle)
                .textSelection(.enabled)
        }
        .padding(14)
        .background(Color.blue.opacity(0.05))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.blue.opacity(0.15), lineWidth: 1)
        )
    }

    // MARK: - Infrastructure (sidecars + test-pipeline branches)

    private var infrastructureSection: some View {
        DisclosureGroup(isExpanded: $infrastructureExpanded) {
            VStack(alignment: .leading, spacing: 10) {
                if !pod.requireSidecars.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Sidecars requested")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        HStack(spacing: 6) {
                            ForEach(pod.requireSidecars, id: \.self) { name in
                                Text(name)
                                    .font(.system(.caption, design: .monospaced))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Color.purple.opacity(0.12))
                                    .clipShape(Capsule())
                            }
                        }
                    }
                }

                if !pod.sidecarContainerIds.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Running containers")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        ForEach(pod.sidecarContainerIds.sorted(by: { $0.key < $1.key }), id: \.key) { name, id in
                            HStack(spacing: 6) {
                                Text(name)
                                    .font(.caption.weight(.medium))
                                    .frame(width: 70, alignment: .leading)
                                Text(String(id.prefix(12)))
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                            }
                        }
                    }
                }

                if !pod.testRunBranches.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Active test-run branches")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        ForEach(pod.testRunBranches, id: \.self) { branch in
                            Text(branch)
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .textSelection(.enabled)
                        }
                    }
                }
            }
            .padding(.top, 8)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "cube.box.fill")
                    .foregroundStyle(.purple)
                    .font(.system(size: 12))
                Text("Infrastructure")
                    .font(.system(.subheadline).weight(.semibold))
            }
        }
        .padding(14)
        .background(Color.purple.opacity(0.05))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.purple.opacity(0.15), lineWidth: 1)
        )
    }

    // MARK: - Metrics

    private var metricsCard: some View {
        let hasCostData = pod.inputTokens > 0 || pod.outputTokens > 0 || pod.costUsd > 0
            || pod.status == .running || pod.status == .paused
        let toolCallCount = events.filter { $0.type == .toolUse }.count

        return HStack(alignment: .top, spacing: 0) {
            // Effort column
            VStack(alignment: .leading, spacing: 8) {
                Text("EFFORT")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.tertiary)
                    .tracking(0.5)

                overviewActiveTime { metricRow(icon: "clock", value: $0, label: "Active time") }

                if let diff = pod.diffStats {
                    metricRow(icon: "doc.text", value: "\(diff.files)", label: "Files")
                    metricRow(icon: "plus", value: "+\(diff.added)", label: "Lines added", color: .green)
                    metricRow(icon: "minus", value: "\(diff.removed)", label: "Lines removed", color: .red)
                }

                metricRow(icon: "wrench", value: "\(toolCallCount)", label: "Tool calls")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)

            Divider()

            // Cost column
            VStack(alignment: .leading, spacing: 8) {
                Text("COST")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.tertiary)
                    .tracking(0.5)

                if hasCostData {
                    let costKnown = pod.costUsd > 0
                    let costInProgress = pod.status == .running || pod.status == .paused
                    let costDisplay = (!costKnown && costInProgress) ? "—" : String(format: "$%.3f", pod.costUsd)

                    metricRow(icon: "arrow.up.circle",
                              value: formatTokens(pod.inputTokens),
                              label: "Tokens in",
                              color: pod.inputTokens > 0 ? .primary : .secondary)
                    metricRow(icon: "arrow.down.circle",
                              value: formatTokens(pod.outputTokens),
                              label: "Tokens out",
                              color: pod.outputTokens > 0 ? .primary : .secondary)
                    metricRow(icon: "dollarsign.circle",
                              value: costDisplay,
                              label: "Cost",
                              color: costKnown ? .primary : .secondary)
                } else {
                    Text("No token data yet")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                        .padding(.top, 2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)

            Divider()

            // Quality column
            VStack(alignment: .leading, spacing: 8) {
                Text("QUALITY")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.tertiary)
                    .tracking(0.5)

                if let signals = quality {
                    let scoreDisplay = signals.score.map { "\($0)/100" } ?? "—"
                    metricRow(icon: "checkmark.seal",
                              value: scoreDisplay,
                              label: "Score",
                              color: signals.score == nil ? .secondary : qualityColor(signals.grade))

                    let readEditDisplay = signals.readEditRatio
                        .map { String(format: "%.1f", $0) } ?? "—"
                    metricRow(icon: "doc.text.magnifyingglass",
                              value: readEditDisplay,
                              label: "Read / Edit")

                    metricRow(icon: "eye.slash",
                              value: signals.editsWithoutPriorRead.map(String.init) ?? "—",
                              label: "Blind edits")
                    metricRow(icon: "arrow.triangle.2.circlepath",
                              value: "\(signals.editChurnCount)",
                              label: "Churn")
                    metricRow(icon: "hand.raised",
                              value: "\(signals.userInterrupts)",
                              label: "Interrupts")
                } else {
                    Text("No process data yet")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                        .padding(.top, 2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
        }
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func qualityColor(_ grade: String) -> Color {
        switch grade.lowercased() {
        case "green": return .green
        case "yellow": return .yellow
        case "red": return .red
        default: return .secondary
        }
    }

    private func formatTokens(_ count: Int) -> String {
        if count >= 1_000_000 { return String(format: "%.1fM", Double(count) / 1_000_000) }
        if count >= 1_000 { return "\(count / 1_000)K" }
        return "\(count)"
    }

    private func metricRow(icon: String, value: String, label: String, color: Color = .primary) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 11))
                .foregroundStyle(.tertiary)
                .frame(width: 16)
            VStack(alignment: .leading, spacing: 0) {
                Text(value)
                    .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(color)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Text(label)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
            }
        }
    }

    // MARK: - Commits

    private var commitSection: some View {
        let elapsed = Date().timeIntervalSince(pod.startedAt)
        let elapsedMins = elapsed / 60
        let pace: String? = elapsedMins > 0 && pod.commitCount > 0
            ? String(format: "%.1f/hr", Double(pod.commitCount) / elapsedMins * 60)
            : nil
        let isStale = elapsedMins >= 30 && pod.commitCount == 0
            && (pod.status == .running || pod.status == .paused)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.triangle.branch")
                    .foregroundStyle(isStale ? .yellow : .secondary)
                Text("Commits")
                    .font(.system(.subheadline).weight(.semibold))
                Spacer()
                if let pace {
                    Text(pace)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }

            // Dot timeline — up to 12 dots
            let maxDots = 12
            let filled = min(pod.commitCount, maxDots)
            HStack(spacing: 3) {
                ForEach(0..<maxDots, id: \.self) { i in
                    Circle()
                        .fill(i < filled ? Color.green : Color(nsColor: .separatorColor))
                        .frame(width: 8, height: 8)
                }
                if pod.commitCount > maxDots {
                    Text("+\(pod.commitCount - maxDots)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Text("\(pod.commitCount) commit\(pod.commitCount == 1 ? "" : "s")")
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(pod.commitCount > 0 ? .primary : .secondary)
            }

            if isStale {
                Label("No commits yet — agent may be stuck", systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(.yellow)
            }
        }
        .padding(14)
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(isStale ? Color.yellow.opacity(0.3) : Color.clear, lineWidth: 1)
        )
    }

    // MARK: - Validation summary

    private func validationSummary(_ checks: ValidationChecks) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.seal")
                    .foregroundStyle(.secondary)
                Text("Validation")
                    .font(.system(.subheadline).weight(.semibold))
            }
            HStack(spacing: 8) {
                validationChip("Smoke Tests", status: checks.smoke, icon: "flame")
                validationChip("Test Suite", status: checks.tests, icon: "testtube.2")
                validationChip("Code Review", status: checks.review, icon: "eye")
                Spacer()
            }
        }
        .padding(14)
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func validationChip(_ label: String, status: Bool?, icon: String) -> some View {
        let color: Color = switch status {
        case .some(true): .green
        case .some(false): .red
        case .none: Color.secondary
        }
        let iconName: String = switch status {
        case .some(true): "checkmark.circle.fill"
        case .some(false): "xmark.circle.fill"
        case .none: "minus.circle"
        }
        return HStack(spacing: 5) {
            Image(systemName: iconName)
                .font(.system(size: 11))
                .foregroundStyle(color)
            Text(label)
                .font(.caption)
                .foregroundStyle(color)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(color.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    // MARK: - Review

    private var reviewRequiredSection: some View {
        let accentColor: Color = .orange
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(accentColor)
                Text("Review Required")
                    .font(.system(.subheadline).weight(.semibold))
            }
            Text(reviewRequiredExplanation(for: pod.validationChecks, attempts: pod.attempts))
                .font(.callout)
                .foregroundStyle(.secondary)
            if let a = pod.attempts {
                Text(validationAttemptLabel(a))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(accentColor.opacity(0.05))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(accentColor.opacity(0.15), lineWidth: 1)
        )
    }

    // MARK: - Pod chain

    private var chainSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "link")
                    .foregroundStyle(.purple)
                Text("Pod Chain")
                    .font(.system(.subheadline).weight(.semibold))
            }

            if let linked = pod.linkedSessionId {
                VStack(alignment: .leading, spacing: 0) {
                    if pod.isWorkspace {
                        // This workspace fixes a worker
                        chainNode(
                            id: linked,
                            label: "Worker",
                            detail: "failed — this workspace provides fixes",
                            icon: "gearshape",
                            color: .red,
                            isCurrent: false
                        )
                        chainConnector()
                        chainNode(
                            id: pod.id,
                            label: "Fix (workspace)",
                            detail: pod.status.label,
                            icon: "wrench.and.screwdriver",
                            color: .blue,
                            isCurrent: true
                        )
                        chainConnector()
                        chainNode(
                            id: nil,
                            label: "Revalidation",
                            detail: "triggers on push or workspace exit",
                            icon: "checkmark.arrow.trianglehead.counterclockwise",
                            color: .secondary,
                            isCurrent: false
                        )
                    } else {
                        // This worker was spawned from a workspace
                        chainNode(
                            id: linked,
                            label: "Workspace",
                            detail: "planning / preparation",
                            icon: "terminal",
                            color: .secondary,
                            isCurrent: false
                        )
                        chainConnector()
                        chainNode(
                            id: pod.id,
                            label: "Worker",
                            detail: pod.status.label,
                            icon: "gearshape",
                            color: pod.status.color,
                            isCurrent: true
                        )
                    }
                }
                .padding(10)
                .background(redesign ? DesktopTheme.canvas : Color(nsColor: .controlBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
        }
    }

    private func chainNode(
        id: String?,
        label: String,
        detail: String,
        icon: String,
        color: Color,
        isCurrent: Bool
    ) -> some View {
        HStack(spacing: 8) {
            ZStack {
                Circle()
                    .fill(isCurrent ? color.opacity(0.2) : color.opacity(0.1))
                    .frame(width: 22, height: 22)
                Image(systemName: icon)
                    .font(.system(size: 10))
                    .foregroundStyle(color)
            }
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    if let id {
                        Text(id)
                            .font(.system(.caption, design: .monospaced).weight(.semibold))
                    }
                    Text(label)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.vertical, 4)
    }

    private func chainConnector() -> some View {
        HStack {
            Rectangle()
                .fill(Color.secondary.opacity(0.3))
                .frame(width: 1, height: 16)
                .padding(.leading, 10)
            Spacer()
        }
    }

    // MARK: - Activity feed

    private var activityFeed: some View {
        ActivityFeedList(events: events, maxCount: 6)
    }

    // MARK: - Reply

    private func prepareReplySurface(_ context: DecisionReplyContext) {
        replySurface.mount(context)
        if pod.status == .awaitingInput, !pod.isFixDeliveryFailure {
            replySurface.prepareTask(context, actions: actions.decisionReply)
        }
    }

    private func sendReply(_ selectedAnswer: String? = nil) {
        guard let decision = pod.escalationId, replySnapshot.canSubmit else { return }
        if let selectedAnswer { actions.decisionReply.edit(pod.id, decision, selectedAnswer) }
        _ = actions.decisionReply.submit(pod.id, decision)
    }
}

private extension View {
    func runDetailsBox() -> some View {
        padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DesktopTheme.canvas.opacity(0.55), in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(DesktopTheme.line).allowsHitTesting(false) }
    }
}

private struct OverviewCardStyle: ButtonStyle {
    @State private var hovering = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(DesktopTheme.accent.opacity(configuration.isPressed ? 0.18 : hovering ? 0.12 : 0.05), in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(DesktopTheme.accent.opacity(hovering ? 0.65 : 0.28)) }
            .onHover { hovering = $0 }
    }
}

private struct MonitorActionStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.colorScheme) private var scheme
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size: 14, weight: .semibold))
            .padding(.horizontal, 14).padding(.vertical, 8)
            .foregroundStyle(enabled ? (scheme == .dark ? Color.black.opacity(0.84) : Color.white) : DesktopTheme.choice.adaptive(\.secondary))
            .background(enabled ? DesktopTheme.statusColor(.awaitingInput) : DesktopTheme.line, in: RoundedRectangle(cornerRadius: 7))
            .opacity(configuration.isPressed ? 0.8 : 1)
    }
}

// MARK: - Previews

#Preview("Overview — running") {
    OverviewTab(pod: MockData.running, events: MockEvents.running)
        .frame(width: 550, height: 600)
}

#Preview("Overview — awaiting input") {
    OverviewTab(pod: MockData.awaitingInput, events: MockEvents.awaitingInput)
        .frame(width: 550, height: 500)
}

#Preview("Overview — validated") {
    OverviewTab(pod: MockData.validated, events: MockEvents.running)
        .frame(width: 550, height: 500)
}

#Preview("Overview — failed") {
    OverviewTab(pod: MockData.failed, events: MockEvents.failed)
        .frame(width: 550, height: 500)
}

#Preview("Overview — worker with ACs") {
    OverviewTab(pod: MockData.workerFromWorkspace, events: MockEvents.running)
        .frame(width: 550, height: 600)
}

#Preview("Overview — running with web UI (Running state)") {
    OverviewTab(
        pod: MockData.runningWithWebUi,
        events: MockEvents.running,
        loadPreviewStatus: { _ in
            PreviewStatus(running: true, reachable: true, restartCount: 0, lastError: nil, previewUrl: "http://127.0.0.1:17668")
        }
    )
    .frame(width: 550, height: 650)
}

#Preview("Overview — restarting web UI (Restarting state, amber)") {
    OverviewTab(
        pod: MockData.restartingWithWebUi,
        events: MockEvents.running,
        loadPreviewStatus: { _ in
            PreviewStatus(running: true, reachable: false, restartCount: 2, lastError: nil, previewUrl: "http://127.0.0.1:17668")
        }
    )
    .frame(width: 550, height: 650)
}

#Preview("Overview — stopped web UI (Stopped state, muted)") {
    OverviewTab(
        pod: MockData.stoppedWithWebUi,
        events: MockEvents.running,
        loadPreviewStatus: { _ in
            PreviewStatus(running: false, reachable: false, restartCount: 0, lastError: nil, previewUrl: nil)
        }
    )
    .frame(width: 550, height: 650)
}

#Preview("Overview — running, no web UI (card hidden)") {
    OverviewTab(pod: MockData.running, events: MockEvents.running)
        .frame(width: 550, height: 600)
}
