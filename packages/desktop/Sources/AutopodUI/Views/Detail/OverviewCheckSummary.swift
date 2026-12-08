import AutopodClient
import SwiftUI

enum OverviewPanel: String, CaseIterable, Identifiable {
    case summary = "Run summary"
    case details = "Details"
    case activity = "Activity"
    case validation = "Validation"

    var id: Self { self }

    static func isWide(_ width: CGFloat) -> Bool { width > 700 }

    static func available(hasValidation: Bool) -> [Self] {
        hasValidation ? allCases : [.summary, .details, .activity]
    }

    func resolved(in panels: [Self]) -> Self {
        panels.contains(self) ? self : (panels.last ?? .summary)
    }

    func neighbor(_ offset: Int, in panels: [Self]) -> Self? {
        guard let index = panels.firstIndex(of: self), panels.indices.contains(index + offset) else { return nil }
        return panels[index + offset]
    }
}

struct OverviewCheck {
    let name: String
    let status: String?

    static func auditPassed(_ audit: DependencyAuditResponse?, _ failure: ValidationInfrastructureFailureResponse?) -> Bool? {
        if failure?.phase == ValidationPhase.dependencyAudit.rawValue { return false }
        return audit.map { !$0.thresholdFailed }
    }

    init(_ name: String, status: String?) {
        self.name = name
        self.status = switch status {
        case "pass": "Passed"
        case "fail": "Failed"
        case "skip": "Skipped"
        case "pending_human": "Awaiting review"
        default: status
        }
    }

    init(_ name: String, passed: Bool?) {
        self.init(name, status: passed.map { $0 ? "pass" : "fail" })
    }
}

struct OverviewDestination: View {
    let title: String
    let action: () -> Void
    init(_ title: String, action: @escaping () -> Void) { self.title = title; self.action = action }
    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.up.right").font(.system(size: 12, weight: .semibold))
                .frame(width: 22, height: 20).contentShape(Rectangle())
        }.buttonStyle(.borderless).help(title).accessibilityLabel(title)
    }
}

private enum TimelineKind: String, CaseIterable {
    case run = "Run", tool = "Tools", file = "Files", attention = "Attention"
    init(_ event: AgentEventType) {
        switch event {
        case .toolUse, .toolResult: self = .tool
        case .fileChange: self = .file
        case .escalation, .error, .firewallDenied: self = .attention
        default: self = .run
        }
    }
    @MainActor var color: Color {
        switch self {
        case .run: .cyan
        case .tool: DesktopTheme.accent
        case .file: DesktopTheme.success
        case .attention: .orange
        }
    }
}

/// Equal-width bins count observed events, not inferred time spent working.
struct OverviewEventTimeline: View {
    let events: [AgentEvent]
    let open: () -> Void

    var body: some View {
        if let start = events.map(\.timestamp).min(), let end = events.map(\.timestamp).max(), end > start {
            let span = end.timeIntervalSince(start)
            let bins = events.reduce(into: Array(repeating: [TimelineKind: Int](), count: 36)) { counts, event in
                let index = min(35, Int(event.timestamp.timeIntervalSince(start) / span * 36))
                counts[index][TimelineKind(event.type), default: 0] += 1
            }
            let peak = max(1, bins.map { $0.values.reduce(0, +) }.max() ?? 1)
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Activity timeline").font(.system(size: 16, weight: .semibold))
                    Spacer()
                    ForEach(TimelineKind.allCases, id: \.self) { kind in
                        HStack(spacing: 3) { Circle().fill(kind.color).frame(width: 6, height: 6); Text(kind.rawValue).font(.caption2) }
                    }
                    OverviewDestination("Open logs", action: open)
                }
                HStack(alignment: .bottom, spacing: 3) {
                    ForEach(bins.indices, id: \.self) { i in
                        let bin = bins[i]
                        VStack(spacing: 0) {
                            if bin.isEmpty { DesktopTheme.line.frame(height: 2) }
                            ForEach(TimelineKind.allCases, id: \.self) { kind in
                                if let n = bin[kind] {
                                    kind.color.frame(height: max(1, 24 * CGFloat(n) / CGFloat(peak)))
                                }
                            }
                        }.clipShape(RoundedRectangle(cornerRadius: 2))
                        .help(TimelineKind.allCases.compactMap { k in bin[k].map { "\(k.rawValue): \($0)" } }.joined(separator: " · "))
                    }
                }.accessibilityHidden(true)
                HStack {
                    Text(start.formatted(date: .omitted, time: .standard))
                    Spacer(); Text("\(events.count) recorded events"); Spacer()
                    Text(end.formatted(date: .omitted, time: .standard))
                }.font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
        }
    }
}

enum OverviewActivity {
    static func recentEvents(_ events: [AgentEvent]) -> ArraySlice<AgentEvent> {
        // Sort by the timestamp shown in the row, not arrival order. Swift's
        // stable sort keeps the newer stream entry first when timestamps tie.
        groupReviewCouncilActivity(events.filter { $0.type.isOverviewWorthy })
            .reversed()
            .sorted { $0.timestamp > $1.timestamp }
            .prefix(5)
    }

    static func age(since timestamp: Date, now: Date) -> String {
        let seconds = Int(max(0, now.timeIntervalSince(timestamp)))
        switch seconds {
        case ..<60: return "\(seconds)s"
        case ..<3_600: return "\(seconds / 60)m"
        case ..<86_400: return "\(seconds / 3_600)h"
        default: return "\(seconds / 86_400)d"
        }
    }
}

struct OverviewReading: Identifiable {
    let id = UUID()
    let title: String
    let text: String
    var timestamp: Date? = nil
}

/// Fit the wide card row to its taller card, then give both cards that height.
struct OverviewCardPairLayout: Layout {
    let width: CGFloat

    private var columnWidths: [CGFloat] { [width * 0.46, width * 0.54] }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let height = zip(subviews, columnWidths).map { card, width in
            card.sizeThatFits(ProposedViewSize(width: width, height: nil)).height
        }.max() ?? 0
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (card, width) in zip(subviews, columnWidths) {
            card.place(at: CGPoint(x: x, y: bounds.minY), anchor: .topLeading,
                       proposal: ProposedViewSize(width: width, height: bounds.height))
            x += width
        }
    }
}

/// Reports the height of both regions when measured without a height proposal.
/// With a finite proposal, reserves the footer before offering space to the content.
struct OverviewFooterLayout: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        if let width = proposal.width, let height = proposal.height {
            return CGSize(width: width, height: height)
        }
        let proposalForContent = ProposedViewSize(width: proposal.width, height: nil)
        let content = subviews[0].sizeThatFits(proposalForContent)
        let footer = subviews[1].sizeThatFits(proposalForContent)
        return CGSize(width: proposal.width ?? max(content.width, footer.width),
                      height: proposal.height ?? (content.height + footer.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let footer = subviews[1].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
        subviews[0].place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(
            width: bounds.width, height: max(0, bounds.height - footer.height)))
        subviews[1].place(at: CGPoint(x: bounds.minX, y: bounds.maxY - footer.height), anchor: .topLeading,
                         proposal: ProposedViewSize(width: bounds.width, height: footer.height))
    }
}

struct OverviewContentSheet<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let content: Content

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.headline)
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }.padding(16)
            Divider()
            ScrollView {
                content.frame(maxWidth: .infinity, alignment: .leading).padding(16)
            }
        }
        .frame(minWidth: 320, idealWidth: 520, maxWidth: 640, minHeight: 240, idealHeight: 440, maxHeight: 640)
        .background(DesktopTheme.surface)
    }
}
