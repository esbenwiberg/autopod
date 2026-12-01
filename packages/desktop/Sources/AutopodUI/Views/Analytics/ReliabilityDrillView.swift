import AutopodClient
import Charts
import SwiftUI

// MARK: - ReliabilityDrillView

/// Right-pane drill for Outcome Quality.
struct ReliabilityDrillView: View {
    let loadReliability: ((Int) async throws -> ReliabilityAnalyticsResponse)?
    let onSelectPod: ((String) -> Void)?

    @Environment(\.desktopAnalyticsWindow) private var workspaceDays
    private var days: Int { workspaceDays ?? 30 }

    @State private var data: ReliabilityAnalyticsResponse?
    @State private var loadError: String?
    @State private var isLoading = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.shield")
                        .foregroundStyle(.secondary)
                    Text("Outcome Quality Analytics")
                        .font(.title3.weight(.semibold))
                    Spacer()
                    if isLoading { ProgressView().controlSize(.small) }
                }

                if let err = loadError {
                    InlineErrorBanner(message: "Couldn't load outcome-quality data: \(err)")
                }

                if let d = data {
                    ReliabilityDetailContent(data: d, onSelectPod: onSelectPod)
                } else if isLoading {
                    ProgressView("Loading outcome quality…")
                } else if loadError == nil {
                    ContentUnavailableView("Outcome-quality data unavailable", systemImage: "chart.bar")
                }
            }
            .padding(24)
        }
        .background(DesktopAnalyticsBackground())
        .task(id: days) { await fetchData() }
    }

    private func fetchData() async {
        guard let loadReliability else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            data = try await loadReliability(days)
            loadError = nil
        } catch {
            loadError = error.localizedDescription
        }
    }

    private var skeletonPlaceholder: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(0..<4, id: \.self) { _ in
                RoundedRectangle(cornerRadius: 6)
                    .fill(Color(nsColor: .separatorColor).opacity(0.5))
                    .frame(height: 40)
            }
        }
    }
}

struct ReliabilityDetailContent: View {
    let data: ReliabilityAnalyticsResponse
    let onSelectPod: ((String) -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            QualityImpactSectionView(impact: data.qualityImpact)
            if data.stageFailures.count >= data.funnel.bands.count / 2 {
                DesktopAnalyticsColumns { lifecycleSections }
            } else {
                // A short stage chart should not leave half a funnel-height row empty.
                lifecycleSections
            }
            ReliabilityProfileHeatmapSectionView(profileHeatmap: data.profileHeatmap)
                .desktopAnalyticsPanel()
            ReliabilitySummaryCalloutView(data: data)
        }
    }

    @ViewBuilder private var lifecycleSections: some View {
        ReliabilityFunnelSectionView(funnel: data.funnel, onSelectPod: onSelectPod)
            .desktopAnalyticsPanel()
        ReliabilityStageFailureSectionView(stageFailures: data.stageFailures)
            .desktopAnalyticsPanel()
    }
}

extension ReliabilityAnalyticsResponse {
    var qualityImpactHeadline: String? {
        guard let qualityImpact, qualityImpact.caughtBeforePr > 0 else { return nil }
        return qualityImpact.caughtBeforePr.formatted()
    }

    var outcomeQualityCardValue: String {
        qualityImpactHeadline ??
            (summary.totalPodsInWindow > 0 ? String(format: "%.0f%%", firstPassRate * 100) : "—")
    }

    var outcomeQualityCardSubline: String? {
        if qualityImpactHeadline != nil { return "Tasks with blocking failures caught before PR" }
        return summary.totalPodsInWindow > 0 ? "First validation passed, with no rework" : nil
    }
}

extension QualityImpact {
    var postPrFirstFailuresLabel: String {
        postPrFirstFailures?.formatted() ?? "Unsupported"
    }
}

struct QualityImpactSectionView: View {
    let impact: QualityImpact?

    var body: some View {
        if let impact {
            VStack(alignment: .leading, spacing: 8) {
                Text("Quality impact").font(.headline)
                Text("\(impact.totalTasks) distinct PR-output tasks created in the window, including linked executions")
                    .font(.caption).foregroundStyle(.secondary)
                    .help("From \(impact.from) through \(impact.through) (UTC)")
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 165), alignment: .topLeading)], alignment: .leading, spacing: 10) {
                    if impact.totalTasks > 0 {
                        metric("Blocking failures caught before PR", impact.caughtBeforePr.formatted())
                        metric("Fixed and passing before PR", impact.recoveredBeforePr.formatted())
                        metric("First-pass tasks delivered to PR", impact.firstPassTasks.formatted())
                        metric("Still blocked before ordinary PR", impact.stillBlocked.formatted())
                        metric("Unknown timing or outcome", impact.unknown.formatted())
                    }
                    metric("First failures after PR", impact.postPrFirstFailuresLabel)
                }
                if impact.totalTasks > 0 {
                    Text("The catch count includes tasks still blocked before publication.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if impact.postPrFirstFailures == nil {
                    Text("Retained CI and PR review evidence does not establish when the first failure occurred.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }.desktopAnalyticsPanel()
        } else {
            Text("Quality impact is unavailable from this daemon.")
                .font(.callout).foregroundStyle(.secondary)
        }
    }

    private func metric(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value).font(.headline).monospacedDigit()
            Text(title).font(.caption).foregroundStyle(.secondary)
        }
    }
}

// MARK: - Inline error banner

private struct InlineErrorBanner: View {
    let message: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .foregroundStyle(.red)
            Text(message)
                .font(.caption)
                .foregroundStyle(.red)
            Spacer()
        }
        .padding(10)
        .background(Color.red.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

// MARK: - Section 1: Funnel

private struct ReliabilityFunnelSectionView: View {
    let funnel: ReliabilityFunnel
    let onSelectPod: ((String) -> Void)?

    @State private var expandedDrops: Set<String> = []

    private var isEmpty: Bool { funnel.bands.allSatisfy { $0.count == 0 } }
    /// Pre-derived once per render so both bandRow and dropArrow avoid repeated O(n) passes.
    private var dropsByBand: [FunnelBand: [DropEntry]] {
        Dictionary(grouping: funnel.drops, by: \.from)
    }

    var body: some View {
        let maxCount = funnel.bands.map(\.count).max() ?? 1
        let dropsMap = dropsByBand

        return VStack(alignment: .leading, spacing: 8) {
            Text("Lifecycle Funnel")
                .font(.headline)

            if isEmpty {
                Text("No terminal pods in window.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(funnel.bands, id: \.band) { band in
                    bandRow(band, maxCount: maxCount, drops: dropsMap[band.band] ?? [])
                }
                ForEach(funnel.drops) { drop in
                    dropDisclosure(drop)
                }
            }
        }
    }

    private func bandRow(_ band: BandCount, maxCount: Int, drops: [DropEntry]) -> some View {
        let fraction = CGFloat(band.count) / CGFloat(max(maxCount, 1))
        return HStack(spacing: 4) {
            Text("\(band.band.rawValue) (\(band.count))")
                .font(.system(.caption, design: .monospaced).weight(.medium))
                .padding(.horizontal, 8)
            Spacer(minLength: 0)
            ForEach(drops) { drop in dropArrow(drop) }
        }
        .frame(height: 27)
        .background {
            GeometryReader { geo in
                RoundedRectangle(cornerRadius: 5)
                    .fill(Color.accentColor.opacity(0.18))
                    .frame(width: geo.size.width * fraction)
            }
        }
    }

    private func dropArrow(_ drop: DropEntry) -> some View {
        let color: Color = drop.to == .failed ? .red : .secondary
        let key = dropKey(drop)

        return Button {
            if expandedDrops.contains(key) {
                expandedDrops.remove(key)
            } else {
                expandedDrops.insert(key)
            }
        } label: {
            Text("→ \(drop.to.rawValue) (\(drop.count))").fixedSize()
                .font(.caption2.weight(.medium))
                .foregroundStyle(color)
                .padding(.horizontal, 6)
                .padding(.vertical, 3)
                .background(color.opacity(0.1))
                .clipShape(RoundedRectangle(cornerRadius: 4))
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private func dropDisclosure(_ drop: DropEntry) -> some View {
        if expandedDrops.contains(dropKey(drop)) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(drop.topPods, id: \.podId) { entry in
                    dropPodRow(entry)
                    Divider()
                }
                if drop.overflow > 0 {
                    Text("+ \(drop.overflow) more")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(.vertical, 6)
                        .padding(.horizontal, 4)
                }
            }
            .padding(.vertical, 4)
            .background(Color(nsColor: .controlBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .padding(.bottom, 8)
        }
    }

    private func dropPodRow(_ entry: DropPodEntry) -> some View {
        Button {
            onSelectPod?(entry.podId)
        } label: {
            HStack(spacing: 10) {
                Text(String(entry.podId.prefix(8)))
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.blue)
                Text(entry.profile)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                if entry.historyArchived == true { Text("Deleted · retained").font(.caption2).foregroundStyle(.secondary) }
                Spacer()
                finalStatusBadge(entry.finalStatus)
                Text(analyticsRelativeDate(entry.completedAt))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 8)
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
        .disabled(entry.historyArchived == true)
    }

    private func finalStatusBadge(_ status: FinalStatus) -> some View {
        let (label, color): (String, Color) = switch status {
        case .complete: ("complete", .green)
        case .failed:   ("failed", .red)
        case .killed:   ("killed", .secondary)
        }
        return Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(color.opacity(0.12))
            .clipShape(RoundedRectangle(cornerRadius: 4))
    }

    private func dropKey(_ drop: DropEntry) -> String {
        "\(drop.from.rawValue)-\(drop.to.rawValue)"
    }
}

// MARK: - Section 2: Stage failure bar chart

private struct ReliabilityStageFailureSectionView: View {
    let stageFailures: [StageFailureRow]

    var body: some View {
        let sorted = stageFailures.sorted { $0.failureRate > $1.failureRate }

        return VStack(alignment: .leading, spacing: 8) {
            Text("Stage Failure Rates")
                .font(.headline)

            if stageFailures.allSatisfy({ $0.podsRan == 0 }) {
                Text("No validation data.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Chart(sorted, id: \.stage) { row in
                    BarMark(
                        x: .value("Failure rate", row.failureRate),
                        y: .value("Stage", row.stage.rawValue)
                    )
                    .foregroundStyle(Color.red.opacity(0.75))
                    .annotation(position: .trailing, alignment: .leading) {
                        Text("\(row.podsFailed)/\(row.podsRan)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                .chartXScale(domain: 0...1)
                .chartXAxis {
                    AxisMarks(values: [0, 0.25, 0.5, 0.75, 1.0]) {
                        AxisGridLine()
                        AxisValueLabel(format: FloatingPointFormatStyle<Double>.Percent())
                    }
                }
                .frame(height: CGFloat(sorted.count) * 32 + 20)
            }
        }
    }
}

// MARK: - Section 3: Profile heatmap

private struct ReliabilityProfileHeatmapSectionView: View {
    let profileHeatmap: [ProfileHeatmapRow]

    private let stages = ValidationStage.allCases

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Profile × Stage Heatmap")
                .font(.headline)

            if profileHeatmap.isEmpty {
                Text("No profile data.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ViewThatFits(in: .horizontal) {
                    heatmapGrid
                    ScrollView(.horizontal) { heatmapGrid }
                }
            }
        }
    }

    private var heatmapGrid: some View {
        let columns: [GridItem] = [GridItem(.fixed(140), spacing: 4)] + stages.map { _ in
            GridItem(.flexible(minimum: 64), spacing: 4)
        }
        return LazyVGrid(columns: columns, spacing: 4) {
            // Header row
            Text("Profile")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(stages, id: \.self) { stage in
                Text(stage.rawValue)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .center)
            }

            // Body rows
            ForEach(profileHeatmap, id: \.profile) { row in
                Text(row.profile)
                    .font(.caption.weight(.medium))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ForEach(stages, id: \.self) { stage in
                    heatmapCell(row: row, stage: stage)
                }
            }
        }
        .frame(minWidth: 140 + CGFloat(stages.count) * 68)
    }

    private func heatmapCell(row: ProfileHeatmapRow, stage: ValidationStage) -> some View {
        Group {
            if let cell = row.stages.first(where: { $0.stage == stage }), cell.podsRan > 0 {
                VStack(spacing: 1) {
                    Text("\(Int(cell.failureRate * 100))%")
                        .font(.caption2.weight(.semibold))
                    Text("\(cell.podsFailed)/\(cell.podsRan)")
                        .font(.system(size: 9))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 40)
                .background(Color.red.opacity(min(cell.failureRate * 1.2, 1.0)))
                .clipShape(RoundedRectangle(cornerRadius: 4))
            } else {
                Text("—")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .frame(maxWidth: .infinity, minHeight: 40)
                    .background(Color(nsColor: .separatorColor).opacity(0.15))
                    .clipShape(RoundedRectangle(cornerRadius: 4))
            }
        }
    }
}

// MARK: - Section 4: Summary callout

private struct ReliabilitySummaryCalloutView: View {
    let data: ReliabilityAnalyticsResponse

    private var summary: ReliabilitySummary { data.summary }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Summary")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .textCase(.uppercase)

            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Top failure stage")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(summary.topFailureStage.map { $0.rawValue.capitalized } ?? "All clear")
                        .font(.title2.weight(.bold))
                        .foregroundStyle(summary.topFailureStage == nil ? .green : .red)
                }

                Divider().frame(height: 44)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Avg reworks")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(String(format: "%.2f", summary.avgReworkCount))
                        .font(.title2.weight(.bold))
                        .monospacedDigit()
                }

                Divider().frame(height: 44)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Pods in window")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text("\(summary.totalPodsInWindow)")
                        .font(.title2.weight(.bold))
                        .monospacedDigit()
                }
            }
            if summary.totalPodsInWindow > 0 {
                Divider()
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("First validation passed, with no rework")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Text(data.firstPassRate.formatted(.percent.precision(.fractionLength(0))))
                            .font(.title2.weight(.bold))
                        Text(String(format: "%+.1f pp vs prior window", data.firstPassRateDelta.value))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    CardSparklineView(values: data.firstPassRateSparkline.map(\.rate))
                        .frame(width: 110, height: 36)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }
}
