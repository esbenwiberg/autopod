import CryptoKit
import Darwin
import Foundation
import Observation

public struct NamedRunnerStagingAdapter: Sendable {
    public static let check = "pr-test-report-v1"
    static let baseline = "73928abd3900d2cbd8ae1777246d16e926de4876"
    static let config = "sha256:54600abfa346b54cc533e5b61b0aaf6fa9c992ec26bc2ef0a1e7204c2f53c7c2"
    static let diskError = "Free at least 24 GiB on the preview volume, then try again. Existing disks were kept."
    private let socketPath: String
    let real: Bool

    public init(socketPath: String, real: Bool = false) {
        self.socketPath = socketPath
        self.real = real
    }

    static func matchesMode(_ mode: String?, real: Bool) -> Bool {
        real ? mode == "real" : mode == nil
    }

    public struct Target: Codable, Hashable, Sendable {
        public let id, generation: String
    }

    struct Device: Decodable, Sendable {
        let id, generation: String
        let revoked: Bool
        var target: Target? { revoked ? nil : Target(id: id, generation: generation) }
    }

    public struct Job: Decodable, Equatable, Sendable {
        public let runner, sha, sourceDigest, command, target, config: String
        public let recipe: String?
        var isRealCheck: Bool {
            func digest(_ value: String?) -> Bool {
                guard let value, value.utf8.count == 64 else { return false }
                return value.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
            }
            return runner == "macbook" && sha == NamedRunnerStagingAdapter.baseline
                && command == NamedRunnerStagingAdapter.check && target == "linux/arm64"
                && config == NamedRunnerStagingAdapter.config && digest(recipe) && digest(sourceDigest)
        }
    }

    public struct Preview: Decodable, Equatable, Sendable {
        public let target: Target
        public let job: Job
        let mode: String?
    }

    public struct Submission: Decodable, Identifiable, Sendable {
        public let key, attempt: String
        public let target: Target
        public let createdAt: Double
        public var id: String { attempt }
    }

    struct Binding: Codable, Equatable, Sendable {
        let attempt, allocation, runner, generation, input, launch: String
        let deviceId: String?
    }

    public struct Status: Decodable, Sendable {
        public enum Phase: String, Decodable, Sendable { case queued, running, finished }
        public enum Disk: String, Decodable, Sendable { case none, unknown, retained, deleted }
        public enum Outcome: String, Decodable, Sendable { case pending, passed, failed }
        public enum Availability: String, Decodable, Sendable { case online, offline, revoked }
        public let sequence: Int
        public let status: Phase
        public let disk: Disk
        public let outcome: Outcome
        public let availability: Availability
        public let target: Target
        public let receipt: String?
        public let startUnresolved, releaseAuthorized: Bool
        let binding: Binding?
    }

    public struct Transcript: Decodable, Sendable {
        let base64: String
        public let truncated: Bool
        public var text: String {
            String(decoding: Data(base64Encoded: base64) ?? Data(), as: UTF8.self)
        }
        var valid: Bool {
            guard let bytes = Data(base64Encoded: base64), bytes.count <= 1024 else { return false }
            return bytes.base64EncodedString() == base64
        }
    }

    public struct CheckResult: Decodable, Sendable {
        public let job: Job
        public let exit: Int
        public let stdout, stderr: Transcript
        let binding: Binding
    }

    public struct Detail: Decodable, Sendable {
        struct Delivered: Decodable, Sendable {
            let receipt, digest, bytes: String
        }
        public let attempt: String
        public let status: Status
        let mode: String?
        let infrastructure: String?
        let result: Delivered?
        public var digest: String? { result?.digest }
        public var checkResult: CheckResult? {
            guard let result, result.receipt == status.receipt,
                  let binding = status.binding, result.receipt == binding.allocation,
                  result.bytes.utf8.count <= 3600 else { return nil }
            let bytes = Data(result.bytes.utf8)
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            guard hash == result.digest,
                  let decoded = try? JSONDecoder().decode(CheckResult.self, from: bytes),
                  decoded.binding == binding, decoded.job.command == NamedRunnerStagingAdapter.check,
                  mode != "real" || (decoded.job.isRealCheck && binding.deviceId == status.target.id),
                  (0...255).contains(decoded.exit), decoded.stdout.valid, decoded.stderr.valid,
                  status.status == .finished,
                  status.outcome == (decoded.exit == 0 ? .passed : .failed) else { return nil }
            return decoded
        }
        public var canRelease: Bool {
            status.disk == .retained && !status.startUnresolved && !status.releaseAuthorized
                && status.availability != .revoked && infrastructure == nil && checkResult != nil
        }
    }

    enum Failure: LocalizedError, Equatable {
        case unavailable, denied, invalidEvidence, disk
        var errorDescription: String? {
            switch self {
            case .unavailable: "Private staging controller unavailable."
            case .denied: "Private staging request denied. Check the selected device and generation."
            case .invalidEvidence: "Private staging returned inconsistent evidence."
            case .disk: NamedRunnerStagingAdapter.diskError
            }
        }
    }

    private struct Request: Encodable, Sendable {
        let op: String
        var placement, check: String?
        var target: Target?
        var key, attempt: String?
        var offset: Int?
        var binding: Binding?
        var receipt: String?
    }

    private struct Reply<Value: Decodable>: Decodable {
        let ok: Value?
        let error: String?
    }

    func device() async throws -> (target: Target?, readiness: String?) {
        struct Response: Decodable, Sendable {
            let device: Device?
            let mode, readiness: String?
        }
        let response: Response = try await send(Request(op: "device"))
        guard Self.matchesMode(response.mode, real: real) else { throw Failure.invalidEvidence }
        return (response.device?.target, response.readiness)
    }

    func preview(target: Target, check: String, placement: String) async throws -> Preview {
        let response: Preview = try await send(
            Request(op: "preview", placement: placement, check: check, target: target))
        guard response.target == target, response.job.command == Self.check,
              Self.matchesMode(response.mode, real: real),
              !real || response.job.isRealCheck else { throw Failure.invalidEvidence }
        return response
    }

    func submit(_ preview: Preview, key: String) async throws -> String {
        guard Self.matchesMode(preview.mode, real: real),
              !real || preview.job.isRealCheck else { throw Failure.invalidEvidence }
        struct Response: Decodable, Sendable { let attempt: String }
        let response: Response = try await send(Request(op: "submit", placement: "named-runner",
            check: preview.job.command, target: preview.target, key: key))
        return response.attempt
    }

    func attempts() async throws -> [Submission] {
        struct Page: Decodable, Sendable {
            let submissions: [Submission]
            let nextOffset: Int?
        }
        var submissions: [Submission] = []
        for offset in stride(from: 0, to: 64, by: 16) {
            let page: Page = try await send(Request(op: "attempts", offset: offset))
            guard page.submissions.count <= 16 else { throw Failure.invalidEvidence }
            submissions.append(contentsOf: page.submissions)
            guard let next = page.nextOffset else { return submissions }
            guard next == offset + 16, page.submissions.count == 16 else { throw Failure.invalidEvidence }
        }
        throw Failure.invalidEvidence
    }

    func detail(_ submission: Submission) async throws -> Detail {
        let response: Detail = try await send(Request(op: "detail", attempt: submission.attempt))
        guard response.attempt == submission.attempt, response.status.target == submission.target,
              Self.matchesMode(response.mode, real: real),
              response.status.binding.map({
                  $0.attempt == response.attempt && $0.generation == submission.target.generation
                    && (!real || $0.deviceId == submission.target.id)
              }) ?? true,
              (response.status.status != .finished && response.status.receipt == nil && response.result == nil)
                || response.checkResult != nil,
              response.status.disk != .deleted || response.status.releaseAuthorized
        else { throw Failure.invalidEvidence }
        return response
    }

    func release(_ detail: Detail) async throws {
        struct Response: Decodable, Sendable { let released: Bool }
        guard detail.canRelease, let binding = detail.status.binding,
              let receipt = detail.status.receipt else { throw Failure.denied }
        let response: Response = try await send(Request(op: "release", attempt: detail.attempt,
            binding: binding, receipt: receipt))
        guard response.released else { throw Failure.invalidEvidence }
    }

    private func send<Value: Decodable & Sendable>(_ request: Request) async throws -> Value {
        try await Task.detached {
            let bytes = try JSONEncoder().encode(request) + Data([10])
            let reply = try JSONDecoder().decode(Reply<Value>.self, from: exchange(bytes))
            guard let value = reply.ok else {
                if real && reply.error == Self.diskError { throw Failure.disk }
                throw reply.error == nil ? Failure.invalidEvidence : Failure.denied
            }
            return value
        }.value
    }

    private func exchange(_ bytes: Data) throws -> Data {
        var address = sockaddr_un()
        let path = Array(socketPath.utf8)
        let capacity = MemoryLayout.size(ofValue: address.sun_path)
        guard socketPath.hasPrefix("/"), !path.contains(0), path.count < capacity else {
            throw Failure.unavailable
        }
        let parent = URL(fileURLWithPath: socketPath).deletingLastPathComponent().path
        var stat = Darwin.stat()
        guard lstat(parent, &stat) == 0, stat.st_uid == geteuid(),
              stat.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR), stat.st_mode & 0o777 == 0o700,
              lstat(socketPath, &stat) == 0, stat.st_uid == geteuid(),
              stat.st_mode & mode_t(S_IFMT) == mode_t(S_IFSOCK), stat.st_mode & 0o777 == 0o600
        else { throw Failure.unavailable }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure.unavailable }
        defer { Darwin.close(fd) }
        var noSignal: Int32 = 1
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal,
                         socklen_t(MemoryLayout.size(ofValue: noSignal))) == 0,
              setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout,
                         socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
              setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout,
                         socklen_t(MemoryLayout.size(ofValue: timeout))) == 0 else {
            throw Failure.unavailable
        }
        let addressLength = MemoryLayout<sockaddr_un>.size - capacity + path.count
        address.sun_len = UInt8(addressLength)
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path) }
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(addressLength))
            }
        }
        guard connected == 0 else { throw Failure.unavailable }
        try bytes.withUnsafeBytes { buffer in
            guard let base = buffer.baseAddress else { throw Failure.unavailable }
            var sent = 0
            while sent < buffer.count {
                let count = Darwin.send(fd, base.advanced(by: sent), buffer.count - sent, 0)
                guard count > 0 else { throw Failure.unavailable }
                sent += count
            }
        }
        var frame = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = buffer.withUnsafeMutableBytes { Darwin.recv(fd, $0.baseAddress, $0.count, 0) }
            guard count > 0 else { throw Failure.unavailable }
            let chunk = buffer.prefix(count)
            if let end = chunk.firstIndex(of: 10) {
                guard end == count - 1, frame.count + end <= 8192 else { throw Failure.invalidEvidence }
                frame.append(contentsOf: chunk.prefix(end))
                return frame
            }
            guard frame.count + count <= 8192 else { throw Failure.invalidEvidence }
            frame.append(contentsOf: chunk)
        }
    }
}

@MainActor @Observable
public final class NamedRunnerStagingStore {
    public typealias Adapter = NamedRunnerStagingAdapter
    public struct Draft {
        public var target: Adapter.Target? { didSet { if oldValue != target { preview = nil } } }
        public private(set) var preview: Adapter.Preview?
        public let key = UUID().uuidString

        public init() {}

        mutating func setPreview(_ resolved: Adapter.Preview) {
            if target == resolved.target { preview = resolved }
        }
    }

    private let adapter: Adapter
    private var refreshGeneration = 0
    public private(set) var target: Adapter.Target?
    public private(set) var attempts: [Adapter.Submission] = []
    public private(set) var details: [String: Adapter.Detail] = [:]
    public private(set) var errorMessage: String?
    private(set) var readiness: String?
    public var isReal: Bool { adapter.real }
    public var placementLabel: String {
        isReal ? "This MacBook · Real Linux VM" : "Private simulated check"
    }

    public init(adapter: Adapter) { self.adapter = adapter }

    public func refresh() async {
        refreshGeneration += 1
        let generation = refreshGeneration
        do {
            let device = try await adapter.device()
            let submissions = try await adapter.attempts()
            var refreshed: [String: Adapter.Detail] = [:]
            for attempt in submissions { refreshed[attempt.id] = try await adapter.detail(attempt) }
            guard generation == refreshGeneration else { return }
            target = device.target
            readiness = device.readiness
            attempts = submissions
            details = refreshed
            errorMessage = nil
        } catch {
            guard generation == refreshGeneration else { return }
            target = nil
            readiness = nil
            details = [:]
            errorMessage = "Private staging evidence unavailable. Waiting to reconnect."
        }
    }

    func resolve(_ draft: Draft, check: String = Adapter.check,
                 placement: String = "named-runner") async throws -> Adapter.Preview {
        guard let selected = draft.target, selected == target else { throw Adapter.Failure.denied }
        return try await adapter.preview(target: selected, check: check, placement: placement)
    }

    func submit(_ draft: Draft) async throws -> String {
        guard let preview = draft.preview, draft.target == preview.target,
              target == preview.target else { throw Adapter.Failure.denied }
        return try await adapter.submit(preview, key: draft.key)
    }

    func release(_ detail: Adapter.Detail) async throws {
        guard let current = details[detail.attempt], current.status.binding == detail.status.binding,
              current.status.receipt == detail.status.receipt,
              current.status.target == target else { throw Adapter.Failure.denied }
        try await adapter.release(current)
    }
}
