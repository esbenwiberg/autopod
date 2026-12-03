import Foundation

public struct RuntimeInventoryReport: Decodable, Sendable {
    public let version: Int
    public let generatedAt: String
    public let expiresAt: String
    public let azure: RuntimeInventoryAzure
    public let docker: RuntimeInventoryDocker
    public let restart: RuntimeInventoryRestart

    public var expiration: Date? { Self.timestamp(expiresAt) }

    public static func timestamp(_ value: String?) -> Date? {
        guard let value else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions.insert(.withFractionalSeconds)
        return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
}

public struct RuntimeInventoryCoverage: Decodable, Sendable {
    public let status: String
    public let observedAt: String?
    public let reasons: [String]
}

public struct RuntimeInventorySources: Decodable, Sendable {
    public let ledger: RuntimeInventoryCoverage
    public let discovery: RuntimeInventoryCoverage
    public let exact: RuntimeInventoryCoverage
}

public struct RuntimeInventoryAzure: Decodable, Sendable {
    public let scopeId: String?
    public let sources: RuntimeInventorySources
    public let resources: [RuntimeInventoryResource]
}

public struct RuntimeInventoryDocker: Decodable, Sendable {
    public let status: String
    public let observedAt: String?
    public let reasons: [String]
    public let scopeId: String?
    public let sources: RuntimeInventorySources?
    public let resources: [RuntimeInventoryResource]?
}

public struct RuntimeInventoryResource: Decodable, Sendable {
    public struct Claim: Decodable, Hashable, Sendable {
        public let podId: String
        public let kind: String
    }

    public struct Discovery: Decodable, Sendable {
        public let state: String
    }

    public struct Exact: Decodable, Sendable {
        public let state: String
        public let observedAt: String
    }

    public let id: String
    public let podClaims: [Claim]
    public let ownership: String
    public let state: String
    public let discovery: Discovery?
    public let exact: Exact?
    public let reasons: [String]
}

public struct RuntimeInventoryRestart: Decodable, Sendable {
    public let status: String
    public let reasons: [String]
}
