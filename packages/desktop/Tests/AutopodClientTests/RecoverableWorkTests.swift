import CryptoKit
import Foundation
import Testing
@testable import AutopodClient

@Suite struct RecoverableWorkTests {
  @Test(arguments: ["thoughtful", "envious", "distant"])
  func syntheticIncidentSavesVerifiedBytes(scenario: String) throws {
    let fixture = try Fixture(scenario)
    let root = try privateFolder(); defer { try? FileManager.default.removeItem(at: root) }
    let summary = try RecoverableWorkWriter.review(fixture.export, receipt: fixture.export.receipt, candidate: fixture.choice)
    let saved = try RecoverableWorkWriter.save(fixture.export, receipt: fixture.export.receipt, candidate: fixture.choice, in: root)
    #expect(try Data(contentsOf: saved.appending(path: "manifest.json")) == Data(fixture.export.manifest.utf8))
    switch scenario {
    case "thoughtful":
      #expect(summary.changes?.count == 1)
      #expect(try Data(contentsOf: saved.appending(path: "source/integrated.swift")) == Data("integrated pinned base\n".utf8))
    case "envious":
      #expect(summary.changes?.count == 2)
      let exec = saved.appending(path: "source/layout.sh")
      #expect(try Data(contentsOf: exec) == Data("inert file\n".utf8))
      #expect((try FileManager.default.attributesOfItem(atPath: exec.path)[.posixPermissions] as? NSNumber)?.intValue == 0o700)
    default:
      #expect(summary.changes == nil && summary.attachments == ["screenshot.png"])
      #expect(!FileManager.default.fileExists(atPath: saved.appending(path: "source").path))
      #expect(try Data(contentsOf: saved.appending(path: "inputs/screenshot.png")) == Fixture.png)
      #expect(try String(contentsOf: saved.appending(path: "brief.json"), encoding: .utf8).contains("swift test"))
    }
    #expect(throws: (any Error).self) {
      _ = try RecoverableWorkWriter.save(fixture.export, receipt: fixture.export.receipt, candidate: fixture.choice, in: root)
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: root.path).count == 1)
  }

  @Test func rejectsTamperedBytesAndCaseCollisionsBeforeWritingAnything() throws {
    let root = try privateFolder(); defer { try? FileManager.default.removeItem(at: root) }
    for input in [try Fixture("envious", tamper: true), try Fixture("envious", extra: "source/Layout.sh"),
                  try Fixture("envious", extra: "source/../outside"), try Fixture("envious", wrongTree: true)] {
      #expect(throws: (any Error).self) {
        _ = try RecoverableWorkWriter.save(input.export, receipt: input.export.receipt, candidate: input.choice, in: root)
      }
      #expect(try FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty)
    }
  }

  @Test func connectionChangeAtFinalizationLeavesNoPartialExport() throws {
    let fixture = try Fixture("thoughtful")
    let root = try privateFolder(); defer { try? FileManager.default.removeItem(at: root) }
    #expect(throws: (any Error).self) {
      _ = try RecoverableWorkWriter.save(fixture.export, receipt: fixture.export.receipt, candidate: fixture.choice, in: root) {
        throw URLError(.userAuthenticationRequired)
      }
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty)
  }

  @Test func validatesScopeAndSeparatesZeroFromBrief() throws {
    let valid = try Fixture("distant")
    try valid.discovery.validate(podId: "original")
    #expect(throws: (any Error).self) { try valid.discovery.validate(podId: "unrelated") }
    #expect(valid.discovery.candidates.first?.changedCount == 0)
    #expect(valid.discovery.candidates.last?.kind == "brief")
    #expect(valid.discovery.candidates.last?.changedCount == nil)
  }

  @Test func dispositionIsScopedOptionalAndNotAnAuthorization() throws {
    let discovery = try Fixture("envious").discovery
    let generation = discovery.generation
    var raw = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(discovery)) as? [String: Any])
    func decode(_ value: Any) throws -> [String] {
      raw["deliveryDisposition"] = value
      let fresh = try JSONDecoder().decode(RecoverableWorkDiscovery.self, from: JSONSerialization.data(withJSONObject: raw))
      try fresh.validate(podId: discovery.podId)
      return fresh.dispositionSummary
    }
    var evidence: [String: Any] = ["contract": "delivery-disposition-v1", "podId": discovery.podId, "generation": generation,
      "deliveryReconciliationRequired": false, "unavailable": [], "delivery": [
        ["kind": "reported", "scope": "task_only", "generation": generation, "relation": "independent_reimplementation"],
        ["kind": "provider_merged", "scope": "retained_candidate", "generation": generation - 1, "relation": "includes_source"]],
      "custody": ["records": [["operationId": "hold1", "generation": generation, "disposition": "held"]], "costs": "may_continue"]]
    let lines = try decode(evidence)
    #expect(lines.contains { $0.contains("does not prove") })
    #expect(lines.contains { $0.hasPrefix("Historical generation") && $0.contains("including the retained candidate") })
    #expect(lines.contains { $0.contains("Cleanup is on hold") })
    #expect(lines.contains { $0.contains("charges") })
    evidence["deliveryReconciliationRequired"] = true
    #expect(try decode(evidence).contains { $0.contains("inclusion is unresolved") })
    evidence["podId"] = "other"
    #expect(try decode(evidence) == discovery.dispositionSummary)
    #expect(try decode("unsupported") == discovery.dispositionSummary)
  }

  private func privateFolder() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appending(path: "recoverable-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    return root
  }
}

private struct Fixture {
  let export: RecoverableWorkExport
  let choice: RecoverableWorkDiscovery.Candidate
  let discovery: RecoverableWorkDiscovery
  static let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRBoAAAAASUVORK5CYII=")!

  init(_ scenario: String, tamper: Bool = false, extra: String? = nil, wrongTree: Bool = false) throws {
    let nilValue = NSNull()
    let digest = String(repeating: "a", count: 64)
    let base = String(repeating: "b", count: 40)
    let head = String(repeating: "c", count: 40)
    let brief = scenario == "distant"
    let sources: [(String, String, Data)] = switch scenario {
    case "thoughtful": [("integrated.swift", "100644", Data("integrated pinned base\n".utf8))]
    case "envious": [("layout.sh", "100755", Data("inert file\n".utf8)), ("reply.swift", "100644", Data("saved reply\n".utf8))]
    default: []
    }
    func gitHash(_ kind: String, _ bytes: Data) -> Data {
      Data(Insecure.SHA1.hash(data: Data("\(kind) \(bytes.count)\0".utf8) + bytes))
    }
    func hex<S: Sequence>(_ bytes: S) -> String where S.Element == UInt8 {
      bytes.map { String(format: "%02x", $0) }.joined()
    }
    let treeBody = sources.reduce(into: Data()) { data, item in
      data += Data("\(item.1) \(item.0)\0".utf8) + gitHash("blob", item.2)
    }
    let tree = wrongTree ? String(repeating: "d", count: 40) : hex(gitHash("tree", treeBody))
    let sourceChoice: [String: Any] = ["id": "checkpoint-1", "kind": scenario == "thoughtful" ? "retained-selection" : "checkpoint",
      "digest": digest, "head": head, "tree": tree, "comparisonBase": base, "generation": 1,
      "pinnedBase": scenario == "thoughtful" ? base as Any : nilValue, "changedCount": sources.count]
    let briefChoice: [String: Any] = ["id": "brief", "kind": "brief", "digest": digest, "generation": 1]
    let selected = brief ? briefChoice : sourceChoice
    let discovery = try JSONSerialization.data(withJSONObject: ["version": 1, "podId": "original", "generation": 1,
      "status": brief ? "failed" : "review_required", "candidates": [sourceChoice, briefChoice],
      "inputCount": brief ? 1 : 0, "externalReferenceCount": 0, "launchBlocker": "No qualified runner"])
    self.discovery = try JSONDecoder().decode(RecoverableWorkDiscovery.self, from: discovery)
    choice = try #require(self.discovery.candidates.first(where: { $0.id == (brief ? "brief" : "checkpoint-1") }))
    let attachment: [(String, String, Data)] = brief ? [("inputs/screenshot.png", "100644", Self.png)] : []
    var groups = [("brief.json", "100644", Data(#"{"facts":["swift test"],"task":"fixture"}"#.utf8))] +
      sources.map { ("source/" + $0.0, $0.1, $0.2) } + attachment
    if let extra { groups.append((extra, "100644", Data())) }
    let entries: [[String: Any]] = groups.map { name, mode, bytes in
      ["path": name, "mode": mode, "size": bytes.count, "sha256": hex(SHA256.hash(data: bytes))]
    }
    let changes: Any = brief ? nilValue : sources.map { ["path": $0.0, "kind": "added", "after": $0.1] }
    let manifest = try JSONSerialization.data(withJSONObject: ["version": 1, "podId": "original", "candidate": selected,
      "files": entries, "changes": changes, "omittedInputs": []], options: [.sortedKeys])
    let transferred = zip(entries, groups).map { entry, item in
      var copy = entry
      copy["base64"] = tamper && item.0 == "source/layout.sh" ? Data(repeating: 65, count: item.2.count).base64EncodedString() : item.2.base64EncodedString()
      return copy
    }
    let body = try JSONSerialization.data(withJSONObject: ["version": 1, "id": UUID().uuidString, "podId": "original",
      "expectedDigest": digest, "manifestHash": hex(SHA256.hash(data: manifest)), "expiresAt": "2026-12-02T12:15:00Z",
      "manifest": String(decoding: manifest, as: UTF8.self), "files": transferred])
    export = try JSONDecoder().decode(RecoverableWorkExport.self, from: body)
  }
}
