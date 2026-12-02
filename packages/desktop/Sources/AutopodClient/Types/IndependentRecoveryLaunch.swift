import CryptoKit
import Foundation

/// Local compartment key only. Authorization remains entirely with the daemon's verified JWT.
public enum IndependentRecoveryActor {
  public static func scope(token: String?) -> String? {
    guard let token, token.utf8.count < 64_000 else { return nil }
    let parts = DaemonAuth.normalizeBearerToken(token).split(separator: ".")
    guard parts.count == 3 else { return nil }
    var payload = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
    guard let bytes = Data(base64Encoded: payload),
      let claims = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
      let oid = claims["oid"] as? String, !oid.isEmpty,
      let iss = claims["iss"] as? String, !iss.isEmpty,
      let aud = claims["aud"] as? String, !aud.isEmpty,
      let key = try? JSONEncoder().encode([oid, iss, aud])
    else { return nil }
    return SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined()
  }
}

public struct IndependentRecoveryReviewRequest: Codable, Equatable, Sendable {
  public let candidateId: String
  public let expectedDigest: String
  public let mode: String
  public let scope: String
  public let taskTokens: Int
  public let reviewerTokens: Int
  public let validationRetries: Int

  public init(candidate: RecoverableWorkDiscovery.Candidate, scope: String,
    taskTokens: Int, reviewerTokens: Int, validationRetries: Int) {
    candidateId = candidate.id
    expectedDigest = candidate.digest
    mode = candidate.isBrief ? "brief" : "copy"
    self.scope = scope.trimmingCharacters(in: .whitespacesAndNewlines)
    self.taskTokens = taskTokens
    self.reviewerTokens = reviewerTokens
    self.validationRetries = validationRetries
  }
}

public struct IndependentRecoveryDecision: Codable, Equatable, Sendable {
  public let requestId: String
  public let digest: String
}

public struct IndependentRecoveryReview: Decodable, Sendable {
  public let version: Int
  public let originalPodId: String
  public let requestId: String
  public let digest: String
  public let mode: String
  public let candidateId: String
  public let sourceDigest: String
  public let scope: String
  public let repository: String
  public let baseBranch: String
  public let branch: String
  public let head: String
  public let tree: String
  public let base: String
  public let qualification: String
  public let platform: String
  public let profileName: String
  public let runtime: String
  public let model: String
  public let checks: [String]
  public let requiredFacts: [RequiredFactResponse]
  public let contract: SpecContractResponse?
  public let originalBrief: String?
  public let attachments: [Attachment]
  public let taskTokens: Int
  public let reviewerTokens: Int
  public let validationRetries: Int
  public let expiresAt: String

  public struct Attachment: Decodable, Sendable {
    public let path: String
    public let sha256: String
  }

  public var decision: IndependentRecoveryDecision { .init(requestId: requestId, digest: digest) }

  public func validate(podId: String, request: IndependentRecoveryReviewRequest) throws {
    guard version == 1, originalPodId == podId, UUID(uuidString: requestId) != nil,
      digest.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil,
      [head, tree, base].allSatisfy({ $0.range(of: #"^[a-f0-9]{40}$"#, options: .regularExpression) != nil }),
      branch == "autopod/recovery-\(requestId)", branch != baseBranch,
      mode == request.mode, candidateId == request.candidateId, sourceDigest == request.expectedDigest,
      scope == request.scope, taskTokens == request.taskTokens,
      reviewerTokens == request.reviewerTokens, validationRetries == request.validationRetries,
      mode != "brief" || head == base
    else { throw URLError(.badServerResponse) }
  }
}

public struct IndependentRecoveryLaunchReceipt: Decodable, Sendable {
  public let version: Int
  public let originalPodId: String
  public let requestId: String
  public let digest: String
  public let podId: String

  public func validate(original: String, decision: IndependentRecoveryDecision) throws {
    guard version == 1, original == originalPodId, requestId == decision.requestId,
      digest == decision.digest, podId != original,
      podId.range(of: #"^[a-zA-Z0-9_-]{1,128}$"#, options: .regularExpression) != nil
    else { throw URLError(.badServerResponse) }
  }
}
