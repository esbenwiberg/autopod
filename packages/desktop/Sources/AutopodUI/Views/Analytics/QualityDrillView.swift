import AutopodClient
import Charts
import SwiftUI

// MARK: - Band enum

enum QualityBand: String, CaseIterable {
    case all, red, yellow, green

    var label: String {
        switch self {
        case .all:    return "All"
        case .red:    return "Red <60"
        case .yellow: return "Yellow 60–79"
        case .green:  return "Green 80+"
        }
    }

    func matches(score: Int) -> Bool {
        switch self {
        case .all:    return true
        case .red:    return score < 60
        case .yellow: return score >= 60 && score < 80
        case .green:  return score >= 80
        }
    }
}

// MARK: - QualityDrillView

extension QualityAnalyticsResponse {
    var processHealthCardValue: String {
        guard let counts = coverage?.counts else {
            return "\(summary.totalPodsScored) scored rows"
        }
        return "\(counts.scored) / \(counts.eligible)"
    }

    var processHealthCardSubline: String {
        coverage == nil
            ? "Eligible pod count unavailable"
            : "Comparable v\(summary.algorithmVersion ?? 3) scores / eligible pods"
    }
}

extension ProcessHealthCoverageCounts {
    var interruptionSummary: String {
        let signal = blockingInterruptions
        let unknown = eligible - signal.known
        return "\(signal.affected) of \(signal.known) known pods · \(unknown) unknown · \(eligible) eligible"
    }
}

/// Right-pane drill for coverage and comparable persisted scores.
struct QualityDrillView: View {
    /// Called with the current `days` value when the view loads or days changes.
    let load: (Int) async throws -> QualityAnalyticsResponse
    let onSelectPod: ((String) -> Void)?

    @State private var loadedResponse: QualityAnalyticsResponse?
    @State private var loadedDays: Int?
    @State private var selectedBand: QualityBand = .all
    @Environment(\.desktopAnalyticsWindow) private var workspaceDays
    @State private var localDays: Int = 30
    private var days: Int { workspaceDays ?? localDays }
    private var response: QualityAnalyticsResponse? { loadedDays == days ? loadedResponse : nil }
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var sortOrder: [KeyPathComparator<PodQualityScore>] = [
        KeyPathComparator(\.sortableScore, order: .reverse)
    ]

    // MARK: - Computed filtered state

    private var filteredScores: [PodQualityScore] {
        guard let r = response else { return [] }
        guard selectedBand != .all else { return r.scores }
        return r.scores.filter { score in
            score.score.map { selectedBand.matches(score: $0) } ?? false
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                headerRow

                if let err = loadError {
                    Text("Couldn't load process-health data: \(err)")
                        .font(.caption)
                        .foregroundStyle(.red)
                }

                if isLoading && response == nil {
                    ProgressView()
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.top, 40)
                } else if let r = response {
                    coverageSection(r).desktopAnalyticsPanel()
                    if r.summary.totalPodsScored == 0 {
                        Text("No comparable v\(r.summary.algorithmVersion ?? 3) rows in the score comparison.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Text("Score comparison · \(r.summary.totalPodsScored) comparable persisted rows")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        bandChips
                        DesktopAnalyticsColumns {
                            histogramSection(r).desktopAnalyticsPanel()
                            reasonTilesSection.desktopAnalyticsPanel()
                            scoresTableSection.desktopAnalyticsPanel()
                        }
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
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "speedometer")
                    .foregroundStyle(.secondary)
                Text("Process Health Analytics")
                    .font(.title3.weight(.semibold))
                Spacer()
                if isLoading { ProgressView().controlSize(.small) }
            }
            if workspaceDays == nil { daysPicker }
        }
    }

    private func coverageSection(_ r: QualityAnalyticsResponse) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Score Coverage").font(.subheadline.weight(.semibold))
            if let coverage = r.coverage {
                let counts = coverage.counts
                Text("\(counts.scored) of \(counts.eligible) eligible pods scored with v\(r.summary.algorithmVersion ?? 3)")
                    .font(.title3.weight(.semibold))
                Text("\(days) days · \(String(coverage.from.prefix(10))) to \(String(coverage.through.prefix(10))) UTC")
                    .help("\(coverage.from) to \(coverage.through)")
                Text("Includes retained complete and killed pods by completion time. Excludes workspaces and all other statuses, including failed and rejected.")
                Text(scoreRowBreakdown(counts))
                Text("Blocking human interruptions · \(counts.interruptionSummary)")
                    .help("Pods with a blocking request in the retained escalation ledger, independent of their score.")

                ForEach(coverage.byRuntime, id: \.runtime) { row in
                    Divider()
                    Text("\(row.runtime) · \(row.counts.scored) / \(row.counts.eligible) scored")
                        .font(.caption.weight(.semibold))
                    Text(scoreRowBreakdown(row.counts))
                    ForEach(row.counts.unavailableReasons, id: \.reason) { reason in
                        Text("\(unavailableReasonLabel(reason.reason)) · \(reason.count)")
                            .padding(.leading, 12)
                    }
                    Text("Blocking human interruptions · \(row.counts.interruptionSummary)")
                }
                Text("Score comparisons use live score rows. Coverage also counts scores preserved during cleanup.")
            } else {
                Text("Trailing \(days) days · eligible pod count unavailable")
                Text("\(r.summary.totalPodsScored) comparable score rows · \(r.summary.legacyRowsExcluded.map(String.init) ?? "—") legacy · \(r.summary.unavailableRows.map(String.init) ?? "—") unavailable")
                Text("Missing score rows, runtime reasons and interruption coverage are unavailable from this daemon.")
            }
            Text("Read/edit ordering and churn are unknown when workspace snapshots leave edit timing and counts unresolved.")
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func scoreRowBreakdown(_ counts: ProcessHealthCoverageCounts) -> String {
        "\(counts.unavailable) unavailable · \(counts.legacy) legacy · \(counts.unrecorded) missing score rows"
    }

    private func unavailableReasonLabel(_ reason: String) -> String {
        switch reason {
        case "unresolved_write": "Unresolved write or workspace snapshot"
        case "ambiguous_inspection": "Ambiguous inspection"
        case "no_activity": "No qualifying activity"
        case "mixed_pi_runtime": "Mixed Pi and non-Pi runtime evidence"
        case "historical_pi": "Historical Pi evidence"
        case "unknown": "Reason unrecorded"
        default: reason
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

    // MARK: - Band chips

    private var bandChips: some View {
        HStack(spacing: 6) {
            ForEach(QualityBand.allCases, id: \.self) { band in
                Button {
                    selectedBand = band
                } label: {
                    Text(band.label)
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(selectedBand == band
                                    ? bandChipColor(band).opacity(0.18)
                                    : Color(nsColor: .controlBackgroundColor))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6)
                                .strokeBorder(
                                    selectedBand == band ? bandChipColor(band) : Color.clear,
                                    lineWidth: 1
                                )
                        )
                        .foregroundStyle(selectedBand == band ? bandChipColor(band) : Color.primary)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func bandChipColor(_ band: QualityBand) -> Color {
        switch band {
        case .all:    return .primary
        case .red:    return .red
        case .yellow: return .yellow
        case .green:  return .green
        }
    }

    // MARK: - Histogram

    private func histogramSection(_ r: QualityAnalyticsResponse) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Score Distribution")
                .font(.subheadline.weight(.semibold))
            Chart(r.distribution, id: \.bucket) { bucket in
                BarMark(
                    x: .value("Bucket", bucket.bucket),
                    y: .value("Count", bucket.count)
                )
                .foregroundStyle(analyticsScoreColor(bucketMidpoint(bucket.bucket)))
            }
            .chartXAxis {
                AxisMarks(values: .automatic) { _ in
                    AxisValueLabel()
                        .font(.caption2)
                }
            }
            .frame(height: 120)
        }
    }

    /// Maps a bucket label (e.g. "60-69") to its midpoint score for color coding.
    private func bucketMidpoint(_ bucket: String) -> Int {
        guard let lo = bucket.split(separator: "-").first.flatMap({ Int($0) }) else { return 50 }
        return lo + 5
    }

    // MARK: - Reason tiles

    private var reasonTilesSection: some View {
        let filtered = filteredScores  // computed once; shared with tile counts and table
        let total = selectedBand == .all ? (response?.summary.totalPodsScored ?? filtered.count) : filtered.count
        let reasons = selectedBand == .all
            ? (response?.reasons ?? QualityReasons(
                lowReadEditRatio: 0, editsWithoutPriorRead: 0,
                userInterrupts: 0, validationFailed: 0,
                prFixAttempts: 0, editChurn: 0, tells: 0))
            : reasonCounts(for: filtered)
        return VStack(alignment: .leading, spacing: 8) {
            Text("Signals Among Comparable Score Rows")
                .font(.subheadline.weight(.semibold))
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 180), spacing: 10)], spacing: 10) {
                reasonTile(label: "Low read/edit", count: reasons.lowReadEditRatio, total: total)
                reasonTile(label: "Edits w/o read", count: reasons.editsWithoutPriorRead, total: total)
                reasonTile(label: "User interrupts", count: reasons.userInterrupts, total: total)
                reasonTile(label: "Edit churn", count: reasons.editChurn, total: total)
                reasonTile(label: "Tells", count: reasons.tells, total: total)
            }
        }
    }

    private func reasonTile(label: String, count: Int, total: Int) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
            Text("\(count)")
                .font(.system(.title2, design: .rounded).weight(.bold))
            Text("of \(total) pod\(total == 1 ? "" : "s")")
                .font(.caption2)
                .foregroundStyle(.tertiary)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    // MARK: - Scores table

    private var scoresTableSection: some View {
        let rows = filteredScores.sorted(using: sortOrder)
        return VStack(alignment: .leading, spacing: 8) {
            Text("\(rows.count) pod\(rows.count == 1 ? "" : "s")")
                .font(.caption)
                .foregroundStyle(.secondary)
            Table(rows, sortOrder: $sortOrder) {
                TableColumn("Score", value: \.sortableScore) { s in
                    HStack(spacing: 6) {
                        Circle()
                            .fill(s.score.map(analyticsScoreColor) ?? .secondary)
                            .frame(width: 8, height: 8)
                        Text(s.score.map(String.init) ?? "—")
                            .font(.system(.body, design: .monospaced).weight(.semibold))
                            .monospacedDigit()
                    }
                }
                .width(min: 60, ideal: 70, max: 90)

                TableColumn("Profile", value: \.profileName) { s in
                    Text(s.profileName).lineLimit(1)
                }
                .width(min: 110, ideal: 150)

                TableColumn("Runtime", value: \.runtime) { s in
                    Text(s.runtime).font(.system(.body, design: .monospaced))
                }
                .width(min: 70, ideal: 80, max: 100)

                TableColumn("Model") { (s: PodQualityScore) in
                    Text(s.model ?? "—")
                        .font(.system(.caption, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .width(min: 120, ideal: 180)

                TableColumn("Cost", value: \.costUsd) { s in
                    Text(String(format: "$%.2f", s.costUsd))
                        .font(.system(.body, design: .monospaced).monospacedDigit())
                }
                .width(min: 60, ideal: 70, max: 90)

                TableColumn("Completed", value: \.completedAt) { s in
                    Text(analyticsRelativeDate(s.completedAt))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .width(min: 100, ideal: 140)

                TableColumn("Pod") { (s: PodQualityScore) in
                    Button {
                        onSelectPod?(s.podId)
                    } label: {
                        Text(String(s.podId.suffix(8)))
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.blue)
                    }
                    .buttonStyle(.plain)
                    .help("Open pod \(s.podId)")
                }
                .width(min: 80, ideal: 100)
            }
            .frame(minHeight: 260)
        }
    }

    // MARK: - Fetch

    private func fetchData() async {
        let requestedDays = days
        isLoading = true
        loadError = nil
        defer { if !Task.isCancelled { isLoading = false } }
        do {
            let result = try await load(requestedDays)
            try Task.checkCancellation()
            loadedResponse = result
            loadedDays = requestedDays
        } catch {
            guard !Task.isCancelled else { return }
            loadError = error.localizedDescription
        }
    }

    // MARK: - Reason recount (single pass, used when a band is selected)

    private func reasonCounts(for scores: [PodQualityScore]) -> QualityReasons {
        var lowReadEditRatio = 0, editsWithoutPriorRead = 0, userInterrupts = 0
        var validationFailed = 0, prFixAttempts = 0, editChurn = 0, tells = 0
        for s in scores {
            if let ratio = s.readEditRatio, ratio < 1 && s.editCount > 0 {
                lowReadEditRatio += 1
            }
            if let blindEdits = s.editsWithoutPriorRead, blindEdits > 0 {
                editsWithoutPriorRead += 1
            }
            if s.userInterrupts > 0 { userInterrupts += 1 }
            if s.validationPassed == false { validationFailed += 1 }
            if s.prFixAttempts > 0 { prFixAttempts += 1 }
            if s.editChurnCount > 0 { editChurn += 1 }
            if s.tellsCount > 0 { tells += 1 }
        }
        return QualityReasons(
            lowReadEditRatio: lowReadEditRatio,
            editsWithoutPriorRead: editsWithoutPriorRead,
            userInterrupts: userInterrupts,
            validationFailed: validationFailed,
            prFixAttempts: prFixAttempts,
            editChurn: editChurn,
            tells: tells
        )
    }
}

// MARK: - Preview

#Preview("QualityDrillView — loading") {
    QualityDrillView(
        load: { _ in try await Task.sleep(for: .seconds(60)); fatalError() },
        onSelectPod: nil
    )
    .frame(width: 700, height: 600)
}
