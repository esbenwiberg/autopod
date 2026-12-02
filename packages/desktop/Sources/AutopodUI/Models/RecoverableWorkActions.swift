import AutopodClient
import Foundation

public struct RecoverableWorkActions: Sendable {
  public let scope: String
  public let isCurrent: @MainActor @Sendable () -> Bool
  public let discover: @MainActor @Sendable (String) async throws -> RecoverableWorkDiscovery
  public let prepare: @MainActor @Sendable (String, RecoverableWorkPreparation) async throws -> RecoverableWorkReceipt
  public let download: @MainActor @Sendable (String, RecoverableWorkReceipt) async throws -> RecoverableWorkExport

  public init(scope: String, isCurrent: @escaping @MainActor @Sendable () -> Bool,
    discover: @escaping @MainActor @Sendable (String) async throws -> RecoverableWorkDiscovery,
    prepare: @escaping @MainActor @Sendable (String, RecoverableWorkPreparation) async throws -> RecoverableWorkReceipt,
    download: @escaping @MainActor @Sendable (String, RecoverableWorkReceipt) async throws -> RecoverableWorkExport) {
    self.scope = scope
    self.isCurrent = isCurrent
    self.discover = discover
    self.prepare = prepare
    self.download = download
  }

  public var newTask: IndependentRecoveryActions?

  public static let unavailable = Self(scope: "unavailable", isCurrent: { true },
    discover: { _ in throw DaemonError.serverError(503, "Independent recovery requires a compatible daemon and explicit repository export permission.") },
    prepare: { _, _ in throw URLError(.unsupportedURL) }, download: { _, _ in throw URLError(.unsupportedURL) })
}
