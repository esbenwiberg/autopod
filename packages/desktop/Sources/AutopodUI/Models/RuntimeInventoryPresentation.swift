import AutopodClient
import Foundation

enum RuntimeInventoryFilter: String, CaseIterable {
    case all = "All"
    case azure = "Azure"
    case docker = "VM Docker"
}

struct RuntimeInventoryPresentation {
    struct Source: Identifiable {
        let id: String
        let status: String
        let observedAt: String?
        let reasons: [String]

        init(_ id: String, _ coverage: RuntimeInventoryCoverage?) {
            self.init(id, status: coverage?.status ?? "Unavailable",
                      observedAt: coverage?.observedAt, reasons: coverage?.reasons ?? [])
        }

        init(_ id: String, status: String, observedAt: String?, reasons: [String]) {
            self.id = id
            self.status = status
            self.observedAt = observedAt
            self.reasons = reasons
        }

        var isComplete: Bool {
            status == "complete" && RuntimeInventoryReport.timestamp(observedAt) != nil
                && !reasons.contains("stale-evidence")
        }
    }

    struct Scope: Identifiable {
        let id: RuntimeInventoryFilter
        let scopeID: String?
        let sources: [Source]
        let resources: [RuntimeInventoryResource]?

        var isComplete: Bool {
            guard let scopeID, !scopeID.isEmpty, let resources,
                  sources.allSatisfy(\.isComplete) else { return false }
            return !resources.contains {
                $0.reasons.contains("stale-evidence") || $0.reasons.contains("incomplete-coverage")
            }
        }
    }

    struct Row: Identifiable {
        struct ID: Hashable {
            let backend: RuntimeInventoryFilter
            let scope: String?
            let resource: String
        }

        let scope: Scope
        let resource: RuntimeInventoryResource
        let incompleteScope: Bool
        var id: ID { ID(backend: scope.id, scope: scope.scopeID, resource: resource.id) }
        var isSettled: Bool { ["stopped", "gone"].contains(resource.state) }
        var needsAttention: Bool {
            resource.ownership == "conflict" || resource.reasons.contains("conflicting-evidence")
                || (!isSettled && (resource.ownership == "potential-autopod"
                    || (resource.podClaims.isEmpty && ["running", "starting", "waking"].contains(resource.state))))
                || incompleteScope
        }

        func historyPodIDs(known: Set<String>) -> [String] {
            Set(resource.podClaims.map(\.podId)).intersection(known).sorted()
        }
    }

    let scopes: [Scope]
    let rows: [Row]
    let isStale: Bool
    let isIncomplete: Bool
    let showsNoRunningResources: Bool

    init(report: RuntimeInventoryReport?, filter: RuntimeInventoryFilter, query: String,
         now: Date, current: Bool) {
        func sources(_ items: RuntimeInventorySources?) -> [Source] {
            [Source("Ledger", items?.ledger), Source("Discovery", items?.discovery),
             Source("Exact", items?.exact)]
        }
        let docker = report?.docker
        let dockerObserver = Source("Observer", status: docker?.status ?? "Unavailable",
                                    observedAt: docker?.observedAt, reasons: docker?.reasons ?? [])
        let scoped = [
            Scope(id: .azure, scopeID: report?.azure.scopeId, sources: sources(report?.azure.sources),
                  resources: report?.azure.resources),
            Scope(id: .docker, scopeID: docker?.scopeId, sources: [dockerObserver] + sources(docker?.sources),
                  resources: docker?.resources)
        ].filter { filter == .all || $0.id == filter }
        scopes = scoped
        let allRows = scoped.flatMap { scope in
            let incomplete = !scope.isComplete
            return (scope.resources ?? []).map {
                Row(scope: scope, resource: $0, incompleteScope: incomplete)
            }
        }
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        rows = allRows.filter { row in
            needle.isEmpty || row.resource.id.localizedStandardContains(needle)
                || row.resource.podClaims.contains { $0.podId.localizedStandardContains(needle) }
        }.sorted { lhs, rhs in
            if lhs.needsAttention != rhs.needsAttention { return lhs.needsAttention }
            if lhs.scope.id != rhs.scope.id { return lhs.scope.id == .azure }
            return lhs.resource.id < rhs.resource.id
        }
        let expired = report.map { $0.expiration.map { now >= $0 } ?? true } ?? false
        isStale = expired
        let incomplete = !current || report?.version != 1 || expired || scoped.contains { !$0.isComplete }
        isIncomplete = incomplete
        showsNoRunningResources = !incomplete && allRows.allSatisfy(\.isSettled)
    }
}

struct RuntimeInventoryRefresh {
    private(set) var report: RuntimeInventoryReport?
    private(set) var failure: String?
    private(set) var loading = false
    private var connection: ObjectIdentifier?
    private var request: UUID?

    func report(for connection: ObjectIdentifier?) -> RuntimeInventoryReport? {
        connection == nil || connection == self.connection ? report : nil
    }

    mutating func begin(connection: ObjectIdentifier?, connected: Bool) -> UUID? {
        if let connection, self.connection != connection {
            self.connection = connection
            report = nil
        }
        failure = nil
        loading = connection != nil && connected
        request = loading ? UUID() : nil
        return request
    }

    mutating func finish(_ request: UUID, report: RuntimeInventoryReport? = nil, failure: String? = nil) {
        guard self.request == request else { return }
        self.request = nil
        loading = false
        if let report { self.report = report }
        self.failure = failure
    }
}
