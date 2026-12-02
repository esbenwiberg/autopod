import CryptoKit
import Darwin
import Foundation

/// Validates the exact reviewed manifest and tree, then moves a private staging directory into place.
/// No extraction of archives, symlink following, overwrites, automatic opening, or execution.
public enum RecoverableWorkWriter {
  private struct Manifest: Decodable {
    let version: Int
    let podId: String
    let candidate: RecoverableWorkDiscovery.Candidate
    let files: [Entry]
    let changes: [Change]?
    let omittedInputs: [Omission]
  }
  public struct Change: Decodable, Sendable {
    public let path: String
    public let kind: String
    public let before: String?
    public let after: String?
  }
  public struct Omission: Decodable, Sendable {
    public let index: Int
    public let reason: String
  }
  public struct Summary: Sendable {
    public let changes: [Change]?
    public let attachments: [String]
    public let omissions: [Omission]
  }
  private struct Entry: Decodable, Equatable {
    let path: String
    let mode: String
    let size: Int
    let sha256: String
  }
  private struct Verified {
    let entry: Entry
    let bytes: Data
  }
  private struct TreeNode {
    var dirs: [String: TreeNode] = [:]
    var blobs: [String: (String, Data)] = [:]

    mutating func add(_ parts: ArraySlice<String>, mode: String, oid: Data) {
      guard let first = parts.first else { return }
      if parts.count == 1 { blobs[first] = (mode, oid) }
      else { dirs[first, default: TreeNode()].add(parts.dropFirst(), mode: mode, oid: oid) }
    }
    func hash(_ width: Int) -> Data {
      let order = (dirs.keys.map { $0 + "/" } + blobs.keys).sorted()
      var body = Data()
      for key in order {
        if key.hasSuffix("/"), let child = dirs[String(key.dropLast())] {
          body.append(Data("40000 \(key.dropLast())\0".utf8))
          body.append(child.hash(width))
        } else if let (mode, hash) = blobs[key] {
          body.append(Data("\(mode) \(key)\0".utf8))
          body.append(hash)
        }
      }
      return RecoverableWorkWriter.gitHash("tree", body, width)
    }
  }

  private static func gitHash(_ type: String, _ bytes: Data, _ width: Int) -> Data {
    var input = Data("\(type) \(bytes.count)\0".utf8)
    input.append(bytes)
    // SHA-1 is the addressed Git object's format, not the transport-security hash.
    return width == 40 ? Data(Insecure.SHA1.hash(data: input)) : Data(SHA256.hash(data: input))
  }
  private static func hex<S: Sequence>(_ bytes: S) -> String where S.Element == UInt8 {
    bytes.map { String(format: "%02x", $0) }.joined()
  }
  private static let invalid = URLError(.badServerResponse)

  private static func verify(
    _ export: RecoverableWorkExport, receipt: RecoverableWorkReceipt, candidate: RecoverableWorkDiscovery.Candidate
  ) throws -> [Verified] {
    let packet = Data(export.manifest.utf8)
    guard export.receipt == receipt, receipt.version == 1, receipt.expectedDigest == candidate.digest,
      packet.count <= 1_500_000, hex(SHA256.hash(data: packet)) == receipt.manifestHash,
      export.files.count <= 2_051 else { throw invalid }
    let manifest = try JSONDecoder().decode(Manifest.self, from: packet)
    guard manifest.version == 1, manifest.podId == receipt.podId,
      manifest.candidate.id == candidate.id, manifest.candidate.digest == candidate.digest,
      manifest.candidate.kind == candidate.kind, manifest.candidate.head == candidate.head,
      manifest.candidate.tree == candidate.tree, manifest.candidate.comparisonBase == candidate.comparisonBase,
      manifest.candidate.pinnedBase == candidate.pinnedBase, manifest.candidate.blocker == nil,
      manifest.files.count == export.files.count else { throw invalid }
    var seen: [String: (spelling: String, leaf: Bool)] = [:]
    var bytes = 0
    var root = TreeNode()
    var briefCount = 0
    let width = candidate.tree?.count ?? 0
    let verified = try zip(manifest.files, export.files).map { entry, file in
      try Task.checkCancellation()
      guard entry == Entry(path: file.path, mode: file.mode, size: file.size, sha256: file.sha256),
        ["100644", "100755"].contains(entry.mode), (0...(2 * 1024 * 1024)).contains(entry.size),
        entry.path.utf8.count <= 240 else { throw invalid }
      let parts = entry.path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
      guard parts.count <= 16 else { throw invalid }
      for (index, part) in parts.enumerated() {
        guard part.range(of: #"^[a-zA-Z0-9_. +@(),=-]{1,120}$"#, options: .regularExpression) != nil,
          !part.hasSuffix("."), !part.hasSuffix(" "),
          part.range(of: #"^(?: |\.git$|\.gitmodules$|\.env(?:$|\.)|\.autopod$|\.ssh$|\.aws$|\.npmrc$|\.netrc$|\.DS_Store$)|\.(?:pem|pfx|p12|key|mobileprovision)$"#,
            options: [.regularExpression, .caseInsensitive]) == nil else { throw invalid }
        let spelling = parts.prefix(index + 1).joined(separator: "/")
        let key = spelling.lowercased()
        let leaf = index + 1 == parts.count
        if let prior = seen[key], prior.spelling != spelling || prior.leaf || leaf { throw invalid }
        seen[key] = (spelling, leaf)
      }
      bytes += entry.size
      guard bytes <= 8 * 1024 * 1024, file.base64.utf8.count == ((entry.size + 2) / 3) * 4,
        let data = Data(base64Encoded: file.base64), data.count == entry.size,
        hex(SHA256.hash(data: data)) == entry.sha256 else { throw invalid }
      switch parts[0] {
      case "brief.json" where parts.count == 1 && entry.mode == "100644": briefCount += 1
      case "source" where parts.count > 1 && !candidate.isBrief && [40, 64].contains(width):
        root.add(parts.dropFirst(), mode: entry.mode, oid: gitHash("blob", data, width))
      case "inputs" where parts.count > 1 && entry.mode == "100644": break
      default: throw invalid
      }
      return Verified(entry: entry, bytes: data)
    }
    guard briefCount == 1, candidate.isBrief || ([40, 64].contains(width) && hex(root.hash(width)) == candidate.tree) else { throw invalid }
    return verified
  }

  public static func review(
    _ export: RecoverableWorkExport, receipt: RecoverableWorkReceipt, candidate: RecoverableWorkDiscovery.Candidate
  ) throws -> Summary {
    let verified = try verify(export, receipt: receipt, candidate: candidate)
    let manifest = try JSONDecoder().decode(Manifest.self, from: Data(export.manifest.utf8))
    guard manifest.changes?.count == candidate.changedCount, manifest.omittedInputs.count <= 50 else { throw invalid }
    return Summary(changes: manifest.changes,
      attachments: verified.map(\.entry.path).filter { $0.hasPrefix("inputs/") }.map { String($0.dropFirst(7)) },
      omissions: manifest.omittedInputs)
  }

  public static func save(
    _ export: RecoverableWorkExport, receipt: RecoverableWorkReceipt, candidate: RecoverableWorkDiscovery.Candidate,
    in parent: URL, beforeCommit: () throws -> Void = {}
  ) throws -> URL {
    let verified = try verify(export, receipt: receipt, candidate: candidate)
    guard parent.isFileURL, let uuid = UUID(uuidString: receipt.id) else { throw invalid }
    let scoped = parent.startAccessingSecurityScopedResource()
    defer { if scoped { parent.stopAccessingSecurityScopedResource() } }
    let parent = parent.resolvingSymlinksInPath()
    func parentIdentity() throws -> stat {
      var st = stat()
      guard lstat(parent.path, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR,
        st.st_uid == geteuid(), st.st_mode & 0o022 == 0 else { throw CocoaError(.fileWriteNoPermission) }
      return st
    }
    let originalParent = try parentIdentity()
    let stage = parent.appendingPathComponent(".autopod-staging-\(UUID().uuidString)", isDirectory: true)
    let final = parent.appendingPathComponent("Autopod Recovery \(uuid.uuidString)", isDirectory: true)
    guard mkdir(stage.path, 0o700) == 0 else { throw CocoaError(.fileWriteUnknown) }
    var committed = false
    defer { if !committed { try? FileManager.default.removeItem(at: stage) } }
    let fm = FileManager.default
    func write(_ data: Data, at file: URL, mode: mode_t) throws {
      let fd = open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode)
      guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
      let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
      try output.write(contentsOf: data)
      guard fchmod(fd, mode) == 0 else { throw CocoaError(.fileWriteUnknown) }
      try output.synchronize()
      try output.close()
    }
    try write(Data(export.manifest.utf8), at: stage.appendingPathComponent("manifest.json"), mode: 0o600)
    if !candidate.isBrief {
      try fm.createDirectory(at: stage.appendingPathComponent("source", isDirectory: true), withIntermediateDirectories: false,
        attributes: [.posixPermissions: 0o700])
    }
    for item in verified {
      try Task.checkCancellation()
      let file = stage.appendingPathComponent(item.entry.path)
      try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
      try write(item.bytes, at: file, mode: item.entry.mode == "100755" ? 0o700 : 0o600)
    }
    try Task.checkCancellation()
    try beforeCommit()
    let currentParent = try parentIdentity()
    guard currentParent.st_dev == originalParent.st_dev, currentParent.st_ino == originalParent.st_ino,
      renamex_np(stage.path, final.path, UInt32(RENAME_EXCL)) == 0 else { throw CocoaError(.fileWriteUnknown) }
    committed = true
    return final
  }
}
