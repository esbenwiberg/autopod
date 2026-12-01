import AutopodClient
import Foundation
import SwiftUI

struct ScheduleAnalyticsPresentation {
    let response: ScheduleAnalyticsResponse

    var windowTitle: String { "Recorded outcomes · Last \(response.days) days" }
    var historyNote: String? {
        response.historyComplete ? nil :
            "Schedule history is incomplete. Historical lateness, skipped or failed launches, and on-time rates are unavailable."
    }

    var overlapNote: String? {
        let linked = response.recent.linkedReports
        guard linked > 0 else { return nil }
        return "Reports with a matching pod run record: \(linked). Pod and report counts can overlap."
    }

    static func label(_ status: String) -> String {
        switch status {
        case "resolve": "Marked resolved"
        case "defer": "Deferred"
        case "select_repair": "Selected for repair"
        case "empty_delta": "Empty delta"
        case "complete": "Complete"
        case "unavailable": "Pod outcome unavailable"
        default: status.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }
}

struct ScheduleAnalyticsDrillView: View {
    let load: ((Int) async throws -> ScheduleAnalyticsResponse)?
    @Environment(\.desktopAnalyticsWindow) private var workspaceDays
    @State private var localDays = 30
    @State private var response: ScheduleAnalyticsResponse?
    @State private var error: String?
    private var days: Int { workspaceDays ?? localDays }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack {
                    Text("Schedules Analytics").font(.title3.weight(.semibold))
                    Spacer()
                    if workspaceDays == nil {
                        Picker("Window", selection: $localDays) {
                            ForEach([7, 14, 30, 60, 90], id: \.self) { Text("Last \($0) days").tag($0) }
                        }
                        .fixedSize()
                    }
                }
                if let error {
                    Text(error).foregroundStyle(.secondary)
                } else if let response, response.days == days {
                    details(response)
                } else if load == nil {
                    Text("Schedules analytics unavailable.").foregroundStyle(.secondary)
                } else {
                    ProgressView("Loading schedules analytics…")
                }
            }
            .padding(24)
        }
        .background(DesktopAnalyticsBackground())
        .task(id: days) { await fetch(days) }
    }

    private func details(_ response: ScheduleAnalyticsResponse) -> some View {
        let presentation = ScheduleAnalyticsPresentation(response: response)
        return VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Current schedule snapshot").font(.headline)
                if let date = try? Date(response.snapshot.asOf, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) {
                    Text("As of \(date.formatted(date: .abbreviated, time: .shortened))")
                        .font(.caption).foregroundStyle(.secondary)
                }
                LabeledContent("Enabled", value: String(response.snapshot.enabled))
                LabeledContent("Overdue", value: String(response.snapshot.overdue))
                LabeledContent("Catch-up pending", value: String(response.snapshot.catchupPending))
            }
            .desktopAnalyticsPanel()

            VStack(alignment: .leading, spacing: 8) {
                Text(presentation.windowTitle).font(.headline)
                if let note = presentation.historyNote { Text(note).font(.callout).foregroundStyle(.secondary) }
                if let note = presentation.overlapNote { Text(note).font(.caption).foregroundStyle(.secondary) }
            }
            DesktopAnalyticsColumns {
                breakdown("Admitted schedule pods", response.recent.podRuns)
                breakdown("Scan reports by collection status", response.recent.scanReports)
                breakdown("Recorded finding decisions", response.recent.reviewDecisions)
                breakdown("Repair dispatches by pod status", response.recent.repairDispatches)
            }
        }
    }

    private func breakdown(_ title: String, _ rows: [ScheduleAnalyticsResponse.Count]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.headline)
            if rows.isEmpty {
                Text("No records in this window.").foregroundStyle(.secondary)
            }
            ForEach(rows, id: \.status) { row in
                LabeledContent(ScheduleAnalyticsPresentation.label(row.status), value: String(row.count))
            }
        }
        .desktopAnalyticsPanel()
    }

    @MainActor private func fetch(_ requestedDays: Int) async {
        guard let load else { return }
        response = nil
        error = nil
        do {
            let result = try await load(requestedDays)
            guard !Task.isCancelled else { return }
            response = result
        } catch DaemonError.notFound(_) {
            guard !Task.isCancelled else { return }
            error = "Schedules analytics is unavailable on this daemon."
        } catch {
            guard !Task.isCancelled else { return }
            self.error = "Couldn't load schedules analytics. Refresh to retry."
        }
    }
}
