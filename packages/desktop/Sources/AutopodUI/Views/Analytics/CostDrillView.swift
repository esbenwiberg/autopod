import AutopodClient
import SwiftUI

// MARK: - CostDrillView

/// Right-pane drill for the Cost card.
struct CostDrillView: View {
    let loadCost: ((Int) async throws -> CostAnalyticsResponse)?
    let onSelectPod: ((String) -> Void)?

    @Environment(\.desktopAnalyticsWindow) private var workspaceDays
    private var days: Int { workspaceDays ?? 30 }

    @State private var costData: CostAnalyticsResponse?
    @State private var costLoadError: String?
    @State private var isLoadingCost = false
    @State private var retryCount = 0

    var body: some View {
        GeometryReader { geo in
            content(width: geo.size.width)
        }
        .background(DesktopAnalyticsBackground())
        .task(id: [days, retryCount]) { await fetchCost() }
    }

    private func content(width: CGFloat) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    Image(systemName: "dollarsign.circle")
                        .foregroundStyle(.secondary)
                    Text("Spend on completed pods")
                        .font(.title3.weight(.semibold))
                    Spacer()
                    if isLoadingCost { ProgressView().controlSize(.small) }
                }

                if let err = costLoadError {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                        Text("Couldn't load cost data: \(err)")
                            .font(.caption)
                            .foregroundStyle(.red)
                        Spacer()
                        Button("Retry") { retryCount += 1 }
                            .font(.caption)
                            .disabled(isLoadingCost)
                    }
                    .padding(10)
                    .background(Color.red.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                }

                if let data = costData {
                    CostCohortSummaryView(total: data.total, compute: data.sandboxCompute, completeness: data.telemetry?.completeness, compact: width < 565)
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), alignment: .topLeading), count: width < 590 ? 1 : 2), alignment: .leading, spacing: 12) {
                        CostPhaseBarSectionView(byPhase: data.byPhase.filter { $0.costUsd > 0 }).desktopAnalyticsPanel()
                        CostDriverSection(cells: data.byProfileModel).desktopAnalyticsPanel()
                    }
                    CostEvidenceDetails(data: data)
                    CostTop10SectionView(top10: data.top10.filter { $0.costUsd > 0 }, onSelectPod: onSelectPod).desktopAnalyticsPanel()
                    if data.waste.total > 0 || data.telemetry?.completeness == "recorded" {
                        CostWasteCalloutView(waste: data.waste).desktopAnalyticsPanel()
                    }
                } else if isLoadingCost {
                    costLoadingSkeleton
                } else if costLoadError == nil && loadCost != nil {
                    Text("No completed pods in the last \(days) days.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(24)
        }
    }

    private func fetchCost() async {
        guard let loadCost, !Task.isCancelled else { return }
        costData = nil
        costLoadError = nil
        isLoadingCost = true
        do {
            let result = try await loadCost(days)
            guard !Task.isCancelled else { return }
            costData = result
        } catch {
            guard !Task.isCancelled else { return }
            costLoadError = error.localizedDescription
        }
        isLoadingCost = false
    }

    private var costLoadingSkeleton: some View {
        VStack(alignment: .leading, spacing: 20) {
            skeletonFraction(0.4, height: 20)
            skeletonFull(height: 28)
            skeletonFraction(0.3, height: 16)
            skeletonFull(height: 80)
            skeletonFraction(0.3, height: 16)
            skeletonFull(height: 120)
        }
    }

    private func skeletonFull(height: CGFloat) -> some View {
        RoundedRectangle(cornerRadius: 4)
            .fill(Color.secondary.opacity(0.12))
            .frame(maxWidth: .infinity)
            .frame(height: height)
    }

    private func skeletonFraction(_ fraction: CGFloat, height: CGFloat) -> some View {
        GeometryReader { geo in
            RoundedRectangle(cornerRadius: 4)
                .fill(Color.secondary.opacity(0.12))
                .frame(width: geo.size.width * fraction, height: height)
        }
        .frame(height: height)
    }
}

struct CostCohortSummaryView: View {
    let total: Double
    let compute: SandboxComputeAnalytics?
    var completeness: String? = nil
    var compact = false

    var computeAmount: String {
        guard let estimate = compute?.estimateUsd else { return "Unavailable" }
        if estimate > 0 && estimate < 0.000001 { return "<$0.000001" }
        return estimate.formatted(.currency(code: "USD").precision(.fractionLength(2...6)))
    }

    var coverage: String {
        guard let compute else { return "Unavailable" }
        return "\(compute.usablePodCount) of \(compute.eligiblePodCount)"
    }

    var modelAmount: String {
        guard total > 0 || completeness == "recorded" else { return "Unavailable" }
        return total.formatted(.currency(code: "USD"))
    }

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), alignment: .topLeading), count: compact ? 1 : 3), alignment: .leading, spacing: 8) {
            metric("Stored model spend", modelAmount, "Telemetry: \(completeness ?? "unavailable") · billing unverified")
            metric("Sandbox estimate", computeAmount, "Observed compute · retail rates")
            metric("Sandbox coverage", coverage, compute.map {
                "Usable estimates · \($0.partialPodCount) partial · \($0.unavailablePodCount) unavailable"
            } ?? "No coverage reported")
        }
    }

    private func metric(_ title: String, _ amount: String, _ note: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.subheadline.weight(.medium))
            Text(amount).font(.title2.weight(.semibold)).monospacedDigit()
            Text(note).font(.caption).foregroundStyle(.secondary)
        }
        .frame(minHeight: 70, alignment: .topLeading)
        .desktopAnalyticsPanel()
    }
}

struct CostWarningGroup: Identifiable {
    var id: String { reason }
    let reason: String
    let pods: [String]

    static func grouped(_ evidence: CostEvidence?, _ telemetry: CostTelemetry?) -> [Self] {
        var reasons: [String: Set<String>] = [:]
        for item in evidence?.diagnostics ?? [] {
            reasons[item.message, default: []].insert(item.podId)
        }
        for item in telemetry?.diagnostics ?? [] {
            reasons["\(item.field): \(item.code)", default: []].insert(item.podId)
        }
        return reasons.map { Self(reason: $0.key, pods: $0.value.sorted()) }.sorted {
            $0.pods.count == $1.pods.count ? $0.reason < $1.reason : $0.pods.count > $1.pods.count
        }
    }
}

private struct CostEvidenceDetails: View {
    let data: CostAnalyticsResponse

    var body: some View {
        let groups = CostWarningGroup.grouped(data.costEvidence, data.telemetry)
        let label = groups.isEmpty ? "Measurement details" : "Measurement details · \(groups.count) warning \(groups.count == 1 ? "reason" : "reasons")"
        DisclosureGroup(label) {
            VStack(alignment: .leading, spacing: 8) {
                if let e = data.costEvidence {
                    Text("Known model estimates: \(e.knownEstimatedCostUsd.formatted(.currency(code: "USD").precision(.fractionLength(2...6)))) · \(e.unavailablePhaseCount) phases unavailable · \(e.conflictingPodCount) pods with conflicting attribution")
                    if e.omittedDiagnosticCount > 0 { Text("\(e.omittedDiagnosticCount) additional diagnostics omitted.") }
                } else { Text("Model cost provenance unavailable.") }
                if let cutoff = data.sandboxCompute?.observationCutoff {
                    Text("Latest sandbox observation: \(cutoff)")
                }
                ForEach(groups) { group in
                    DisclosureGroup("\(group.reason) (\(group.pods.count) \(group.pods.count == 1 ? "pod" : "pods"))") {
                        ForEach(group.pods, id: \.self) { Text($0) }
                    }
                }
            }.font(.caption).textSelection(.enabled).padding(.top, 6)
        }.desktopAnalyticsPanel()
    }
}

// MARK: - CostPhaseBarSectionView

/// Stacked horizontal bar of cost by phase, plus a legend.
/// Uses custom path drawing — Charts framework is not a dependency.
private struct CostPhaseBarSectionView: View {
    let byPhase: [PhaseSegment]

    private static let colors: [String: Color] = [
        "agent_initial": .blue,
        "review": .orange,
        "plan_eval": .purple,
        "advisory": .pink,
        "agent_legacy": .gray,
    ]

    private func phaseColor(_ phase: String) -> Color {
        if let c = Self.colors[phase] { return c }
        if phase.hasPrefix("agent_rework_") { return .teal }
        return .secondary
    }

    /// Collapse agent_rework_N with N > 5 into "agent_rework_6+" when total > 7 segments.
    private var displaySegments: [PhaseSegment] {
        guard byPhase.count > 7 else { return byPhase }
        func isHighRework(_ phase: String) -> Bool {
            guard phase.hasPrefix("agent_rework_") else { return false }
            return Int(phase.dropFirst("agent_rework_".count)).map { $0 > 5 } ?? false
        }
        var result: [PhaseSegment] = []
        var collapsedCost = 0.0
        for seg in byPhase {
            if isHighRework(seg.phase) {
                collapsedCost += seg.costUsd
            } else {
                result.append(seg)
            }
        }
        if collapsedCost > 0 {
            let insertAt = result.lastIndex(where: { $0.phase.hasPrefix("agent_rework_") })
                .map { $0 + 1 }
                ?? result.firstIndex(where: { $0.phase != "agent_initial" })
                ?? result.count
            result.insert(PhaseSegment(phase: "agent_rework_6+", costUsd: collapsedCost), at: insertAt)
        }
        return result
    }

    var body: some View {
        let segments = displaySegments
        let total = segments.reduce(0.0) { $0 + $1.costUsd }
        VStack(alignment: .leading, spacing: 12) {
            Text("Attributed spend by phase")
                .font(.headline)

            if total > 0 {
                GeometryReader { geo in
                    HStack(spacing: 0) {
                        ForEach(segments, id: \.phase) { seg in
                            Rectangle()
                                .fill(phaseColor(seg.phase))
                                .frame(width: max(CGFloat(seg.costUsd / total) * geo.size.width, 1))
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                }
                .frame(height: 24)

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 180))], spacing: 6) {
                    ForEach(segments, id: \.phase) { seg in
                        HStack(spacing: 6) {
                            RoundedRectangle(cornerRadius: 2)
                                .fill(phaseColor(seg.phase))
                                .frame(width: 10, height: 10)
                            Text(seg.phase.replacingOccurrences(of: "_", with: " ").capitalized)
                                .font(.system(.caption, design: .monospaced))
                                .lineLimit(1)
                            Spacer()
                            Text(String(format: "$%.2f", seg.costUsd))
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            } else {
                Text("No positive phase spend recorded.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

private struct CostDriverSection: View {
    let cells: [ProfileModelCell]

    var body: some View {
        let ranked = cells.filter { $0.costUsd > 0 }.sorted { $0.costUsd > $1.costUsd }
        VStack(alignment: .leading, spacing: 10) {
            Text("Top cost drivers").font(.headline)
            Text("Stored model spend by profile and model").font(.caption).foregroundStyle(.secondary)
            if ranked.isEmpty { Text("No positive spend recorded.").font(.caption) }
            rows(Array(ranked.prefix(4)))
            if ranked.count > 4 {
                DisclosureGroup("More drivers (\(ranked.count - 4))") {
                    rows(Array(ranked.dropFirst(4)))
                }
            }
        }
    }

    private func rows(_ cells: [ProfileModelCell]) -> some View {
        ForEach(cells.indices, id: \.self) { index in
            let cell = cells[index]
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(cell.profile).font(.subheadline.weight(.medium))
                    Text(cell.model ?? "Model not recorded").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Text(cell.costUsd.formatted(.currency(code: "USD"))).monospacedDigit()
            }
        }
    }
}

// MARK: - CostTop10SectionView

/// Top-10 most expensive pods — tappable rows that navigate to the pod.
private struct CostTop10SectionView: View {
    let top10: [TopPodEntry]
    let onSelectPod: ((String) -> Void)?

    private func statusColor(_ status: String) -> Color {
        PodStatus(rawValue: status)?.color ?? (status == "rejected" ? .orange : .secondary)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Highest recorded pod spend")
                .font(.headline)

            if top10.isEmpty {
                Text("No positive pod spend recorded.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                VStack(spacing: 0) {
                    ForEach(top10, id: \.podId) { entry in
                        Button {
                            if entry.canOpenLivePod { onSelectPod?(entry.podId) }
                        } label: {
                            podRow(entry)
                        }
                        .buttonStyle(.plain)
                        .disabled(!entry.canOpenLivePod)

                        if entry.podId != top10.last?.podId {
                            Divider().padding(.leading, 12)
                        }
                    }
                }
                .background(Color(nsColor: .controlBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
        }
    }

    private func podRow(_ entry: TopPodEntry) -> some View {
        HStack(spacing: 10) {
            Text(entry.podId).lineLimit(1).truncationMode(.middle)
                .font(.system(.caption, design: .monospaced).weight(.medium))
                .foregroundStyle(.primary)

            Text(entry.profile)
                .font(.caption)
                .lineLimit(1)
                .foregroundStyle(.secondary)

            if let model = entry.model {
                Text(model)
                    .font(.system(.caption2, design: .monospaced))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .foregroundStyle(.tertiary)
            }

            Spacer()

            Text(entry.historyArchived == true ? "Deleted · \(entry.finalStatus)" : entry.finalStatus)
                .font(.system(.caption2).weight(.medium))
                .padding(.horizontal, 5)
                .padding(.vertical, 2)
                .background(statusColor(entry.finalStatus).opacity(0.08))
                .foregroundStyle(statusColor(entry.finalStatus).opacity(0.85))
                .clipShape(RoundedRectangle(cornerRadius: 4))

            Text(String(format: "$%.2f", entry.costUsd))
                .font(.system(.caption, design: .monospaced).weight(.semibold))
                .monospacedDigit()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .contentShape(Rectangle())
    }
}

// MARK: - CostWasteCalloutView

/// Passive callout card showing strict-waste cost (killed / failed / rejected pods).
private struct CostWasteCalloutView: View {
    let waste: WasteSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Stored spend on unsuccessful pods")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
            Text(String(format: "$%.2f", waste.total))
                .font(.title2.weight(.semibold))
            Text("across \(waste.podCount) pod\(waste.podCount == 1 ? "" : "s")")
                .font(.footnote)
                .foregroundStyle(.secondary)
            Text("Pods that ended killed, failed, or rejected")
                .font(.caption2)
                .foregroundStyle(.tertiary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
