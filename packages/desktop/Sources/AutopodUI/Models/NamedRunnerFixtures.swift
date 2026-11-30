import Foundation

/// Synthetic Desktop contract. These values never enter a daemon launch request.
public struct NamedRunnerVectors: Decodable {
    public enum Availability: String, Decodable { case online, offline, revoked }
    public enum Compatibility: String, Decodable { case compatible, incompatible, unknown }
    public enum Status: String, Decodable { case queued, running, finished }
    public enum Outcome: String, Decodable { case pending, failed, passed }
    public enum Disk: String, Decodable { case none, retained, released }

    public struct Check: Decodable, Equatable {
        public let id, commit, platform, image: String
    }
    public struct Runner: Decodable, Identifiable {
        public let id: String
        public var name: String
        public let availability: Availability
        public let compatibility: Compatibility
    }
    public struct Rename: Decodable {
        public let id, name: String
    }
    public struct Submission: Decodable {
        public let key, runnerId: String
    }
    public struct Event: Decodable, Equatable {
        public let sequence: Int
        public let status: Status
        public let availability: Availability
        public let outcome: Outcome
        public let receipt: String?
        public let disk: Disk
    }

    public let version: Int
    public let check: Check
    public let runners: [Runner]
    public let unknownRunnerId: String
    public let rename: Rename
    public let submission: Submission
    public let events: [Event]

    public static func load() throws -> Self {
        guard let url = Bundle.module.url(forResource: "NamedRunnerDesktop-v1", withExtension: "json") else {
            throw CocoaError(.fileNoSuchFile)
        }
        return try decode(Data(contentsOf: url))
    }

    static func decode(_ data: Data) throws -> Self {
        let vectors = try JSONDecoder().decode(Self.self, from: data)
        guard vectors.version == 1, vectors.events.first?.status == .queued else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return vectors
    }
}

/// New Pod sheet state. A changed placement requires a fresh resolution.
public struct NamedRunnerDraft {
    public var runnerID: String? {
        didSet { if runnerID != oldValue { preview = nil } }
    }
    public private(set) var preview: NamedRunnerFixtures.Preview?
    private let key: String

    public init(key: String = UUID().uuidString) { self.key = key }

    @MainActor public mutating func resolve(using fixtures: NamedRunnerFixtures) {
        preview = runnerID.map { fixtures.resolve(runnerID: $0) }
    }

    @MainActor public func submit(using fixtures: NamedRunnerFixtures) -> String? {
        guard let preview, preview.runnerID == runnerID else { return nil }
        return fixtures.submit(preview, key: key)
    }
}

@MainActor @Observable
public final class NamedRunnerFixtures {
    public struct Preview: Equatable {
        public let runnerID: String
        public let check: NamedRunnerVectors.Check
    }
    public struct Attempt: Identifiable {
        public let id: String
        public let preview: Preview
        public let startedAt: Date
        public fileprivate(set) var state: NamedRunnerVectors.Event
        fileprivate var nextEvent = 1
    }

    public let vectors: NamedRunnerVectors
    public private(set) var runners: [NamedRunnerVectors.Runner]
    public private(set) var attempts: [Attempt] = []
    private var submittedKeys: [String: String] = [:]

    public init(vectors: NamedRunnerVectors) {
        self.vectors = vectors
        runners = vectors.runners
    }

    public static func sample() -> NamedRunnerFixtures {
        do { return NamedRunnerFixtures(vectors: try NamedRunnerVectors.load()) }
        catch { preconditionFailure("Invalid named-runner sample data: \(error)") }
    }

    public func label(for id: String) -> String {
        "\(runners.first { $0.id == id }?.name ?? "Unknown runner") (\(id))"
    }

    public func blockedReason(for id: String) -> String? {
        guard let runner = runners.first(where: { $0.id == id }) else { return "Unknown runner ID." }
        if runner.availability == .revoked { return "Runner access was revoked." }
        switch runner.compatibility {
        case .compatible: return nil
        case .incompatible: return "Runner is incompatible with \(vectors.check.platform)."
        case .unknown: return "Runner compatibility is unknown."
        }
    }

    public func resolve(runnerID: String) -> Preview {
        Preview(runnerID: runnerID, check: vectors.check)
    }

    public func submit(_ preview: Preview, key: String) -> String? {
        guard !key.isEmpty, preview.check == vectors.check, blockedReason(for: preview.runnerID) == nil,
              let initial = vectors.events.first else { return nil }
        if let existing = submittedKeys[key] {
            return attempts.first { $0.id == existing && $0.preview == preview }?.id
        }
        let id = "sample-staging-\(attempts.count + 1)"
        attempts.append(Attempt(id: id, preview: preview, startedAt: Date(), state: initial))
        submittedKeys[key] = id
        return id
    }

    public func advance(_ id: String) {
        guard let index = attempts.firstIndex(where: { $0.id == id }),
              vectors.events.indices.contains(attempts[index].nextEvent) else { return }
        let event = vectors.events[attempts[index].nextEvent]
        attempts[index].nextEvent += 1
        guard event.sequence > attempts[index].state.sequence else { return }
        attempts[index].state = event
    }

    public func nextEventLabel(for attempt: Attempt) -> String? {
        guard vectors.events.indices.contains(attempt.nextEvent) else { return nil }
        let event = vectors.events[attempt.nextEvent]
        if event.sequence <= attempt.state.sequence { return "Replay stale sample event" }
        switch event.status {
        case .running: return "Simulate runner coming online and starting"
        case .finished: return "Simulate check result"
        case .queued: return "Simulate queue event"
        }
    }

    public func renameSampleRunner() {
        guard let index = runners.firstIndex(where: { $0.id == vectors.rename.id }) else { return }
        runners[index].name = vectors.rename.name
    }
}
