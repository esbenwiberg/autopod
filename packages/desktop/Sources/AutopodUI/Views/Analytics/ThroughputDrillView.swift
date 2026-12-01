import AutopodClient
import Charts
import SwiftUI

// MARK: - Cached ISO formatters

nonisolated(unsafe) private let _tputIsoFullFmt: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()
nonisolated(unsafe) private let _tputIsoBasicFmt = ISO8601DateFormatter()

// MARK: - ThroughputDrillView

/// Right-pane drill for the Throughput card.
struct ThroughputDrillView: View {
    let load: ((Int) async throws -> ThroughputAnalyticsResponse)?
    let onSelectPod: ((String) -> Void)?

    @State private var response: ThroughputAnalyticsResponse?
    @Environment(\.desktopAnalyticsWindow) private var workspaceDays
    @State private var localDays: Int = 30
    private var days: Int { workspaceDays ?? localDays }
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var completions = ThroughputCompletions(cohort: [])
    @State private var parsedQueueDepth: [(date: Date, max: Double, mean: Double)] = []

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                headerRow

                if let err = loadError {
                    ThroughputInlineErrorBanner(message: "Couldn't load throughput data: \(err)")
                }

                if isLoading && response == nil {
                    ProgressView()
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.top, 40)
                } else if let response {
                    DesktopAnalyticsColumns {
                        ThroughputHourlyChart(completions: completions, truncated: response.cohortTruncated)
                            .desktopAnalyticsPanel()
                        heatmapSection.desktopAnalyticsPanel()
                        queueDepthSection.desktopAnalyticsPanel()
                        timeInStatusSection.desktopAnalyticsPanel()
                        ThroughputDeliveryRecoverySection(evidence: response.deliveryRecovery)
                            .desktopAnalyticsPanel()
                    }
                }
            }
            .padding(24)
        }
        .background(DesktopAnalyticsBackground())
        .task(id: days) { await fetchData() }
    }

    // MARK: - Header

    private var headerRow: some View {
        HStack(spacing: 8) {
            Image(systemName: "speedometer")
                .foregroundStyle(.secondary)
            Text("Throughput Analytics")
                .font(.title3.weight(.semibold))
            Spacer()
            if isLoading { ProgressView().controlSize(.small) }
            if workspaceDays == nil { daysPicker }
        }
    }

    private var daysPicker: some View {
        Picker("Days", selection: $localDays) {
            Text("7d").tag(7)
            Text("14d").tag(14)
            Text("30d").tag(30)
            Text("60d").tag(60)
            Text("90d").tag(90)
        }
        .pickerStyle(.menu)
        .labelsHidden()
        .frame(width: 70)
    }

    // MARK: - Section 1: Heatmap

    private var heatmapSection: some View {
        ThroughputHeatmapSectionView(
            grid: completions.grid,
            days: days,
            cohortTruncated: response?.cohortTruncated ?? false,
            onSelectPod: onSelectPod
        )
    }

    // MARK: - Section 2: Queue depth

    private var queueDepthSection: some View {
        ThroughputQueueDepthSectionView(
            buckets: parsedQueueDepth,
            days: days
        )
    }

    // MARK: - Section 3: Time in status

    private var timeInStatusSection: some View {
        ThroughputTimeInStatusSectionView(
            timeInStatus: response?.timeInStatus ?? [],
            days: days
        )
    }

    // MARK: - Fetch

    private func fetchData() async {
        guard let load else { return }
        isLoading = true
        defer { if !Task.isCancelled { isLoading = false } }
        do {
            let r = try await load(days)
            guard !Task.isCancelled else { return }
            response = r
            completions = ThroughputCompletions(cohort: r.cohort)
            parsedQueueDepth = r.queueDepth.compactMap { b in
                guard let date = _tputIsoBasicFmt.date(from: b.hour) else { return nil }
                return (date: date, max: b.max, mean: b.mean)
            }
            loadError = nil
        } catch {
            guard !Task.isCancelled else { return }
            loadError = error.localizedDescription
        }
    }
}

struct ThroughputDeliveryRecoverySection: View {
    let evidence: DeliveryRecoveryAnalytics?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Delivery & recovery").font(.headline)
            if let evidence {
                Text("\(evidence.taskCount) logical tasks with a terminal pod in this window")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if evidence.unlinkedPods > 0 {
                    Text("\(evidence.unlinkedPods) terminal pods without a verified task link")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                ForEach(evidence.waits, id: \.kind) { wait in
                    if let title = wait.throughputTitle {
                        VStack(alignment: .leading, spacing: 2) {
                            LabeledContent(title, value: wait.throughputDuration)
                            Text(wait.throughputCoverage)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                Text("Wait totals cover the selected window. Conflicting intervals are excluded.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Divider()
                LabeledContent("Verified recovery without more coding", value: evidence.recoveredWithoutCoding.formatted())
                LabeledContent("Tasks with a verified budget stop", value: evidence.verifiedBudgetStops.formatted())
                LabeledContent("Tasks with a linked PR repair", value: evidence.linkedPrRepairs.formatted())
                Text("Coding runs recorded for \(evidence.tasksWithCodingEvidence) of \(evidence.taskCount) tasks")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Text("Delivery and recovery evidence unavailable from this daemon.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

extension DeliveryWaitEvidence {
    var throughputTitle: String? {
        switch kind {
        case "human": "Human approval or input"
        case "queueProvisioning": "Queue and provisioning"
        case "validation": "Validation"
        case "pullRequest": "PR wait (including external gates)"
        default: nil
        }
    }

    var throughputDuration: String {
        guard let measuredSeconds else { return "Unknown" }
        if measuredSeconds > 0 && measuredSeconds < 1 { return "<1s" }
        return formatMttmSeconds(measuredSeconds) ?? "0s"
    }

    var throughputCoverage: String {
        if incompleteTasks == 0 { return "\(measuredTasks) tasks measured" }
        return "\(measuredTasks) tasks measured · \(incompleteTasks) with incomplete evidence"
    }
}

// MARK: - Heatmap cell data

struct HeatmapCellData {
    let pods: [ThroughputCohortPod]
    var count: Int { pods.count }
}

// MARK: - Heatmap grid builder

struct ThroughputCompletions {
    let grid: [[HeatmapCellData]]
    let hourlyCounts: [Int]
    let timeZone: TimeZone

    init(cohort: [ThroughputCohortPod], calendar: Calendar = .current) {
        timeZone = calendar.timeZone
        let cells = buildHeatmapGrid(from: cohort, calendar: calendar)
        grid = cells
        hourlyCounts = (0..<24).map { hour in cells.reduce(0) { $0 + $1[hour].count } }
    }

    var busiestHours: [Int] {
        guard let peak = hourlyCounts.max(), peak > 0 else { return [] }
        return hourlyCounts.indices.filter { hourlyCounts[$0] == peak }
    }

    var peakSummary: String {
        let hours = busiestHours
        guard let first = hours.first else { return "No pods finished in this window." }
        let count = hourlyCounts[first]
        let pods = count == 1 ? "pod" : "pods"
        if hours.count == 1 { return "Busiest hour: \(Self.label(first)) · \(count) \(pods)" }
        return "Busiest hours: \(hours.map(Self.label).joined(separator: ", ")) · \(count) \(pods) each"
    }

    static func label(_ hour: Int) -> String { String(format: "%02d:00", hour) }
}

private struct ThroughputHourlyChart: View {
    let completions: ThroughputCompletions
    let truncated: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Completions by hour").font(.headline)
            Text("\(completions.hourlyCounts.reduce(0, +)) finished pods · Local time (\(completions.timeZone.identifier))")
                .font(.caption).foregroundStyle(.secondary)
            if !completions.busiestHours.isEmpty {
                Chart(completions.hourlyCounts.indices, id: \.self) { hour in
                    BarMark(x: .value("Hour", hour), y: .value("Pods", completions.hourlyCounts[hour]))
                        .foregroundStyle(Color.accentColor)
                        .accessibilityLabel(ThroughputCompletions.label(hour))
                        .accessibilityValue("\(completions.hourlyCounts[hour]) pods")
                }
                .chartXScale(domain: -0.5...23.5)
                .chartXAxis {
                    AxisMarks(values: [0, 6, 12, 18, 23]) { value in
                        AxisTick()
                        if let hour = value.as(Int.self) {
                            AxisValueLabel { Text(ThroughputCompletions.label(hour)) }
                        }
                    }
                }
                .chartYAxis { AxisMarks(values: .automatic(minimumStride: 1, desiredCount: 4)) }
                .frame(height: 140)
            }
            Text(completions.peakSummary).font(.caption.weight(.medium))
            if truncated {
                Text("Showing the most recent 5,000 pods.").font(.caption2).foregroundStyle(.secondary)
            }
        }
    }
}

private func buildHeatmapGrid(from cohort: [ThroughputCohortPod], calendar cal: Calendar) -> [[HeatmapCellData]] {
    var buckets = [String: [ThroughputCohortPod]]()

    for pod in cohort {
        let date = _tputIsoFullFmt.date(from: pod.completedAt) ?? _tputIsoBasicFmt.date(from: pod.completedAt)
        guard let date else { continue }
        let comps = cal.dateComponents([.weekday, .hour], from: date)
        guard let weekday = comps.weekday, let hour = comps.hour else { continue }
        let key = "\(weekday - 1)-\(hour)"  // weekday: 1=Sun → 0-based
        buckets[key, default: []].append(pod)
    }

    return (0..<7).map { day in
        (0..<24).map { hour in
            let pods = (buckets["\(day)-\(hour)"] ?? []).sorted { $0.completedAt > $1.completedAt }
            return HeatmapCellData(pods: pods)
        }
    }
}

// MARK: - Section 1: Heatmap view

private struct ThroughputHeatmapSectionView: View {
    let grid: [[HeatmapCellData]]  // [day][hour]
    let days: Int
    let cohortTruncated: Bool
    let onSelectPod: ((String) -> Void)?

    @State private var expandedCellKey: String?

    private let dayLabels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    private let cellSize: CGFloat = 28

    private var maxCount: Int {
        grid.flatMap { $0 }.map(\.count).max() ?? 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Hour × Day Heatmap")
                .font(.headline)

            if grid.flatMap({ $0 }).allSatisfy({ $0.count == 0 }) {
                Text("No completed pods in last \(days) days.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    heatmapGrid
                }

                if let key = expandedCellKey,
                   let (day, hour) = parseCellKey(key),
                   day < grid.count, hour < grid[day].count {
                    cellExpansionView(cell: grid[day][hour], day: day, hour: hour)
                }

                if cohortTruncated {
                    Text("Showing the most recent 5,000 pods.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var heatmapGrid: some View {
        VStack(alignment: .leading, spacing: 3) {
            // Hour header row
            HStack(spacing: 3) {
                Text("").frame(width: 36)
                ForEach(0..<24, id: \.self) { hour in
                    Text(hour % 6 == 0 ? "\(hour)" : "")
                        .font(.system(size: 9))
                        .foregroundStyle(.secondary)
                        .frame(width: cellSize, alignment: .leading)
                }
            }
            // Day rows
            ForEach(0..<7, id: \.self) { day in
                HStack(spacing: 3) {
                    Text(dayLabels[day])
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 36, alignment: .leading)
                    ForEach(0..<24, id: \.self) { hour in
                        heatmapCell(day: day, hour: hour)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func heatmapCell(day: Int, hour: Int) -> some View {
        if day < grid.count, hour < grid[day].count {
            let cell = grid[day][hour]
            let key = cellKey(day: day, hour: hour)
            let isExpanded = expandedCellKey == key
            let opacity = cell.count > 0 ? Double(cell.count) / Double(max(maxCount, 1)) : 0
            Button {
                guard cell.count > 0 else { return }
                expandedCellKey = isExpanded ? nil : key
            } label: {
                ZStack {
                    RoundedRectangle(cornerRadius: 3)
                        .fill(
                            cell.count > 0
                                ? Color.accentColor.opacity(max(0.08 + opacity * 0.92, 0.08))
                                : Color(nsColor: .separatorColor).opacity(0.12)
                        )
                    if cell.count > 0 {
                        Text("\(cell.count)")
                            .font(.system(size: 8, weight: .medium))
                            .foregroundStyle(opacity > 0.6 ? .white : .primary)
                    }
                    if isExpanded {
                        RoundedRectangle(cornerRadius: 3)
                            .stroke(Color.accentColor, lineWidth: 1.5)
                    }
                }
                .frame(width: cellSize, height: cellSize)
            }
            .buttonStyle(.plain)
            .disabled(cell.count == 0)
        } else {
            Color.clear.frame(width: cellSize, height: cellSize)
        }
    }

    @ViewBuilder
    private func cellExpansionView(cell: HeatmapCellData, day: Int, hour: Int) -> some View {
        let shown = Array(cell.pods.prefix(10))
        let overflow = cell.count - shown.count
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("\(dayLabels[day]) \(String(format: "%02d:00", hour)) — \(cell.count) pod\(cell.count == 1 ? "" : "s")")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button { expandedCellKey = nil } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)

            Divider()

            ForEach(shown, id: \.podId) { pod in
                podRow(pod)
                Divider()
            }
            if overflow > 0 {
                Text("+ \(overflow) more")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 6)
                    .padding(.horizontal, 10)
            }
        }
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private func podRow(_ pod: ThroughputCohortPod) -> some View {
        Button { onSelectPod?(pod.podId) } label: {
            HStack(spacing: 10) {
                Text(String(pod.podId.prefix(8)))
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.blue)
                Text(pod.profile)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                if pod.historyArchived == true { Text("Deleted · retained").font(.caption2).foregroundStyle(.secondary) }
                Spacer()
                throughputStatusBadge(pod.status)
                Text(analyticsRelativeDate(pod.completedAt))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 10)
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
        .disabled(pod.historyArchived == true)
    }

    private func throughputStatusBadge(_ status: ThroughputPodStatus) -> some View {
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

    private func cellKey(day: Int, hour: Int) -> String { "\(day)-\(hour)" }

    private func parseCellKey(_ key: String) -> (Int, Int)? {
        let parts = key.split(separator: "-")
        guard parts.count == 2, let d = Int(parts[0]), let h = Int(parts[1]) else { return nil }
        return (d, h)
    }
}

// MARK: - Section 2: Queue depth chart

private struct ThroughputQueueDepthSectionView: View {
    let buckets: [(date: Date, max: Double, mean: Double)]
    let days: Int

    private var hasData: Bool {
        buckets.contains { $0.max > 0 || $0.mean > 0 }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Queue Depth")
                .font(.headline)

            if !hasData {
                Text("No queue history in last \(days) days.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Chart {
                    ForEach(buckets.indices, id: \.self) { i in
                        let b = buckets[i]
                        AreaMark(
                            x: .value("Hour", b.date),
                            y: .value("Mean depth", b.mean)
                        )
                        .foregroundStyle(Color.accentColor.opacity(0.2))
                        LineMark(
                            x: .value("Hour", b.date),
                            y: .value("Max depth", b.max)
                        )
                        .foregroundStyle(Color.accentColor)
                        .lineStyle(StrokeStyle(lineWidth: 1.5))
                    }
                }
                .chartXAxis {
                    AxisMarks(values: .stride(by: .day)) {
                        AxisGridLine()
                        AxisValueLabel(format: .dateTime.month(.abbreviated).day())
                    }
                }
                .chartYAxisLabel("Pods in queue")
                .frame(height: 140)

                HStack(spacing: 12) {
                    legendDot(Color.accentColor, label: "Max")
                    legendDot(Color.accentColor.opacity(0.4), label: "Mean")
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
        }
    }

    private func legendDot(_ color: Color, label: String) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text(label)
        }
    }
}

// MARK: - Section 3: Time-in-status box plot

private struct ThroughputTimeInStatusSectionView: View {
    let timeInStatus: [TimeInStatusBox]
    let days: Int

    private var allEmpty: Bool {
        timeInStatus.allSatisfy { $0.sampleCount == 0 }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Time in Status")
                .font(.headline)

            if allEmpty {
                Text("No status-transition history in last \(days) days.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Chart {
                    ForEach(timeInStatus, id: \.status) { box in
                        let label = box.status.rawValue
                        if box.sampleCount > 0 {
                            // Box: p25 → p75
                            BarMark(
                                xStart: .value("P25", box.p25),
                                xEnd: .value("P75", box.p75),
                                y: .value("Status", label)
                            )
                            .foregroundStyle(Color.accentColor.opacity(0.5))

                            // Median line
                            RuleMark(
                                x: .value("P50", box.p50),
                                yStart: .value("Status", label),
                                yEnd: .value("Status", label)
                            )
                            .foregroundStyle(Color.accentColor)
                            .lineStyle(StrokeStyle(lineWidth: 2))

                            // Whisker: p75 → p90
                            RuleMark(
                                xStart: .value("P75", box.p75),
                                xEnd: .value("P90", box.p90),
                                y: .value("Status", label)
                            )
                            .foregroundStyle(Color.accentColor.opacity(0.6))
                            .lineStyle(StrokeStyle(lineWidth: 1.5))

                            // Max marker
                            PointMark(
                                x: .value("Max", box.max),
                                y: .value("Status", label)
                            )
                            .foregroundStyle(Color.accentColor.opacity(0.7))
                            .symbolSize(30)
                        }
                    }
                }
                .chartXAxis {
                    AxisMarks { value in
                        AxisGridLine()
                        AxisValueLabel {
                            if let s = value.as(Double.self) {
                                Text(formatSecondsAxis(s))
                            }
                        }
                    }
                }
                .frame(height: CGFloat(timeInStatus.count) * 48 + 20)

                // Per-row sample counts
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(timeInStatus, id: \.status) { box in
                        let label = box.status.rawValue
                        HStack(spacing: 6) {
                            Text(label)
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(.secondary)
                            Text("n=\(box.sampleCount)")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                            if box.sampleCount == 0 {
                                Text("—")
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            } else if let mttm = formatMttmSeconds(box.p50) {
                                Text("median \(mttm)")
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }
                }
            }
        }
    }

    private func formatSecondsAxis(_ s: Double) -> String {
        if s >= 3600 { return "\(Int(s / 3600))h" }
        if s >= 60 { return "\(Int(s / 60))m" }
        return "\(Int(s))s"
    }
}

// MARK: - Inline error banner

private struct ThroughputInlineErrorBanner: View {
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

// MARK: - Preview

#Preview("ThroughputDrillView — loading") {
    ThroughputDrillView(load: nil, onSelectPod: nil)
        .frame(width: 380, height: 700)
}
