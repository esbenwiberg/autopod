import MarkdownUI
import SwiftUI

struct OverviewMilestoneSlot: View {
    let phase: PhaseProgress?
    let plan: SessionPlan?

    var body: some View {
        Group {
            if let phase {
                MilestonePlanTrigger(phase: phase, plan: plan)
            } else {
                Text("No milestones reported").foregroundStyle(.secondary)
            }
        }
        .font(.system(size: 12, design: .monospaced))
        .lineLimit(1)
        .frame(height: 18)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct MilestonePlanTrigger: View {
    let phase: PhaseProgress
    let plan: SessionPlan?

    private enum Presentation { case preview, pinned }
    private enum HoverAction { case preview, dismiss }
    @State private var presentation: Presentation?
    @State private var overTrigger = false
    @State private var overPopover = false
    @State private var dismissedUnderPointer = false

    private var milestone: String { "Milestone \(phase.current) / \(phase.total)" }

    private var hoverAction: HoverAction? {
        switch presentation {
        case nil: overTrigger && !dismissedUnderPointer ? .preview : nil
        case .preview: overTrigger || overPopover ? nil : .dismiss
        case .pinned: nil
        }
    }

    private var isPresented: Binding<Bool> {
        Binding(get: { presentation != nil }, set: { if !$0 { dismiss() } })
    }

    var body: some View {
        Button { presentation = .pinned } label: {
            HStack(spacing: 14) {
                Text(milestone)
                    .foregroundStyle(overTrigger || presentation != nil ? DesktopTheme.accent : .secondary)
                rail.accessibilityHidden(true)
            }
            .frame(height: 18)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(milestone)
        .accessibilityHint("Show the reported plan")
        .accessibilityIdentifier("overview-milestone-plan")
        .onHover { inside in
            overTrigger = inside
            if !inside { dismissedUnderPointer = false }
        }
        .popover(isPresented: isPresented, arrowEdge: .bottom) {
            MilestonePlanCallout(milestone: milestone, note: phase.description, plan: plan, close: dismiss)
                .onHover { overPopover = $0 }
        }
        .task(id: hoverAction) { [action = hoverAction] in
            guard let action else { return }
            // Give the pointer time to cross the gap between the rail and the popover.
            do { try await Task.sleep(for: action == .preview ? .milliseconds(300) : .milliseconds(350)) }
            catch { return }
            guard !Task.isCancelled, hoverAction == action else { return }
            switch action {
            case .preview: presentation = .preview
            case .dismiss: dismiss()
            }
        }
    }

    private func dismiss() {
        presentation = nil
        overPopover = false
        dismissedUnderPointer = overTrigger
    }

    @ViewBuilder private var rail: some View {
        if phase.total <= 12 {
            HStack(spacing: 6) {
                ForEach(0..<phase.total, id: \.self) { segment in
                    Rectangle().fill(segment + 1 == phase.current ? DesktopTheme.statusColor(.running)
                        : segment < phase.current ? DesktopTheme.accent : DesktopTheme.line)
                }
            }
            .frame(maxWidth: 360).frame(height: 3)
        } else {
            ProgressView(value: Double(phase.current), total: Double(phase.total))
                .controlSize(.mini).frame(maxWidth: 360)
        }
    }
}

private struct MilestonePlanCallout: View {
    let milestone: String
    let note: String
    let plan: SessionPlan?
    let close: () -> Void

    private var summary: String { plan?.summary ?? "" }
    private var hasSummary: Bool { !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var steps: [String] { plan?.steps.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Label("Plan", systemImage: "list.bullet.clipboard")
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                Text(milestone)
                    .font(.system(.caption, design: .monospaced).weight(.medium))
                    .foregroundStyle(DesktopTheme.statusColor(.running))
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(DesktopTheme.line, in: Capsule())
                Button(action: close) {
                    Image(systemName: "xmark.circle.fill").font(.body).foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("Close plan")
                .accessibilityIdentifier("overview-close-milestone-plan")
            }
            Divider()
            ViewThatFits(in: .vertical) {
                details.fixedSize(horizontal: false, vertical: true)
                ScrollView { details }
            }
            .frame(maxHeight: 340)
        }
        .lineLimit(nil)
        .padding(16)
        .frame(width: 360)
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Reported milestone").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    Text(verbatim: note)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(DesktopTheme.line.opacity(0.4), in: RoundedRectangle(cornerRadius: 7))
            }
            if !hasSummary && steps.isEmpty {
                Text("No plan reported yet.").foregroundStyle(.secondary)
            } else {
                if hasSummary { Markdown(summary) }
                ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                    HStack(alignment: .top, spacing: 8) {
                        Text("\(index + 1)")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .background(DesktopTheme.line.opacity(0.5), in: Circle())
                        Markdown(step).frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .font(.callout)
        .markdownTheme(.autopod)
        .textSelection(.enabled)
    }
}
