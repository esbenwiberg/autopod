public struct ScheduleAnalyticsResponse: Decodable, Sendable {
    public struct Snapshot: Decodable, Sendable {
        public let asOf: String
        public let enabled: Int
        public let overdue: Int
        public let catchupPending: Int
    }

    public struct Count: Decodable, Sendable {
        public let status: String
        public let count: Int
    }

    public struct Recent: Decodable, Sendable {
        public let since: String
        public let through: String
        public let podRuns: [Count]
        public let scanReports: [Count]
        public let linkedReports: Int
        public let reviewDecisions: [Count]
        public let repairDispatches: [Count]
    }

    public let days: Int
    public let historyComplete: Bool
    public let snapshot: Snapshot
    public let recent: Recent
}
