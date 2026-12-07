import SwiftUI
import AutopodClient
import MarkdownUI

/// Controls card information density in the fleet grid.
public enum CardDensity: String, CaseIterable {
    case compact
    case detailed

    public var label: String {
        switch self {
        case .compact: "Compact"
        case .detailed: "Detailed"
        }
    }

    public var icon: String {
        switch self {
        case .compact: "rectangle.grid.2x2"
        case .detailed: "square.grid.2x2"
        }
    }
}

/// The two rails and the pull arrow distinguish this from a generic branch icon.
private struct FleetPullRequestGlyph: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        for (x, y) in [(2.25, 1.75), (2.25, 10.75), (10.25, 10.75)] {
            path.addEllipse(in: CGRect(x: x, y: y, width: 3.5, height: 3.5))
        }
        path.move(to: CGPoint(x: 4, y: 5.25))
        path.addLine(to: CGPoint(x: 4, y: 10.75))
        path.move(to: CGPoint(x: 12, y: 10.75))
        path.addLine(to: CGPoint(x: 12, y: 7))
        path.addQuadCurve(to: CGPoint(x: 8, y: 3.5), control: CGPoint(x: 12, y: 3.5))
        path.move(to: CGPoint(x: 9.5, y: 1.8))
        path.addLine(to: CGPoint(x: 7.8, y: 3.5))
        path.addLine(to: CGPoint(x: 9.5, y: 5.2))
        return path.applying(CGAffineTransform(translationX: rect.minX, y: rect.minY)
            .scaledBy(x: rect.width / 16, y: rect.height / 16))
    }
}

/// Two-state pod card: compact for fleet scanning, detailed for at-a-glance actions.
/// Mix of A (status dots, shadows) and B (accent stripe, density).
public struct SessionCardFinal: View {
    var detailMenu: DetailPanelView?
    var copyPasteboard: NSPasteboard { suppliedPasteboard ?? .general }
    var suppliedPasteboard: NSPasteboard?
    @Environment(\.daemonBaseURL) private var daemonURL
    @Environment(\.loadFleetActionDetail) private var loadFleetDetail
    @State private var copied = false
    public let pod: Pod
    public var actions: PodActions
    public var density: CardDensity
    public var isSelected: Bool
    /// Called when the user picks "Spawn follow-up" from the card's context
    /// menu / footer button. Host (e.g. MainView) opens the SpawnDependentSheet.
    public var onSpawnFollowUp: ((Pod) -> Void)?
    /// Called when the user picks "Launch series from here" on an interactive
    /// pod. Host opens the CreateSeriesSheet with baseBranch pre-filled.
    public var onLaunchSeriesFromPod: ((Pod) -> Void)?
    /// Persisted quality score for this pod (nil for running pods or pods
    /// that completed before the recorder shipped). When set and pod is
    /// terminal, a small colored pill renders in the top row.
    public var qualityScore: PodQualityScore?

    public init(
        pod: Pod,
        actions: PodActions = .preview,
        density: CardDensity = .detailed,
        isSelected: Bool = false,
        onSpawnFollowUp: ((Pod) -> Void)? = nil,
        onLaunchSeriesFromPod: ((Pod) -> Void)? = nil,
        qualityScore: PodQualityScore? = nil
    ) {
        self.pod = pod; self.actions = actions; self.density = density; self.isSelected = isSelected
        self.onSpawnFollowUp = onSpawnFollowUp
        self.onLaunchSeriesFromPod = onLaunchSeriesFromPod
        self.qualityScore = qualityScore
    }

    @Environment(\.desktopRedesign) private var redesign
    @Environment(\.desktopRepositories) private var repositories
    @Environment(\.desktopRepositoryFilter) private var filterRepository
    @Environment(\.desktopPodSelection) private var selectPod
    @Environment(\.desktopReviewFindings) private var reviewFindings
    private var openFindings: ((String) -> Void)? { reviewFindings ?? selectPod }
    @State private var isHovered = false
    @State private var isInfrastructureResumePending = false

    private var pendingControl: PendingPodControl? { actions.pendingControl(pod.id) }

    private var isAdvisoryQaRunning: Bool {
        pod.validationProgress?.advisory.status == .running
    }

    private var reviewRequiredAction: ReviewRequiredPrimaryAction {
        reviewRequiredPrimaryAction(for: pod.validationChecks)
    }

    private var shouldFixReviewFindings: Bool {
        reviewRequiredAction == .fixReview
    }

    private var reworkActionTitle: String {
        shouldFixReviewFindings ? "Fix Review" : "Rework"
    }

    private var deleteDialogTitle: String {
        "Request Delete for \(pod.id)?"
    }

    private var deleteButtonTitle: String {
        "Acknowledge data loss and request Delete"
    }

    private var deleteDialogMessage: String {
        "Request stop and permanent discard of this exact pod’s unpublished resources and files. History remains. Acceptance clears attention; physical cleanup may remain pending."
    }

    private var launchWorkerErrorPresented: Binding<Bool> {
        Binding(
            get: { launchWorkerError != nil },
            set: { isPresented in
                if !isPresented { launchWorkerError = nil }
            }
        )
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !redesign { OperatorDisposalControls(pod: pod, actions: actions).padding(10) }
            if pod.fleetArchivedAt != nil {
                Label("Archived · resources retained", systemImage: "archivebox")
                    .font(.caption).foregroundStyle(.secondary).padding(10)
                    .allowsHitTesting(!redesign)
                    .help("Visibility only: execution may still be active and resources may incur costs.")
            }
            if redesign { redesignedCard } else { legacyCard }
            if !redesign && pod.usesDedicatedDockerControls {
                RetainedCardControls(pod: pod, actions: actions, disabled: pendingControl != nil)
                    .id(RecoveryHubModel.scope(actions) + ":" + pod.id)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: density == .detailed ? .infinity : nil, alignment: .top)
        .background {
            if redesign {
                Button { selectPod?(pod.id) } label: { Color.clear.contentShape(Rectangle()) }
                    .buttonStyle(.plain).accessibilityLabel("Open \(pod.desktopTitle)").help(pod.desktopTitle)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(redesign ? DesktopTheme.surface : Color(nsColor: .controlBackgroundColor))
                .shadow(
                    color: .black.opacity(isSelected ? 0.1 : isHovered ? 0.08 : 0.03),
                    radius: isSelected ? 10 : isHovered ? 8 : 3,
                    y: isSelected ? 3 : isHovered ? 2 : 1
                )
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(
                    redesign ? (isSelected ? DesktopTheme.accent : DesktopTheme.line) : isSelected
                        ? Color.accentColor.opacity(0.9)
                        : isHovered
                            ? Color.accentColor.opacity(0.4)
                            : (pod.needsAttention || pod.status == .complete)
                                ? pod.desktopStatusColor(redesigned: false).opacity(0.35)
                                : Color.white.opacity(0.15),
                    lineWidth: isSelected ? 2 : 1.5
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .animation(.easeOut(duration: 0.15), value: isHovered)
        .animation(.easeOut(duration: 0.15), value: isSelected)
        .onHover { isHovered = $0 }
        .contextMenu { cardMenuActions }
        .sheet(isPresented: $showOptionsPicker) {
            DecisionReplySheet(podID: pod.id, actions: actions.decisionReply) { showOptionsPicker = false }
        }
        .sheet(isPresented: $showRejectFeedback) { rejectFeedbackSheet }
        .sheet(isPresented: $showNudgeInput) { nudgeSheet }
        .confirmationDialog(
            deleteDialogTitle,
            isPresented: $showDeleteConfirmation
        ) {
            Button(deleteButtonTitle, role: .destructive) {
                Task {
                    if isDeletableNow {
                        await actions.delete(pod.id)
                    } else {
                        await actions.killAndDelete(pod.id)
                    }
                }
            }
            .disabled(pendingControl != nil)
            .accessibilityIdentifier("pod-control-delete-confirm-\(pod.id)")
        } message: {
            Text(deleteDialogMessage)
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
        .alert("Launch Worker", isPresented: $showLaunchWorker) {
            TextField("What should the worker do?", text: $launchWorkerTask)
            Button("Launch") {
                let task = launchWorkerTask
                launchWorkerTask = ""
                Task {
                    let id = await actions.launchWorker(pod.id, task, nil, nil)
                    if id == nil {
                        launchWorkerError = actions.lastCreatePodError() ?? "Pod creation failed."
                    }
                }
            }
            .disabled(launchWorkerTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("Cancel", role: .cancel) {
                launchWorkerTask = ""
            }
        } message: {
            Text("Describe the task for the worker. It will branch from \(pod.branch).")
        }
        .alert(
            "Launch Worker Failed",
            isPresented: launchWorkerErrorPresented
        ) {
            Button("OK") { launchWorkerError = nil }
        } message: {
            Text(launchWorkerError ?? "Pod creation failed.")
        }
    }

    // MARK: - Compact (always visible)

    @ViewBuilder
    private var cardMenuActions: some View {
            if pod.status == .researchReady, let openFindings {
                Button("Review findings", systemImage: "doc.text") { openFindings(pod.id) }
            }
            if let onSpawnFollowUp, !pod.isTerminal {
                Button {
                    onSpawnFollowUp(pod)
                } label: {
                    Label("Spawn follow-up pod", systemImage: "arrow.branch")
                }
            }
            if let onLaunchSeriesFromPod, pod.isWorkspace {
                Button {
                    onLaunchSeriesFromPod(pod)
                } label: {
                    Label("Launch series from here", systemImage: "rectangle.3.group.fill")
                }
            }
            if redesign {
                if let repository = repositories[pod.id] {
                    Button("Filter by "+repository.name, systemImage: "folder") { filterRepository?(repository.id) }
                        .accessibilityIdentifier("pod-repository-link-\(pod.id)")
                }
                if let url = pod.prUrl {
                    Link("Open PR #\(url.lastPathComponent)", destination: url)
                        .accessibilityIdentifier("pod-pr-link-\(pod.id)")
                }
            }
            Divider()
            if pod.fleetArchivedAt != nil {
                Button("Restore to fleet", systemImage: "arrow.uturn.backward") {
                    Task { await actions.unarchive(pod.id) }
                }
            }
            if !pod.usesDedicatedDockerControls && !pod.isInCompletedFleet && pod.status != .killing && pod.status != .researchReady {
                Button(role: .destructive) {
                    Task { await actions.kill(pod.id) }
                } label: {
                    Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-kill-\(pod.id)")
            }
            if !pod.usesDedicatedDockerControls && pod.status != .researchReady {
                Button(role: .destructive) {
                    showDeleteConfirmation = true
                } label: {
                    Label("Delete", systemImage: "trash")
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-delete-menu-\(pod.id)")
            }
    }

    private var legacyCard: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Accent stripe
            pod.desktopStatusColor(redesigned: false)
                .frame(height: 2)
                .opacity(isSelected ? 0.8 : (pod.needsAttention || pod.status == .complete) ? 0.9 : 0.25)

            compactContent
                .padding(12)

            if density == .detailed {
                expandedContent
                    .padding(.horizontal, 12)
                    .padding(.bottom, 12)
            }
        }
    }

    private var redesignedCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                HStack(spacing: 5) {
                    Circle().frame(width: 5, height: 5)
                    Text(pod.desktopStatusLabel).font(.caption.weight(.semibold))
                }
                .foregroundStyle(pod.desktopStatusColor())
                .padding(.horizontal, 8).padding(.vertical, 3)
                .background(pod.desktopStatusColor().opacity(0.14), in: Capsule())
                .allowsHitTesting(false)
                Spacer(minLength: 0)
                let host = FleetExecutionHost(target: pod.executionTarget, daemon: daemonURL)
                Button { selectPod?(pod.id) } label: { Image(systemName: host.symbol).foregroundStyle(.secondary) }
                    .buttonStyle(.plain).accessibilityLabel("Open pod · \(host.rawValue)").help(host.rawValue)
                if let url = pod.prUrl {
                    Link(destination: url) {
                        Label {
                            Text("Open pull request #\(url.lastPathComponent)")
                        } icon: {
                            FleetPullRequestGlyph()
                                .stroke(style: StrokeStyle(lineWidth: 1.35, lineCap: .round, lineJoin: .round))
                                .frame(width: 15, height: 15)
                        }
                        .labelStyle(.iconOnly)
                        .foregroundStyle(DesktopTheme.accent)
                        .frame(width: 20, height: 20)
                    }
                    .buttonStyle(DesktopCardLinkStyle())
                    .help("Open pull request #\(url.lastPathComponent)")
                    .accessibilityIdentifier("fleet-pr-link-\(pod.id)")
                }
                (detailMenu ?? DetailPanelView(pod: pod, events: [], actions: actions, onSelectPod: selectPod))
                    .actionsOnly(extra: AnyView(fleetSupplementalActions))
                    .popover(isPresented: $showQueuePopover) { FixQueuePopover(messages: pod.recentQueueMessages) }
                    .sheet(item: $retainedRoute) { destination in
                        RecoveryHubSheet(pod: pod, actions: actions, model: RecoveryHubModel(podId: pod.id, actions: actions), initialRoute: destination)
                    }
            }
            VStack(alignment: .leading, spacing: 5) {
                Text(pod.desktopTitle).font(.system(size: 14, weight: .semibold))
                    .lineLimit(density == .compact ? 1 : 2)
                if let repository = repositories[pod.id] {
                    Label(repository.name, systemImage: "folder")
                        .font(.caption.weight(.medium)).foregroundStyle(DesktopTheme.accent)
                        .lineLimit(1).help(repository.label)
                        .accessibilityIdentifier("fleet-repo-\(pod.id)")
                } else {
                    Text(pod.desktopRepositoryPlaceholder).font(.caption).foregroundStyle(.secondary)
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
            .allowsHitTesting(false)
            Group {
                if let receipt = pod.operatorDisposal {
                    Text(receipt.intent == "azure-sandbox-kill"
                         ? (pod.hasPendingAzureKill ? "Azure Kill · Needs attention" : "Azure sandboxes deleted")
                         : "\(receipt.intent.capitalized) · \(receipt.state)")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let pendingControl { PendingControlNotice(kind: pendingControl, podId: pod.id) }
                if pod.queueLength > 0 { Text("Queue \(pod.queueLength)").font(.caption).foregroundStyle(.secondary) }
                if let fixLifecycle = pod.prFixLifecycleLabel {
                    Text(fixLifecycle).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                if pod.isClosedFailure { Text("Closed as failed").font(.caption2).foregroundStyle(.secondary) }
            }.allowsHitTesting(false)
            Spacer(minLength: 0)
            if let phase = pod.phase, pod.desktopMilestoneToken != nil {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("MILESTONE").tracking(0.7)
                        Spacer()
                        Text("\(phase.current)/\(phase.total)").monospacedDigit()
                    }.font(.caption2).foregroundStyle(.secondary)
                    if phase.total <= 12 {
                        HStack(spacing: 4) {
                            ForEach(0..<phase.total, id: \.self) { i in
                                Capsule().fill(i + 1 == phase.current ? DesktopTheme.statusColor(pod.status) : i < phase.current ? DesktopTheme.accent : DesktopTheme.line).frame(height: 4)
                            }
                        }.accessibilityHidden(true)
                    } else { ProgressView(value: Double(phase.current), total: Double(phase.total)) }
                    milestoneNote
                }.allowsHitTesting(false)
            } else {
                milestoneNote.allowsHitTesting(false)
            }
            HStack(spacing: 4) {
                Button {
                    copyPasteboard.clearContents()
                    copied = copyPasteboard.setString(pod.id, forType: .string)
                } label: {
                    HStack(spacing: 4) {
                        Text(pod.id).fontDesign(.monospaced).lineLimit(1).truncationMode(.middle)
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    }
                }.buttonStyle(.plain).help(copied ? "Copied" : "Copy pod name")
                    .accessibilityLabel("Copy \(pod.id)")
                    .accessibilityIdentifier("fleet-copy-\(pod.id)")
                    .task(id: copied) {
                        guard copied else { return }
                        try? await Task.sleep(for: .seconds(2))
                        if !Task.isCancelled { copied = false }
                    }
                Spacer(minLength: 4)
                TimelineView(.periodic(from: .now, by: 60)) { context in
                    Text(pod.desktopActiveDuration(at: context.date)).fixedSize()
                }
                .allowsHitTesting(false)
                .help("Recorded time in running and validating states, including idle time within those states. Excludes queueing, pauses, human waits and merge/CI waits. Not CPU or billed time. — means historical timing is unavailable.")
                Text("· \(String(format: "$%.2f", pod.costUsd))").fixedSize()
                    .allowsHitTesting(false)
                    .help("Stored cost subtotal; billing unverified")
            }.font(.system(size: 10)).foregroundStyle(.secondary)
        }
        .padding(16).frame(minHeight: density == .compact ? 152 : 184, alignment: .top)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fleet-card-\(pod.id)")
        // Compact discovery deliberately omits validation results. Read detail
        // only for visible blocked cards without a recorded reason.
        .task(id: pod.needsFleetBlockerDetails ? pod.updatedAt : nil) {
            guard pod.needsFleetBlockerDetails else { return }
            await loadFleetDetail?(pod.id)
        }
    }

    @State private var retainedRoute: RecoveryRoute?

    @ViewBuilder private var fleetSupplementalActions: some View {
        if pod.queueLength > 0 { Button("View queued messages…") { showQueuePopover = true } }
        if pod.status == .researchReady, let openFindings {
            Button("Review findings", systemImage: "doc.text") { openFindings(pod.id) }
        }
        if pod.usesDedicatedDockerControls {
            RetainedStorageActions(pod: pod) { retainedRoute = $0 }.disabled(pendingControl != nil)
        }
    }

    @ViewBuilder private var milestoneNote: some View {
        if let note = pod.desktopMilestoneNote {
            Text(note).font(.caption).foregroundStyle(.secondary).lineLimit(2).help(note)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("fleet-note-\(pod.id)")
        }
        if let context = pod.desktopBlockerContext {
            Text(context).font(.caption2).foregroundStyle(.secondary).lineLimit(1).help(context)
                .accessibilityIdentifier("fleet-blocker-context-\(pod.id)")
        }
        if let evidence = pod.desktopBlockerEvidence {
            Text(evidence).font(.caption2).foregroundStyle(.secondary).lineLimit(2).help(evidence)
                .accessibilityIdentifier("fleet-blocker-evidence-\(pod.id)")
        }
    }

    private var compactContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Top row: dot + ID + badge
            HStack(spacing: 7) {
                StatusDot(status: pod.status)
                Text(pod.id)
                    .font(.system(.callout, design: .monospaced).weight(.medium))
                    .foregroundStyle(pod.status == .complete ? .green : pod.status == .killed ? .red.opacity(0.6) : .primary)
                    .lineLimit(1)
                if pod.seriesId != nil {
                    seriesChip
                }
                if pod.isPrFixPod, let parent = pod.linkedSessionId {
                    fixParentChip(parent)
                } else if pod.prFixAttempts > 0 {
                    fixAttemptChip
                }
                if pod.fixIteration > 0 {
                    fixIterationChip
                }
                if pod.queueLength > 0 {
                    QueueChip(count: pod.queueLength) {
                        showQueuePopover.toggle()
                    }
                    .popover(isPresented: $showQueuePopover, arrowEdge: .top) {
                        FixQueuePopover(messages: pod.recentQueueMessages)
                    }
                }
                Spacer()
                if let score = qualityScore, pod.isTerminal {
                    qualityPill(score)
                }
                modeBadge
                statusBadge
            }

            if let pendingControl {
                PendingControlNotice(kind: pendingControl, podId: pod.id)
            }

            // Summary row — one line per state
            HStack {
                compactSummary
                Spacer()
                Text(pod.duration)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.tertiary)
            }
        }
    }

    private var seriesChip: some View {
        HStack(spacing: 3) {
            Image(systemName: "rectangle.3.group.fill")
                .font(.system(size: 9))
            Text(pod.seriesName ?? "series")
                .lineLimit(1)
        }
        .font(.system(.caption2).weight(.medium))
        .padding(.horizontal, 5)
        .padding(.vertical, 2)
        .background(Color.accentColor.opacity(0.12))
        .foregroundStyle(Color.accentColor)
        .clipShape(RoundedRectangle(cornerRadius: 4))
    }

    private func fixParentChip(_ parent: String) -> some View {
        Text("for \(parent)")
            .font(.system(.caption2).weight(.medium))
            .lineLimit(1)
            .truncationMode(.middle)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(Color.indigo.opacity(0.10))
            .foregroundStyle(Color.indigo)
            .clipShape(RoundedRectangle(cornerRadius: 4))
            .help("Fix pod for \(parent)")
    }

    private var fixAttemptChip: some View {
        Text(pod.maxPrFixAttempts > 0 ? "fix \(pod.prFixAttempts)/\(pod.maxPrFixAttempts)" : "fix \(pod.prFixAttempts)")
            .font(.system(.caption2).weight(.medium))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(Color.indigo.opacity(0.12))
            .foregroundStyle(Color.indigo)
            .clipShape(RoundedRectangle(cornerRadius: 4))
            .help(pod.prFixAttemptLabel ?? "PR fix attempt")
    }

    private var fixIterationChip: some View {
        Text("iter \(pod.fixIteration)")
            .font(.system(.caption2).weight(.medium))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(Color.indigo.opacity(0.12))
            .foregroundStyle(Color.indigo)
            .clipShape(RoundedRectangle(cornerRadius: 4))
            .help("Fix iteration \(pod.fixIteration)")
    }

    private var modeBadge: some View {
        let outputShort: String = switch pod.pod.output {
        case .pr:       "PR"
        case .branch:   "BR"
        case .artifact: "ART"
        case .none:     "∅"
        }
        let label = pod.pod.agentMode == .interactive ? "INT·\(outputShort)" : outputShort
        return Text(label)
            .font(.system(.caption2).weight(.medium))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(Color.secondary.opacity(0.08))
            .foregroundStyle(.secondary)
            .clipShape(RoundedRectangle(cornerRadius: 4))
    }

    @ViewBuilder
    private var compactSummary: some View {
        if pod.isWorkspace {
            workspaceCompactSummary
        } else {
            workerCompactSummary
        }
    }

    @ViewBuilder
    private var workspaceCompactSummary: some View {
        switch pod.status {
        case .running:
            Label("Interactive", systemImage: "terminal")
                .font(.caption)
                .foregroundStyle(.secondary)
        case .handoff:
            Label("Handing off to agent…", systemImage: "arrow.triangle.swap")
                .font(.caption)
                .foregroundStyle(.blue)
        case .complete:
            Label("Branch pushed", systemImage: "arrow.up.circle")
                .font(.caption)
                .foregroundStyle(.secondary)
        default:
            Text(pod.status.label)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var workerCompactSummary: some View {
        switch pod.status {
        case .researchReady:
            if let openFindings {
                Button("Review findings", systemImage: "doc.text") { openFindings(pod.id) }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            } else {
                Label("Research ready — review findings", systemImage: "doc.text")
                    .font(.caption).foregroundStyle(.orange)
            }
        case .failed where pod.isClosedFailure:
            Text("Closed as failed").font(.caption).foregroundStyle(.secondary)
        case .running:
            if let phase = pod.phase {
                HStack(spacing: 6) {
                    ProgressView(value: Double(phase.current), total: Double(phase.total))
                        .tint(.green)
                        .frame(width: 50)
                    Text(phase.description)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        case .awaitingInput:
            VStack(alignment: .leading, spacing: 3) {
                Label(pod.isFixDeliveryFailure ? "Push failed" : pod.questionActivityCaption == nil ? "Needs your input" : "Decision needed",
                      systemImage: pod.isFixDeliveryFailure ? "arrow.up.circle.fill" : "bubble.left.fill")
                    .foregroundStyle(.orange)
                if let caption = pod.questionActivityCaption {
                    Text(caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }.font(.caption)
        case .validated:
            if isAdvisoryQaRunning {
                HStack(spacing: 5) {
                    ProgressView().scaleEffect(0.5)
                    Text("Advisory QA...")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else if pod.validationWaiver != nil {
                Label("Approved with validation waiver", systemImage: "checkmark.seal")
                    .font(.caption)
                    .foregroundStyle(.orange)
            } else if pod.validationChecks?.allPassed != false {
                Label("Ready for review", systemImage: "checkmark.seal")
                    .font(.caption)
                    .foregroundStyle(.green)
            } else {
                Label("Validation failed — needs action", systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
        case .reviewRequired:
            Label("Needs human review", systemImage: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.orange)
        case .failed:
            if let err = pod.errorSummary {
                Text(err)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.red)
                    .lineLimit(1)
            }
        case .validating:
            HStack(spacing: 5) {
                ProgressView().scaleEffect(0.5)
                Text("Validating...")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        case .queued:
            Text(
                !pod.dependsOnPodIds.isEmpty ? "Waiting for predecessor"
                : pod.queuePosition.map { "Queue position \($0)" } ?? "Queued"
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        case .provisioning:
            HStack(spacing: 5) {
                ProgressView().scaleEffect(0.5)
                Text("Setting up...")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        case .merging:
            HStack(spacing: 5) {
                ProgressView().scaleEffect(0.5)
                Text("Creating PR...")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        case .mergePending:
            HStack(spacing: 5) {
                ProgressView().scaleEffect(0.5)
                Text("Waiting to merge…")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
        case .complete:
            if pod.prUrl != nil {
                Label("Merged", systemImage: "checkmark.circle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        default:
            Text(pod.profileLabel)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var statusBadge: some View {
        let color = pod.desktopStatusColor(redesigned: false)
        return Text(pod.isBudgetPaused ? pod.desktopStatusLabel : pod.status.label)
            .font(.system(.caption2).weight(.medium))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(color.opacity(0.08))
            .foregroundStyle(color.opacity(0.85))
            .clipShape(RoundedRectangle(cornerRadius: 4))
    }

    private func qualityPill(_ score: PodQualityScore) -> some View {
        guard score.inspectionAvailability == .available,
              let measuredScore = score.score else {
            return AnyView(EmptyView())
        }
        let readEdit = score.readEditRatio.map { String(format: "%.1f", $0) } ?? "—"
        let blindEdits = score.editsWithoutPriorRead.map(String.init) ?? "—"

        return AnyView(HStack(spacing: 3) {
            Circle()
                .fill(qualityColor(measuredScore))
                .frame(width: 6, height: 6)
            Text("\(measuredScore)")
                .font(.system(.caption2).weight(.semibold))
                .monospacedDigit()
        }
        .padding(.horizontal, 5)
        .padding(.vertical, 2)
        .background(qualityColor(measuredScore).opacity(0.1))
        .foregroundStyle(qualityColor(measuredScore).opacity(0.9))
        .clipShape(RoundedRectangle(cornerRadius: 4))
        .help(
            "Process health \(measuredScore)/100 · "
            + "\(score.runtime) · \(score.model ?? "?") · "
            + "read/edit \(readEdit) · "
            + "blind edits \(blindEdits) · "
            + "interrupts \(score.userInterrupts)"
        ))
    }

    private func qualityColor(_ score: Int) -> Color {
        switch score {
        case 80...: return .green
        case 60..<80: return .yellow
        default: return .red
        }
    }

    // MARK: - Expanded detail

    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Profile context
            HStack(spacing: 4) {
                Text(pod.profileLabel)
                    .foregroundStyle(.secondary)
                if !pod.isWorkspace {
                    Text("·")
                        .foregroundStyle(.quaternary)
                    Text(pod.model)
                        .foregroundStyle(.tertiary)
                }
            }
            .font(.caption2)
            .padding(.top, 8)

            // Base branch origin (workspace handoff)
            if let base = pod.baseBranch {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.branch")
                        .font(.system(size: 9))
                        .foregroundStyle(.secondary)
                    Text("from \(base)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }

            // Linked pod indicator
            if let linked = pod.linkedSessionId {
                HStack(spacing: 4) {
                    Image(systemName: "link")
                        .font(.system(size: 9))
                        .foregroundStyle(.secondary)
                    Text(linkedPodText(linked))
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }

            // State-specific detail
            if pod.isWorkspace {
                workspaceExpandedContent
            } else {
                expandedStateContent
            }

            // Diff stats
            if let diff = pod.diffStats {
                HStack(spacing: 5) {
                    Image(systemName: "doc.text")
                        .font(.system(size: 8))
                        .foregroundStyle(.tertiary)
                    Text(verbatim: "+\(diff.added)")
                        .foregroundStyle(.green)
                    Text(verbatim: "-\(diff.removed)")
                        .foregroundStyle(.red)
                    Text("·")
                        .foregroundStyle(.quaternary)
                    Text(verbatim: "\(diff.files) files")
                        .foregroundStyle(.secondary)
                }
                .font(.system(.caption2, design: .monospaced))
                .monospacedDigit()
                .lineLimit(1)
            }
        }
    }

    private func linkedPodText(_ linked: String) -> String {
        if pod.isWorkspace { return "fixes \(linked)" }
        if pod.isPrFixPod { return "fix pod for \(linked)" }
        return "linked to \(linked)"
    }

    @ViewBuilder
    private var workspaceExpandedContent: some View {
        switch pod.status {
        case .running:
            VStack(alignment: .leading, spacing: 8) {
                if let activity = pod.latestActivity {
                    Text(activity)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Button {
                    actions.attachTerminal(pod.id)
                } label: {
                    Label("Attach Terminal", systemImage: "terminal")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)

                if pod.containerUrl != nil {
                    Button {
                        if let url = pod.containerUrl { NSWorkspace.shared.open(url) }
                    } label: {
                        Label("Open App", systemImage: "safari")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Open the host-side preview URL in your browser (port-mapped from container :3000)")
                }

                if pod.linkedSessionId == nil {
                    Button {
                        showLaunchWorker = true
                    } label: {
                        Label("Launch Worker", systemImage: "arrow.right.circle")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Create a worker pod starting from this workspace's branch")
                }

                if pod.linkedSessionId != nil {
                    Button {
                        Task { await actions.revalidate(pod.linkedSessionId!) }
                    } label: {
                        Label("Revalidate Worker", systemImage: "checkmark.arrow.trianglehead.counterclockwise")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Pull latest and re-run validation on the linked worker pod")
                }
            }
        default:
            EmptyView()
        }
    }

    @ViewBuilder
    private var expandedStateContent: some View {
        switch pod.status {
        case .researchReady:
            Text(pod.taskSummary?.actualSummary ?? "Open details to review and accept findings.")
                .font(.caption).textSelection(.enabled)
        case .running:
            VStack(alignment: .leading, spacing: 8) {
                if let activity = pod.latestActivity {
                    Text(activity)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Button {
                    showNudgeInput = true
                } label: {
                    Label("Nudge", systemImage: "hand.tap")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Send a message to the agent to refocus")
                Button {
                    Task { await actions.pause(pod.id) }
                } label: {
                    Label(pendingControl == .pause ? "Pausing…" : "Pause", systemImage: "pause.circle")
                        .frame(maxWidth: .infinity)
                }
                .disabled(pendingControl != nil)
                .accessibilityIdentifier("pod-control-pause-\(pod.id)")
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(.yellow)
                .help("Suspend the agent — container stays alive for quick resume")
            }

        case .paused where pod.isBudgetPaused:
            Text("Open pod details to approve the budget extension and start validation.")
                .font(.caption)
                .foregroundStyle(.secondary)
        case .paused:
            VStack(alignment: .leading, spacing: 8) {
                Text("Pod paused — agent suspended, container alive")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Button {
                    showResumeInput = true
                } label: {
                    Label("Resume", systemImage: "play.circle")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(.green)
                .help("Resume the agent with an optional message")
            }

        case .awaitingInput:
            VStack(alignment: .leading, spacing: 8) {
                if pod.isFixDeliveryFailure {
                    Text("Validated fix could not be pushed")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button {
                        Task { await actions.resume(pod.id) }
                    } label: {
                        Label("Retry Push", systemImage: "arrow.up.circle")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.blue)
                    .disabled(pod.worktreeCompromised || !pod.hasWorktree)
                    .help("Retry pushing the already-validated fix branch. No agent rework.")
                } else if let q = pod.escalationQuestion {
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: pod.escalationType == "action_approval" ? "shield.checkered" : "quote.opening")
                            .font(.system(size: 10))
                            .foregroundStyle(pod.escalationType == "action_approval" ? .purple.opacity(0.7) : .orange.opacity(0.5))
                            .padding(.top, 2)
                        Text(q)
                            .font(.callout)
                            .lineLimit(3)
                    }
                }
                if pod.isFixDeliveryFailure {
                    EmptyView()
                } else if pod.escalationType == "action_approval" {
                    HStack(spacing: 6) {
                        Button {
                            submitDecisionAnswer("approved")
                        } label: {
                            Label("Approve", systemImage: "checkmark.circle.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(.green)
                        .accessibilityIdentifier("decision-card-approve")

                        Button {
                            submitDecisionAnswer("rejected")
                        } label: {
                            Label("Reject", systemImage: "xmark.circle.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(.red)
                        .accessibilityIdentifier("decision-card-reject")
                    }
                    .disabled(pod.escalationId != nil && !decisionSnapshot.canSubmit)
                    if let notice = decisionSnapshot.notice {
                        Text(notice).font(.caption).foregroundStyle(.orange)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } else {
                    Button {
                        showOptionsPicker = true
                    } label: {
                        Label("Reply", systemImage: "arrowshape.turn.up.left")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.orange)
                    .accessibilityIdentifier("decision-card-reply")
                }
            }

        case .validated:
            VStack(alignment: .leading, spacing: 8) {
                if let checks = pod.validationChecks {
                    HStack(spacing: 10) {
                        checkItem("Smoke", status: checks.smoke)
                        checkItem("Tests", status: checks.tests)
                        checkItem("Review", status: checks.review)
                    }
                }
                if pod.validationChecks?.allPassed != false || pod.validationWaiver != nil {
                    // All checks passed, or a human explicitly waived the failures.
                    HStack(spacing: 6) {
                        Button {
                            Task { await actions.approve(pod.id, nil) }
                        } label: {
                            Label(actions.approvalPending(pod.id) ? "Preparing approval…" : approveLabel, systemImage: "checkmark")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(pod.readinessReview?.status == .ready ? .green : .orange)
                        .disabled(pod.readinessReview?.status != .ready || actions.approvalPending(pod.id))
                        .help(pod.readinessReview?.status == .ready
                            ? "Approve this ready pod."
                            : "Open the pod detail Readiness tab to review and approve.")
                        Button("Reject") {
                            showRejectFeedback = true
                        }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                } else {
                    // Validation failed — rework/fix actions are primary
                    HStack(spacing: 6) {
                        Button {
                            Task { await actions.rework(pod.id) }
                        } label: {
                            Label(reworkActionTitle, systemImage: "arrow.clockwise")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(.orange)
                        Button {
                            Task { await actions.fixManually(pod.id) }
                        } label: {
                            Label("Fix", systemImage: "wrench.and.screwdriver")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    Button {
                        Task { await actions.approve(pod.id, nil) }
                    } label: {
                        Label("Review & Approve", systemImage: "checkmark")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(true)
                    .help("Open the pod detail Readiness tab to review and approve.")
                }
                if pod.containerUrl != nil {
                    Button {
                        if let url = pod.containerUrl { NSWorkspace.shared.open(url) }
                    } label: {
                        Label("Open App", systemImage: "safari")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

        case .reviewRequired:
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 5) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                        .font(.system(size: 11))
                    Text(reviewRequiredExplanation(for: pod.validationChecks, attempts: pod.attempts))
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                if let a = pod.attempts {
                    Text(validationAttemptLabel(a))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                HStack(spacing: 6) {
                    Button {
                        Task {
                            switch reviewRequiredAction {
                            case .resumeValidation:
                                guard !isInfrastructureResumePending else { return }
                                isInfrastructureResumePending = true
                                defer { isInfrastructureResumePending = false }
                                await actions.resume(pod.id)
                            case .fixReview:
                                await actions.rework(pod.id)
                            case .extendAttempts:
                                await actions.extendAttempts(pod.id, 2)
                            }
                        }
                    } label: {
                        Label(
                            reviewRequiredAction == .resumeValidation
                                ? "Resume Validation"
                                : shouldFixReviewFindings ? "Fix Review" : "Extend Attempts",
                            systemImage: "arrow.clockwise"
                        )
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.orange)
                    .disabled(reviewRequiredAction == .resumeValidation && isInfrastructureResumePending)
                    Button {
                        Task { await actions.fixManually(pod.id) }
                    } label: {
                        Label("Fix", systemImage: "wrench.and.screwdriver")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                if !pod.usesDedicatedDockerControls {
                    Button {
                        Task { await actions.kill(pod.id) }
                    } label: {
                        Label(pendingControl?.isKill == true ? "Killing…" : "Kill", systemImage: "xmark.circle")
                            .frame(maxWidth: .infinity)
                    }
                    .disabled(pendingControl != nil)
                    .accessibilityIdentifier("pod-control-kill-\(pod.id)")
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.red)
                }
            }

        case .failed:
            VStack(alignment: .leading, spacing: 8) {
                if let err = pod.errorSummary {
                    HStack(alignment: .top, spacing: 5) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                            .font(.system(size: 11))
                        Text(err)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.red)
                            .lineLimit(3)
                    }
                }
                if let a = pod.attempts {
                    Text(validationAttemptLabel(a))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                if pod.artifactCollectionPending {
                    Button {
                        Task { await actions.resume(pod.id) }
                    } label: {
                        Label("Resume artifact finalization", systemImage: "arrow.down.doc")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .help("Verify or collect the settled worker's files without starting another worker.")
                } else if pod.isFixDeliveryFailure {
                    Text("Validated fix could not be pushed")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button {
                        Task { await actions.resume(pod.id) }
                    } label: {
                        Label("Retry Push", systemImage: "arrow.up.circle")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.blue)
                    .disabled(pod.worktreeCompromised || !pod.hasWorktree)
                    .help("Retry pushing the already-validated fix branch. No agent rework.")
                } else {
                    HStack(spacing: 6) {
                        Button {
                            Task { await actions.rework(pod.id) }
                        } label: {
                            Label(reworkActionTitle, systemImage: "arrow.clockwise")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(.red)
                        Button {
                            Task { await actions.fixManually(pod.id) }
                        } label: {
                            Label("Fix", systemImage: "wrench.and.screwdriver")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        Button("Logs") {}
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
                if !pod.usesDedicatedDockerControls { deleteButton }
            }

        case .validating:
            VStack(alignment: .leading, spacing: 6) {
                if let a = pod.attempts {
                    Text(validationAttemptLabel(a))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                if let review = pod.validationProgress?.reviewProgress {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(review.stage.displayName) · \(review.settledCount)/\(review.axes.count) settled")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            let state = [
                                review.runningCount > 0 ? "\(review.runningCount) running" : nil,
                                review.unavailableCount > 0
                                    ? "\(review.unavailableCount) unavailable" : nil,
                                review.timeLabel(at: context.date),
                            ].compactMap { $0 }.joined(separator: " · ")
                            Text(state)
                                .font(.caption2)
                                .foregroundStyle(review.unavailableCount > 0 ? .orange : .secondary)
                                .lineLimit(2)
                        }
                        .accessibilityElement(children: .combine)
                    }
                } else if let activity = pod.latestActivity,
                          activity.hasPrefix("Review ") {
                    Text(activity)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if pod.containerUrl != nil {
                    Button {
                        if let url = pod.containerUrl { NSWorkspace.shared.open(url) }
                    } label: {
                        Label("Open App", systemImage: "safari")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

        case .mergePending:
            VStack(alignment: .leading, spacing: 6) {
                if let activity = pod.latestActivity {
                    Text(activity)
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                if let url = pod.prUrl {
                    Button {
                        NSWorkspace.shared.open(url)
                    } label: {
                        Label("View PR", systemImage: "arrow.up.right.square.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

        case .complete:
            VStack(alignment: .leading, spacing: 6) {
                if let url = pod.prUrl {
                    Button {
                        NSWorkspace.shared.open(url)
                    } label: {
                        Label("PR #\(url.lastPathComponent)", systemImage: "arrow.up.right.square.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                deleteButton
            }

        case .killed:
            if !pod.usesDedicatedDockerControls { deleteButton }

        default:
            EmptyView()
        }
    }

    private var approveLabel: String {
        return pod.readinessReview?.status == .ready ? "Approve" : "Review & Approve"
    }

    @State private var showQueuePopover = false
    @State private var showOptionsPicker = false
    @State private var showNudgeInput = false
    @State private var nudgeInputText = ""
    @State private var showResumeInput = false
    @State private var resumeInputText = ""
    @State private var showRejectFeedback = false
    @State private var rejectFeedbackText = ""
    @State private var showDeleteConfirmation = false
    @State private var showLaunchWorker = false
    @State private var launchWorkerTask = ""
    @State private var launchWorkerError: String?

    private var isDeletableNow: Bool {
        switch pod.status {
        case .complete, .killed, .failed, .reviewRequired, .killing: true
        default: false
        }
    }

    private var decisionSnapshot: DecisionReplySnapshot {
        actions.decisionReply.snapshot(pod.id, pod.escalationId)
    }

    private func submitDecisionAnswer(_ answer: String) {
        guard let decision = pod.escalationId else {
            showOptionsPicker = true
            return
        }
        guard decisionSnapshot.canSubmit else { return }
        actions.decisionReply.edit(pod.id, decision, answer)
        _ = actions.decisionReply.submit(pod.id, decision)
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

    private var deleteButton: some View {
        Button(role: .destructive) {
            showDeleteConfirmation = true
        } label: {
            Label("Delete", systemImage: "trash")
                .frame(maxWidth: .infinity)
        }
        .disabled(pendingControl != nil)
        .accessibilityIdentifier("pod-control-delete-\(pod.id)")
        .buttonStyle(.bordered)
        .controlSize(.small)
    }

    private func checkItem(_ label: String, status: Bool?) -> some View {
        VStack(spacing: 3) {
            Image(systemName: status == true ? "checkmark.circle.fill"
                  : status == false ? "xmark.circle.fill"
                  : "minus.circle")
                .foregroundStyle(status == true ? .green : status == false ? .red : .gray)
                .font(.system(size: 14))
            Text(label)
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }
}

// MARK: - Queue chip

/// Small capsule chip showing pending fix-feedback queue depth with a chevron to open the popover.
struct QueueChip: View {
    let count: Int
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Text("Queue \(count)")
                Image(systemName: "chevron.down")
                    .font(.system(size: 7, weight: .medium))
            }
            .font(.system(.caption2).weight(.medium))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
        }
        .buttonStyle(.plain)
        .background(Color.orange.opacity(0.12))
        .foregroundStyle(Color.orange)
        .clipShape(RoundedRectangle(cornerRadius: 4))
    }
}

// MARK: - Previews

#Preview("Compact") {
    HStack(alignment: .top, spacing: 10) {
        SessionCardFinal(pod: MockData.running, density: .compact)
        SessionCardFinal(pod: MockData.awaitingInput, density: .compact)
        SessionCardFinal(pod: MockData.validated, density: .compact)
        SessionCardFinal(pod: MockData.failed, density: .compact)
    }
    .padding(24)
    .background(Color(nsColor: .windowBackgroundColor))
}

#Preview("Detailed") {
    HStack(alignment: .top, spacing: 10) {
        SessionCardFinal(pod: MockData.running, density: .detailed)
        SessionCardFinal(pod: MockData.awaitingInput, density: .detailed)
        SessionCardFinal(pod: MockData.validated, density: .detailed)
        SessionCardFinal(pod: MockData.failed, density: .detailed)
    }
    .padding(24)
    .background(Color(nsColor: .windowBackgroundColor))
}

#Preview("Workspace pods — detailed") {
    HStack(alignment: .top, spacing: 10) {
        SessionCardFinal(pod: MockData.workspaceActive, density: .detailed)
        SessionCardFinal(pod: MockData.workspaceComplete, density: .detailed)
        SessionCardFinal(pod: MockData.workerFromWorkspace, density: .detailed)
    }
    .padding(24)
    .background(Color(nsColor: .windowBackgroundColor))
}

#Preview("PR fix lifecycle — detailed") {
    HStack(alignment: .top, spacing: 10) {
        SessionCardFinal(pod: MockData.prFixParent, density: .detailed)
        SessionCardFinal(pod: MockData.prFixPodFirstRound, density: .detailed)
        SessionCardFinal(pod: MockData.prFixPodRecycled, density: .detailed)
    }
    .padding(24)
    .background(Color(nsColor: .windowBackgroundColor))
}

#Preview("Mixed fleet — detailed") {
    let pods: [Pod] = MockData.all
    ScrollView {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 260), spacing: 10)], alignment: .leading, spacing: 10) {
            ForEach(pods) { pod in
                SessionCardFinal(pod: pod, density: .detailed)
            }
        }
        .padding(24)
    }
    .frame(width: 900, height: 700)
    .background(Color(nsColor: .windowBackgroundColor))
}
