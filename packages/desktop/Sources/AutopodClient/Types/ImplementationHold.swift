import CryptoKit
import Foundation

public struct QuestionActivityResponse: Codable, Equatable, Sendable {
  public let decisionId: String
  public let workerActivityAt: String?
  public let agentSettledAt: String?
  public let sourcePreservedAt: String?

  public init(decisionId: String, workerActivityAt: String? = nil, agentSettledAt: String? = nil, sourcePreservedAt: String? = nil) {
    self.decisionId = decisionId
    self.workerActivityAt = workerActivityAt
    self.agentSettledAt = agentSettledAt
    self.sourcePreservedAt = sourcePreservedAt
  }
}

public struct ImplementationHoldOffer: Codable, Equatable, Sendable {
  public let version: Int
  public let decisionId: String
  public let generation: Int
  public let contractDigest: String
  public let availableFactIds: [String]

  public init(version: Int = 1, decisionId: String, generation: Int, contractDigest: String, availableFactIds: [String]) {
    self.version = version
    self.decisionId = decisionId
    self.generation = generation
    self.contractDigest = contractDigest
    self.availableFactIds = availableFactIds
  }
}

public struct ImplementationHoldChoice: Equatable, Sendable {
  public let offer: ImplementationHoldOffer
  public let factIds: [String]

  public init(offer: ImplementationHoldOffer, factIds: [String]) {
    self.offer = offer
    self.factIds = factIds.sorted()
  }

  public var isValid: Bool {
    offer.version == 1 && !factIds.isEmpty && Set(factIds).count == factIds.count
      && Set(factIds).isSubset(of: Set(offer.availableFactIds))
  }
}

public struct ImplementationHoldReceipt: Codable, Equatable, Sendable {
  public struct Actor: Codable, Equatable, Sendable {
    public let type: String
    public let userId: String?
    public let displayName: String?
  }

  public let version: Int
  public let decisionId: String
  public let generation: Int
  public let contractDigest: String
  public let factIds: [String]
  public let actor: Actor
  public let respondedAt: String
  public let responseDigest: String

  public func matches(_ choice: ImplementationHoldChoice, message: String) -> Bool {
    version == 1 && decisionId == choice.offer.decisionId && generation == choice.offer.generation
      && contractDigest == choice.offer.contractDigest && factIds.sorted() == choice.factIds
      && actor.type == "human" && responseDigest == SHA256.hash(data: Data(message.utf8)).map { String(format: "%02x", $0) }.joined()
  }
}
