import Foundation

/// Lossless JSON fields for the daemon-owned preset schemas. Null and omitted keys stay distinct.
public enum ConfigurationJSON: Codable, Hashable, Sendable {
  case null, bool(Bool), number(Double), string(String), array([ConfigurationJSON]), object([String: ConfigurationJSON])
  public init(from decoder: Decoder) throws {
    let value = try decoder.singleValueContainer()
    if value.decodeNil() { self = .null }
    else if let decoded = try? value.decode(Bool.self) { self = .bool(decoded) }
    else if let decoded = try? value.decode(String.self) { self = .string(decoded) }
    else if let decoded = try? value.decode(Double.self) { self = .number(decoded) }
    else if let decoded = try? value.decode([ConfigurationJSON].self) { self = .array(decoded) }
    else { self = .object(try value.decode([String: ConfigurationJSON].self)) }
  }
  public func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    switch self {
    case .null: try value.encodeNil()
    case .bool(let item): try value.encode(item)
    case .number(let item): try value.encode(item)
    case .string(let item): try value.encode(item)
    case .array(let item): try value.encode(item)
    case .object(let item): try value.encode(item)
    }
  }
  public var string: String? { if case .string(let value) = self { return value }; return nil }
  public var object: [String: ConfigurationJSON]? { if case .object(let value) = self { return value }; return nil }
  public var array: [ConfigurationJSON]? { if case .array(let value) = self { return value }; return nil }
  public var bool: Bool? { if case .bool(let value) = self { return value }; return nil }
  public var number: Double? { if case .number(let value) = self { return value }; return nil }
  public subscript(_ key: String) -> ConfigurationJSON? { object?[key] }
  public func formatted() -> String {
    let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return (try? String(decoding: encoder.encode(self), as: UTF8.self)) ?? "null"
  }
}

public enum ConfigurationKind: String, Codable, CaseIterable, Sendable, Identifiable {
  case repository, environment, ai, workflow, githubAccess, toolPack, packageFeed, profile
  public var id: String { rawValue }
  public var label: String {
    switch self {
    case .repository: "Repositories"
    case .environment: "Environments"
    case .ai: "AI setups"
    case .workflow: "Workflows"
    case .githubAccess: "GitHub access"
    case .toolPack: "Tool packs"
    case .packageFeed: "Package feeds"
    case .profile: "Profiles"
    }
  }
  public var endpoint: String {
    switch self {
    case .repository: "/repositories"
    case .profile: "/profiles"
    default: "/presets/\(rawValue)"
    }
  }
}
public struct ConfigurationDocument: Codable, Identifiable, Equatable, Sendable {
  public var id: String
  public var kind: ConfigurationKind
  public var name: String
  public var revision: Int
  public var createdAt: String
  public var updatedAt: String
  public var archived: Bool
  public var payload: [String: ConfigurationJSON]
}
public struct ConfigurationWriteRequest: Encodable, Sendable {
  public var id: String?
  public var name: String
  public var payload: [String: ConfigurationJSON]
  public var expectedRevision: Int?
  public init(id: String? = nil, name: String, payload: [String: ConfigurationJSON], expectedRevision: Int? = nil) {
    self.id = id; self.name = name; self.payload = payload; self.expectedRevision = expectedRevision
  }
}
public enum LaunchAccessSelection: Equatable, Sendable {
  case profileDefault, noAccess, preset(String)
}
public struct LaunchSelections: Codable, Equatable, Sendable {
  public var environmentId: String?
  public var aiId: String?
  public var workflowId: String?
  public var githubAccess: LaunchAccessSelection = .profileDefault
  public var toolPackIds: [String]?
  public init() {}
  enum CodingKeys: String, CodingKey { case environmentId, aiId, workflowId, githubAccessId, toolPackIds }
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    environmentId = try container.decodeIfPresent(String.self, forKey: .environmentId)
    aiId = try container.decodeIfPresent(String.self, forKey: .aiId)
    workflowId = try container.decodeIfPresent(String.self, forKey: .workflowId)
    toolPackIds = try container.decodeIfPresent([String].self, forKey: .toolPackIds)
    if !container.contains(.githubAccessId) { githubAccess = .profileDefault }
    else if try container.decodeNil(forKey: .githubAccessId) { githubAccess = .noAccess }
    else { githubAccess = .preset(try container.decode(String.self, forKey: .githubAccessId)) }
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encodeIfPresent(environmentId, forKey: .environmentId)
    try container.encodeIfPresent(aiId, forKey: .aiId)
    try container.encodeIfPresent(workflowId, forKey: .workflowId)
    try container.encodeIfPresent(toolPackIds, forKey: .toolPackIds)
    switch githubAccess {
    case .profileDefault: break
    case .noAccess: try container.encodeNil(forKey: .githubAccessId)
    case .preset(let id): try container.encode(id, forKey: .githubAccessId)
    }
  }
}
public struct LaunchOverrides: Codable, Equatable, Sendable {
  public var repositorySetup: [String: ConfigurationJSON]?
  public var environment: [String: ConfigurationJSON]?
  public var ai: [String: ConfigurationJSON]?
  public var workflow: [String: ConfigurationJSON]?
  public var githubAccess: [String: ConfigurationJSON]?
  public var execution: [String: ConfigurationJSON]?
  public var pim: [[String: ConfigurationJSON]]?
  public var toolPacks: [[String: ConfigurationJSON]]?
  public init() {}
  public mutating func reset(_ category: ConfigurationKind) {
    switch category {
    case .repository: repositorySetup = nil
    case .environment: environment = nil
    case .ai: ai = nil
    case .workflow: workflow = nil
    case .githubAccess: githubAccess = nil
    case .toolPack: toolPacks = nil
    case .profile, .packageFeed: break
    }
  }
}
public struct LaunchReferenceRepository: Codable, Equatable, Sendable {
  public var repositoryId: String
  public var ref: String
  public var access: String = "read"
  public init(repositoryId: String, ref: String) { self.repositoryId = repositoryId; self.ref = ref }
}
public struct LaunchSource: Codable, Equatable, Sendable {
  public var podId: String
  public var digest: String
  public var configuration: String
  public init(podId: String, digest: String, configuration: String) {
    self.podId = podId; self.digest = digest; self.configuration = configuration
  }
}
public struct LaunchDelegationSelection: Codable, Hashable, Sendable {
  public let policyId: String
  public let revision: Int
  public init(policyId: String, revision: Int) { self.policyId = policyId; self.revision = revision }
  public var isValid: Bool { UUID(uuidString: policyId) != nil && revision > 0 }
}

public struct LaunchDelegationPolicy: Decodable, Identifiable, Sendable {
  public let policyId: String
  public let revision: Int
  public let name: String
  public let repositoryId: String
  public var id: String { policyId }
  public var selection: LaunchDelegationSelection { .init(policyId: policyId, revision: revision) }
}

public struct LaunchDelegationPreview: Decodable, Sendable {
  public struct Source: Decodable, Sendable { public let commit: String; public let tree: String; public let ref: String }
  public struct Worker: Decodable, Sendable {
    public let role: String; public let files: [String]; public let accountId: String
    public let modelRequests: Int; public let observedTokenStop: Int; public let wallSeconds: Int
  }
  public struct Reviewer: Decodable, Sendable { public let accountId: String; public let tokenBudget: Int }
  public let digest: String
  public let requestId: String
  public let policyId: String
  public let revision: Int
  public let name: String
  public let source: Source
  public let workers: [Worker]
  public let workerModelRequests: Int
  public let maxConcurrentWorkers: Int
  public let reviewer: Reviewer
  public func matches(_ request: ComposableLaunchRequest) -> Bool {
    request.delegation == LaunchDelegationSelection(policyId: policyId, revision: revision)
      && request.requestId == requestId && Self.hex(digest, count: 64)
      && Self.hex(source.commit, count: 40) && Self.hex(source.tree, count: 40)
      && source.ref.hasPrefix("refs/heads/") && workers.count == 2
      && Set(workers.map(\.role)).count == workers.count
      && workers.allSatisfy { !$0.files.isEmpty && (1...64).contains($0.modelRequests)
        && $0.observedTokenStop > 0 && $0.wallSeconds > 0 }
      && workers.reduce(0) { $0 + $1.modelRequests } == workerModelRequests
      && (1...2).contains(maxConcurrentWorkers) && reviewer.tokenBudget > 0
  }
  fileprivate static func hex(_ value: String, count: Int) -> Bool {
    value.utf8.count == count && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }
}

public struct ComposableLaunchRequest: Codable, Equatable, Sendable {
  public var source: LaunchSource?
  public var repositoryId: String?
  public var repositorySetupId: String?
  public var emptyWorkspace: Bool?
  public var profileId: String?
  public var task: String
  public var work: [String: ConfigurationJSON]?
  public var intent: String?
  public var selections: LaunchSelections?
  public var overrides: LaunchOverrides?
  public var requiredSidecarIds: [String]?
  public var referenceRepositories: [LaunchReferenceRepository]?
  public var expectedDigest: String?
  public var requestId: String?
  public var requireParentEnrollment: Bool?
  public var delegation: LaunchDelegationSelection?
  public init(repositoryId: String? = nil, profileId: String? = nil, task: String = "") {
    self.repositoryId = repositoryId; self.profileId = profileId; self.task = task
  }
  public mutating func select(_ kind: ConfigurationKind, id: String?) {
    if requireParentEnrollment != true { expectedDigest = nil; requestId = nil }
    if selections == nil { selections = LaunchSelections() }
    switch kind {
    case .repository: repositoryId = id; repositorySetupId = nil; emptyWorkspace = nil
    case .profile: profileId = id
    case .environment: selections?.environmentId = id; requiredSidecarIds = nil
    case .ai: selections?.aiId = id
    case .workflow: selections?.workflowId = id
    case .githubAccess: selections?.githubAccess = id.map(LaunchAccessSelection.preset) ?? .noAccess
    case .toolPack, .packageFeed: break
    }
    overrides?.reset(kind)
  }
}

/// Retains the full preview, including provenance, pinned references and future schema fields.
public struct EffectiveLaunchPreview: Codable, Equatable, Sendable {
  public var fields: [String: ConfigurationJSON]
  public init(from decoder: Decoder) throws { fields = try decoder.singleValueContainer().decode([String: ConfigurationJSON].self) }
  public func encode(to encoder: Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(fields) }
  public var digest: String { fields["digest"]?.string ?? "" }
  public var intent: String { fields["intent"]?.string ?? "task" }
  public var nativeGoalRunOnly: Bool { fields["nativeGoalRunOnly"]?.bool == true }
  public var repositoryName: String { fields["repository"]?["config"]?["remote"]?.string ?? "Empty workspace" }
  public var mainModel: String { fields["ai"]?["main"]?["model"]?.string ?? "" }
  public var executionTarget: String { fields["resolvedExecution"]?["target"]?.string ?? "" }
  public var memoryGb: Double? { fields["resolvedExecution"]?["main"]?["memoryGb"]?.number }
  public var delegation: LaunchDelegationPreview? {
    guard let value = fields["delegationPreview"], let bytes = try? JSONEncoder().encode(value) else { return nil }
    return try? JSONDecoder().decode(LaunchDelegationPreview.self, from: bytes)
  }

  public func referenceInputBundle() throws -> InputBundleReference? {
    guard let value = fields["work"]?["inputBundle"], value != .null else { return nil }
    let bundle = try JSONDecoder().decode(InputBundleReference.self, from: JSONEncoder().encode(value))
    try bundle.validateManifest()
    return bundle
  }
}

public extension ComposableLaunchRequest {
  static func decodeJSON(_ data: Data) throws -> Self {
    let value = try JSONDecoder().decode(ConfigurationJSON.self, from: data)
    guard let fields = value.object else { throw LaunchJSONError.invalid("Launch configuration must be an object") }
    let allowed: Set<String> = ["source", "repositoryId", "repositorySetupId", "emptyWorkspace", "profileId", "task", "work", "intent", "selections", "overrides", "requiredSidecarIds", "referenceRepositories", "expectedDigest", "requestId", "requireParentEnrollment", "delegation"]
    guard Set(fields.keys).isSubset(of: allowed) else { throw LaunchJSONError.invalid("Unknown launch fields: \(Set(fields.keys).subtracting(allowed).sorted().joined(separator: ", "))") }
    for (key, field) in fields where field == .null { throw LaunchJSONError.invalid("\(key) cannot be null; omit it to use its default") }
    if let source = fields["source"] {
      guard let value = source.object, Set(value.keys) == ["podId", "digest", "configuration"],
        let podId = value["podId"]?.string, !podId.isEmpty,
        let digest = value["digest"]?.string, digest.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil,
        ["original", "current", "worker"].contains(value["configuration"]?.string ?? "") else {
        throw LaunchJSONError.invalid("Source requires a pod, snapshot digest and original/current configuration choice")
      }
    }
    if let overrides = fields["overrides"]?.object {
      let categories: Set<String> = ["repositorySetup", "environment", "ai", "workflow", "githubAccess", "execution", "pim", "toolPacks"]
      guard Set(overrides.keys).isSubset(of: categories), !overrides.values.contains(.null) else { throw LaunchJSONError.invalid("Unknown or null override category") }
    }
    if let selections = fields["selections"]?.object {
      let keys: Set<String> = ["environmentId", "aiId", "workflowId", "githubAccessId", "toolPackIds"]
      guard Set(selections.keys).isSubset(of: keys) else { throw LaunchJSONError.invalid("Unknown preset selection") }
      for (key, field) in selections where field == .null && key != "githubAccessId" { throw LaunchJSONError.invalid("\(key) cannot be null") }
    }
    if let delegation = fields["delegation"], Set(delegation.object?.keys.map { $0 } ?? []) != ["policyId", "revision"] {
      throw LaunchJSONError.invalid("Delegation requires a saved policy and revision.")
    }
    let request = try JSONDecoder().decode(Self.self, from: data)
    try request.validateParentEnrollment()
    try request.validateSavedDelegation(requirePreview: false)
    return request
  }

  func validateSavedDelegation(requirePreview: Bool) throws {
    guard let delegation else { return }
    guard delegation.isValid, let repositoryId, !repositoryId.isEmpty, emptyWorkspace != true,
      intent == nil || intent == "task", source == nil, requireParentEnrollment == nil,
      let requestId, UUID(uuidString: requestId) != nil else {
      throw LaunchJSONError.invalid("Saved delegation requires a fresh repository Task and its exact request ID.")
    }
    if requirePreview {
      guard let expectedDigest, LaunchDelegationPreview.hex(expectedDigest, count: 64) else {
        throw LaunchJSONError.invalid("Review the saved delegation plan before launching.")
      }
    }
  }

  func validateParentEnrollment() throws {
    guard let requireParentEnrollment else { return }
    guard requireParentEnrollment, let requestId, UUID(uuidString: requestId) != nil,
      let expectedDigest, expectedDigest.utf8.count == 64,
      expectedDigest.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      intent == "task", !task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw LaunchJSONError.invalid("Parent enrollment requires a Task, its exact request UUID, and its enrolled launch digest.")
    }
  }
}
public enum LaunchJSONError: LocalizedError {
  case invalid(String)
  public var errorDescription: String? { switch self { case .invalid(let message): message } }
}
