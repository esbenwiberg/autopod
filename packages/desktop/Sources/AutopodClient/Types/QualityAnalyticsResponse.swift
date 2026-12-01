import Foundation

// MARK: - Top-level response

public struct QualityAnalyticsResponse: Decodable, Equatable, Sendable {
    public let coverage: ProcessHealthCoverage?
    public let summary: QualityAnalyticsSummary
    public let sparkline: [QualitySparklinePoint]
    /// Always 10 entries: "0-9", "10-19", ..., "90-100".
    public let distribution: [QualityDistributionBucket]
    public let reasons: QualityReasons
    public let scores: [PodQualityScore]
}

public struct ProcessHealthCoverage: Decodable, Equatable, Sendable {
    public let from: String
    public let through: String
    public let counts: ProcessHealthCoverageCounts
    public let byRuntime: [Runtime]

    private enum CodingKeys: String, CodingKey { case from, through, byRuntime }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        from = try container.decode(String.self, forKey: .from)
        through = try container.decode(String.self, forKey: .through)
        byRuntime = try container.decode([Runtime].self, forKey: .byRuntime)
        counts = try ProcessHealthCoverageCounts(from: decoder)
    }

    public struct Runtime: Decodable, Equatable, Sendable {
        public let runtime: String
        public let counts: ProcessHealthCoverageCounts

        private enum CodingKeys: String, CodingKey { case runtime }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            runtime = try container.decode(String.self, forKey: .runtime)
            counts = try ProcessHealthCoverageCounts(from: decoder)
        }
    }
}

public struct ProcessHealthCoverageCounts: Decodable, Equatable, Sendable {
    public let eligible: Int
    public let scored: Int
    public let legacy: Int
    public let unrecorded: Int
    public let unavailable: Int
    public let unavailableReasons: [UnavailableReason]
    public let blockingInterruptions: BlockingInterruptions

    public struct UnavailableReason: Decodable, Equatable, Sendable {
        public let reason: String
        public let count: Int
    }

    public struct BlockingInterruptions: Decodable, Equatable, Sendable {
        public let known: Int
        public let affected: Int
    }
}

// MARK: - Summary

public struct QualityAnalyticsSummary: Decodable, Equatable, Sendable {
    public let algorithmVersion: Int?
    public let totalPodsScored: Int
    public let legacyRowsExcluded: Int?
    public let unavailableRows: Int?
    public let avgScore: Double
    /// Pods with score < 60.
    public let redCount: Int
    /// Pods with score 60–79.
    public let yellowCount: Int
    /// Pods with score 80+.
    public let greenCount: Int
    public let deltaVsPrior: QualityDelta
}

// MARK: - Delta

public struct QualityDelta: Decodable, Equatable, Sendable {
    public let value: Double
    public let direction: Direction

    public enum Direction: String, Decodable, Sendable {
        case up, down, flat
    }
}

// MARK: - Sparkline

public struct QualitySparklinePoint: Decodable, Equatable, Sendable {
    /// "YYYY-MM-DD"
    public let day: String
    public let avgScore: Double
    public let podCount: Int
}

// MARK: - Distribution

public struct QualityDistributionBucket: Decodable, Equatable, Sendable {
    /// e.g. "0-9", "10-19", …, "90-100"
    public let bucket: String
    public let count: Int
}

// MARK: - Reasons

public struct QualityReasons: Decodable, Equatable, Sendable {
    /// readEditRatio < 1 AND editCount > 0
    public let lowReadEditRatio: Int
    /// editsWithoutPriorRead > 0
    public let editsWithoutPriorRead: Int
    /// userInterrupts > 0
    public let userInterrupts: Int
    /// validationPassed === false
    public let validationFailed: Int
    /// prFixAttempts > 0
    public let prFixAttempts: Int
    /// editChurnCount > 0
    public let editChurn: Int
    /// tellsCount > 0
    public let tells: Int

    public init(
        lowReadEditRatio: Int,
        editsWithoutPriorRead: Int,
        userInterrupts: Int,
        validationFailed: Int,
        prFixAttempts: Int,
        editChurn: Int,
        tells: Int
    ) {
        self.lowReadEditRatio = lowReadEditRatio
        self.editsWithoutPriorRead = editsWithoutPriorRead
        self.userInterrupts = userInterrupts
        self.validationFailed = validationFailed
        self.prFixAttempts = prFixAttempts
        self.editChurn = editChurn
        self.tells = tells
    }
}
