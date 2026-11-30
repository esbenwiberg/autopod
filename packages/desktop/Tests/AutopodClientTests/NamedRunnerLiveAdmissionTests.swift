import Foundation
import Testing
@testable import AutopodClient

@Test(arguments: ["macbook", "unlisted-runner", ""])
func namedAndUnknownTargetsFailBeforeLiveTransport(target: String) async throws {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [UnexpectedPlacementTransport.self]
  let api = DaemonAPI(baseURL: URL(string: "https://placement-test.invalid")!, token: "synthetic",
    session: URLSession(configuration: configuration))
  let legacy = CreateSessionRequest(profileName: "sample", task: "sample", executionTarget: target)
  var composable = ComposableLaunchRequest(task: "sample")
  composable.overrides = LaunchOverrides()
  composable.overrides?.execution = ["target": .string(target)]
  let reason = try #require(LiveExecutionTarget.blockingReason(for: target))

  do {
    _ = try await api.createPod(legacy)
    Issue.record("Legacy creation accepted an unsupported execution target")
  } catch DaemonError.badRequest(let message) {
    #expect(message == reason)
  }
  do {
    let inherited = CreateSessionRequest(profileName: "sample", task: "sample")
    _ = try await api.createPod(inherited, profileExecutionTarget: target)
    Issue.record("Legacy creation accepted an unsupported inherited target")
  } catch DaemonError.badRequest(let message) {
    #expect(message == reason)
  }
  do {
    _ = try await api.resolveLaunch(composable)
    Issue.record("Composable preview accepted an unsupported execution target")
  } catch DaemonError.badRequest(let message) {
    #expect(message == reason)
  }
  do {
    _ = try await api.launchPod(composable)
    Issue.record("Composable creation accepted an unsupported execution target")
  } catch DaemonError.badRequest(let message) {
    #expect(message == reason)
  }
}

@Test func launchWithoutPlacementEvidenceFailsBeforeTransport() async throws {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [UnexpectedPlacementTransport.self]
  let api = DaemonAPI(baseURL: URL(string: "https://placement-test.invalid")!, token: "synthetic",
    session: URLSession(configuration: configuration))
  do {
    _ = try await api.createPod(CreateSessionRequest(profileName: "sample", task: "sample"))
    Issue.record("Legacy creation accepted an unverified profile")
  } catch DaemonError.badRequest(let message) {
    #expect(message.contains("inherited execution target"))
  }
  do {
    var request = ComposableLaunchRequest(profileId: "sample", task: "sample")
    request.expectedDigest = String(repeating: "a", count: 64)
    _ = try await api.launchPod(request)
    Issue.record("Composable creation accepted an unverified inherited target")
  } catch DaemonError.badRequest(let message) {
    #expect(message.contains("inherited execution target"))
  }
}

@Test func liveAdmissionDistinguishesOmissionFromExplicitInvalidValues() {
  #expect(LiveExecutionTarget.blockingReason(for: nil) == nil)
  #expect(LiveExecutionTarget.blockingReason(forField: nil) == nil)
  #expect(LiveExecutionTarget.blockingReason(for: "local") == nil)
  #expect(LiveExecutionTarget.blockingReason(for: "sandbox") == nil)
  #expect(LiveExecutionTarget.blockingReason(forField: .null) != nil)
  #expect(LiveExecutionTarget.blockingReason(forField: .number(1)) != nil)
}

private final class UnexpectedPlacementTransport: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    Issue.record("Unsupported target reached live transport")
    client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
  }

  override func stopLoading() {}
}
