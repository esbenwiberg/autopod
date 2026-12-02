import Foundation

public struct RecoverableWorkDiscovery: Codable, Sendable {
  public let version: Int
  public let podId: String
  public let generation: Int
  public let start: String?
  public let baseBranch: String?
  public let status: String
  public let originalRecovery: OriginalRecovery?
  public let candidates: [Candidate]
  public let inputCount: Int
  public let externalReferenceCount: Int
  public let launchBlocker: String
  public let launchAvailable: Bool?

  public struct OriginalRecovery: Codable, Sendable {
    public let requestId: String
    public let needsIntegration: Bool
    public let pinnedBase: String?
  }
  public struct Candidate: Codable, Identifiable, Sendable {
    public let id: String
    public let kind: String
    public let digest: String
    public let head: String?
    public let tree: String?
    public let comparisonBase: String?
    public let pinnedBase: String?
    public let savedAt: String?
    public let generation: Int
    public let cycle: Int?
    public let ownerRequest: String?
    public let blocker: String?
    public let changedCount: Int?

    public var isBrief: Bool { kind == "brief" }
    public var title: String {
      switch kind {
      case "retained-selection": "Selected retained candidate"
      case "retained-prepared": "Original prepared checkpoint"
      case "checkpoint": "Saved checkpoint"
      case "brief": "Original brief only"
      default: "Unsupported saved source"
      }
    }
  }

  public func validate(podId: String) throws {
    guard version == 1, self.podId == podId, generation > 0, (0...50).contains(inputCount),
      candidates.count <= 7, candidates.last?.isBrief == true,
      Set(candidates.map(\.id)).count == candidates.count,
      candidates.allSatisfy({ candidate in
        ["retained-selection", "retained-prepared", "checkpoint", "brief"].contains(candidate.kind) &&
        candidate.digest.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil &&
        candidate.generation > 0 && candidate.generation <= generation &&
        (!candidate.isBrief || (candidate.id == "brief" && candidate.head == nil && candidate.tree == nil && candidate.changedCount == nil)) &&
        (candidate.blocker != nil || candidate.isBrief || (candidate.head != nil && candidate.tree != nil && candidate.changedCount != nil))
      }) else { throw URLError(.badServerResponse) }
  }
}

public struct RecoverableWorkPreparation: Codable, Sendable {
  public let requestId: String
  public let candidateId: String
  public let expectedDigest: String
  public let mode: String

  public init(candidate: RecoverableWorkDiscovery.Candidate, requestId: UUID = UUID()) {
    self.requestId = requestId.uuidString.lowercased()
    self.candidateId = candidate.id
    self.expectedDigest = candidate.digest
    self.mode = candidate.isBrief ? "brief" : "copy"
  }
}

public struct RecoverableWorkReceipt: Codable, Equatable, Sendable {
  public let version: Int
  public let id: String
  public let podId: String
  public let expectedDigest: String
  public let manifestHash: String
  public let expiresAt: String

  public func validate(podId: String, request: RecoverableWorkPreparation) throws {
    guard version == 1, self.podId == podId, request.expectedDigest == expectedDigest,
      UUID(uuidString: id) != nil,
      manifestHash.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil
    else { throw URLError(.badServerResponse) }
  }
}

public struct RecoverableWorkExport: Decodable, Sendable {
  public let receipt: RecoverableWorkReceipt
  public let manifest: String
  public let files: [File]

  public struct File: Decodable, Sendable {
    public let path: String
    public let mode: String
    public let size: Int
    public let sha256: String
    public let base64: String
  }

  public init(from decoder: Decoder) throws {
    receipt = try RecoverableWorkReceipt(from: decoder)
    let container = try decoder.container(keyedBy: CodingKeys.self)
    manifest = try container.decode(String.self, forKey: .manifest)
    files = try container.decode([File].self, forKey: .files)
  }
  private enum CodingKeys: String, CodingKey { case manifest, files }
}
