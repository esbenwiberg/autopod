import AppKit
import AutopodClient
import SwiftUI

struct RuntimeInventoryView: View {
    let api: DaemonAPI?
    let isConnected: Bool
    let connectionLabel: String
    let knownPodIDs: Set<String>
    let openHistory: (String) -> Void

    @State private var filter: RuntimeInventoryFilter = .all
    @State private var query = ""
    @State private var refresh = RuntimeInventoryRefresh()
    @State private var refreshID = UUID()

    private struct RefreshKey: Equatable {
        let connection: ObjectIdentifier?
        let connected: Bool
        let request: UUID
    }

    var body: some View {
        let connection = api.map(ObjectIdentifier.init)
        let report = refresh.report(for: connection)
        let canRefresh = isConnected && api != nil
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Runtime Inventory").font(.title.weight(.semibold))
                    Text(verbatim: connectionLabel).foregroundStyle(.secondary)
                }
                Spacer()
                Button { refreshID = UUID() } label: {
                    Label(refresh.loading ? "Refreshing…" : "Refresh", systemImage: "arrow.clockwise")
                }
                .disabled(!canRefresh || refresh.loading)
                .accessibilityIdentifier("runtime-inventory-refresh")
            }
            .padding(24)
            Divider()
            HStack {
                Picker("Backend", selection: $filter) {
                    ForEach(RuntimeInventoryFilter.allCases, id: \.self) { filter in
                        Text(filter.rawValue).tag(filter)
                    }
                }
                .pickerStyle(.segmented)
                .fixedSize()
                TextField("Search resource or pod ID", text: $query)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("runtime-inventory-search")
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 12)
            Divider()
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let presentation = RuntimeInventoryPresentation(
                    report: report, filter: filter, query: query, now: context.date,
                    current: canRefresh && refresh.failure == nil
                )
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if presentation.isIncomplete {
                            Label("Inventory incomplete", systemImage: "exclamationmark.triangle")
                                .font(.headline)
                            if !canRefresh { Text("Connect to a daemon to refresh inventory.") }
                            else if let failure = refresh.failure { Text(failure) }
                            else if presentation.isStale { Text("The last snapshot has expired. Refresh to check current evidence.") }
                            else if refresh.loading && report == nil { ProgressView("Loading inventory…") }
                        }
                        if let report {
                            restartAssessment(report.restart)
                        }
                        ForEach(presentation.scopes) { scope in
                            coverage(scope, now: context.date)
                        }
                        if presentation.showsNoRunningResources {
                            Text("No running resources").font(.headline)
                        }
                        if presentation.rows.isEmpty && !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text("No matching rows in this snapshot.").foregroundStyle(.secondary)
                        }
                        ForEach(presentation.rows) { row in
                            resourceRow(row, now: context.date)
                        }
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .background(DesktopTheme.surface)
        .task(id: RefreshKey(connection: connection, connected: canRefresh, request: refreshID)) {
            guard !Task.isCancelled,
                  let request = refresh.begin(connection: connection, connected: canRefresh),
                  let api else { return }
            do {
                let report = try await api.getRuntimeInventory()
                try Task.checkCancellation()
                refresh.finish(request, report: report)
            } catch {
                guard !Task.isCancelled else { return }
                let message: String
                switch error as? DaemonError {
                case .notFound: message = "This daemon does not expose runtime inventory."
                case .unauthorized, .serverError(403, _): message = "This connection lacks access to runtime inventory."
                default: message = "Runtime inventory could not be refreshed."
                }
                refresh.finish(request, failure: message)
            }
        }
    }

    private func restartAssessment(_ restart: RuntimeInventoryRestart) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(restart.status == "blocked" ? "Restart blocked by observed evidence" : "Restart safety unverified")
                .font(.headline)
            reasons(restart.reasons)
        }
    }

    private func coverage(_ scope: RuntimeInventoryPresentation.Scope, now: Date) -> some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 7) {
                ForEach(scope.sources) { source in
                    VStack(alignment: .leading, spacing: 3) {
                        Text("\(source.id) · \(display(source.status)) · \(age(source.observedAt, now: now))")
                        reasons(source.reasons)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            Text("\(scope.id.rawValue) source coverage")
        }
    }

    private func resourceRow(_ row: RuntimeInventoryPresentation.Row, now: Date) -> some View {
        let resource = row.resource
        return GroupBox {
            VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: resource.id).font(.system(.body, design: .monospaced))
                    .textSelection(.enabled)
                Text("Ownership · \(display(resource.ownership))")
                Text("Discovery · \(resource.discovery.map { display($0.state) } ?? "No observation")")
                if resource.discovery != nil {
                    Text(age(row.scope.sources.first { $0.id == "Discovery" }?.observedAt, now: now))
                        .font(.caption).foregroundStyle(.secondary)
                }
                Text("Exact · \(resource.exact.map { "\(display($0.state)) · \(age($0.observedAt, now: now))" } ?? "No observation")")
                if resource.podClaims.isEmpty {
                    Text("No pod claims").foregroundStyle(.secondary)
                } else {
                    ForEach(Array(Set(resource.podClaims)).sorted(by: {
                        ($0.podId, $0.kind) < ($1.podId, $1.kind)
                    }), id: \.self) { claim in
                        Text("Pod claim · \(claim.podId) · \(display(claim.kind))")
                            .textSelection(.enabled)
                    }
                }
                reasons(resource.reasons)
                VStack(alignment: .leading, spacing: 6) {
                    Button("Copy resource ID") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(resource.id, forType: .string)
                    }
                    ForEach(row.historyPodIDs(known: knownPodIDs), id: \.self) { id in
                        Button("Open History for \(id)") { openHistory(id) }
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            HStack {
                Text("\(row.scope.id.rawValue) · \(display(resource.state))")
                if row.needsAttention {
                    Label("Needs attention", systemImage: "exclamationmark.circle")
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder private func reasons(_ values: [String]) -> some View {
        if !values.isEmpty {
            Text(verbatim: values.joined(separator: " · "))
                .font(.caption)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
    }

    private func display(_ value: String) -> String {
        value.replacingOccurrences(of: "-", with: " ").capitalized
    }

    private func age(_ value: String?, now: Date) -> String {
        guard let date = RuntimeInventoryReport.timestamp(value) else { return "Age unavailable" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: now)
    }
}
