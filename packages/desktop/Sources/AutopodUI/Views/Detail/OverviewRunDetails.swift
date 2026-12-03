import SwiftUI

/// The card and the sheet derive from the same inventory. Run state can add a section,
/// but does not choose an exclusive template or change the action handlers' eligibility.
struct OverviewRunDetails {
    enum Section: Hashable {
        case failure, input, readiness, research, family, memory, disposal, artifacts, infrastructure, linkedRun, recordedReason
    }

    let sections: [Section]
    let subtitle: String
    let canReviewRecovery: Bool
    let hasReadinessDestination: Bool
    let findings: [ReadinessFinding]

    init(pod: Pod, hasDirectQuestion: Bool, hasRecoveryAction: Bool, hasFamily: Bool, hasMemory: Bool) {
        let recordedFailure = [.failed, .killed, .reviewRequired].contains(pod.status)
        canReviewRecovery = recordedFailure && hasRecoveryAction
        hasReadinessDestination = pod.status == .validated || pod.status == .reviewRequired
        let findings = pod.readinessReview?.findings.filter { $0.severity != .info } ?? []
        self.findings = findings.filter { $0.severity == .error } + findings.filter { $0.severity != .error }
        var sections: [Section] = []
        var highlights: [String] = []
        func add(_ section: Section, _ highlight: String? = nil) {
            sections.append(section)
            if let highlight { highlights.append(highlight) }
        }
        if recordedFailure || pod.needsExecutionInspection || pod.worktreeCompromised || pod.isFixDeliveryFailure {
            add(.failure, canReviewRecovery ? "Recovery options" : pod.isClosedFailure ? nil : "Run outcome")
            if pod.isClosedFailure { highlights.append("Closed as failed") }
        }
        if pod.status == .awaitingInput && !pod.isFixDeliveryFailure && !hasDirectQuestion {
            add(.input, "Input needed")
        }
        if hasReadinessDestination || !findings.isEmpty {
            add(.readiness, findings.isEmpty ? "Readiness" : "\(findings.count) readiness finding\(findings.count == 1 ? "" : "s")")
        }
        if pod.completionPolicy == "accept-findings" {
            add(.research, pod.status == .complete ? "Research result" : "Research findings")
        }
        if hasFamily { add(.family, "Related runs") }
        if hasMemory { add(.memory, "Memory suggestions") }
        if pod.operatorDisposal != nil { add(.disposal, "Disposal receipt") }
        if pod.artifactsPath?.isEmpty == false { add(.artifacts, "Artifacts") }
        if !pod.requireSidecars.isEmpty || !pod.sidecarContainerIds.isEmpty || !pod.testRunBranches.isEmpty {
            add(.infrastructure, "Infrastructure")
        }
        if pod.linkedSessionId != nil { add(.linkedRun, "Linked run") }
        if recordedFailure { add(.recordedReason) }
        self.sections = sections
        subtitle = highlights.prefix(3).joined(separator: " · ")
    }

    /// Bound the actual preview string, not just its visual line count. The disclosure
    /// keeps the full recorded reason available to both sighted and VoiceOver users.
    static func reasonPreview(_ reason: String) -> String {
        let paragraphs = reason.split(maxSplits: 1, whereSeparator: \.isNewline)
        guard let first = paragraphs.first else { return "" }
        let preview = first.prefix(220)
        return String(preview) + (preview.endIndex != first.endIndex || paragraphs.count > 1 ? "…" : "")
    }
}

/// Measures the one scroll body's natural height so a single row does not open a tall empty sheet.
/// The title and Done remain visible when the content exceeds the height cap.
struct OverviewRunDetailsSheet<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    @State private var contentHeight: CGFloat = 120
    let podTitle: String
    let podID: String
    let status: PodStatus
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(status.label.uppercased()).font(.caption.monospaced()).foregroundStyle(.secondary)
                    Text("Run details").font(.title2.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                    Text("\(podTitle) · \(podID)")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                Spacer(minLength: 0)
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("overview-run-details-done")
            }
            .padding(16)
            Divider()
            ScrollView {
                content.frame(maxWidth: .infinity, alignment: .leading).padding(16)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { height in
                        contentHeight = height
                    }
            }
            .frame(height: min(500, max(72, contentHeight)))
        }
        .frame(minWidth: 320, idealWidth: 520, maxWidth: 560)
        .background(DesktopTheme.surface)
        .tint(DesktopTheme.accent)
    }
}
