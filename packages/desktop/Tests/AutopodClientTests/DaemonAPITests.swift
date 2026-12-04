import Foundation
import Testing
@testable import AutopodClient

@Test func frozenDependencyAuditDistinguishesExplicitOffFromMissingHistory() throws {
  let decoder = JSONDecoder()
  func enabled(_ json: String) throws -> Bool? {
    try decoder.decode(FrozenDependencyAuditConfiguration.self, from: Data(json.utf8)).enabled
  }
  #expect(try enabled(#"{"repository":{"setup":{}}}"#) == nil)
  #expect(try enabled(#"{"repository":null}"#) == nil)
  #expect(try enabled(#"{"repository":{"setup":{}},"provenance":{"repository.setup.dependencyAudit":{"source":"default"}}}"#) == false)
  #expect(try enabled(#"{"repository":{"setup":{"dependencyAudit":{"tool":"npm"}}}}"#) == true)
}
import AutopodDesktop
import AutopodUI

// MARK: - Basic init

@Test func daemonAPIInitializes() async throws {
  let api = DaemonAPI(
    baseURL: URL(string: "http://localhost:3000")!,
    token: "test-token"
  )
  let url = await api.baseURL
  #expect(url.absoluteString == "http://localhost:3000")
}

@Test func daemonAPINormalizesBearerTokenInput() async throws {
  let api = DaemonAPI(
    baseURL: URL(string: "http://localhost:3000")!,
    token: "  Bearer test-token\n"
  )
  let token = await api.token
  #expect(token == "test-token")
}

@Test func daemonAPIUsesDynamicTokenProviderForRequests() async throws {
  let recorder = RequestRecorder()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [RecordingURLProtocol.self]
  RecordingURLProtocol.healthHandler = { request in
    await recorder.record(request.value(forHTTPHeaderField: "Authorization"))
    let response = HTTPURLResponse(
      url: request.url!,
      statusCode: 200,
      httpVersion: nil,
      headerFields: ["Content-Type": "application/json"]
    )!
    return (response, #"{"status":"ok"}"#.data(using: .utf8)!)
  }
  defer { RecordingURLProtocol.healthHandler = nil }

  let api = DaemonAPI(
    baseURL: URL(string: "https://daemon.example.com")!,
    initialToken: "stale-token",
    session: URLSession(configuration: configuration),
    tokenProvider: { "fresh-token" }
  )

  #expect(try await api.healthCheck())
  #expect(await recorder.authorizationHeaders == ["Bearer fresh-token"])
}

@Test func nativeAppPreviewWaitsForReadyURL() async throws {
  let config = URLSessionConfiguration.ephemeral
  config.protocolClasses = [RecordingURLProtocol.self]
  RecordingURLProtocol.previewHandler = { req in
    #expect(req.httpMethod == "POST")
    #expect(req.url?.path == "/pods/web/preview")
    #expect(req.timeoutInterval >= 120)
    let response = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
    return (response, Data(#"{"previewUrl":"https://assigned.example.invalid"}"#.utf8))
  }
  defer { RecordingURLProtocol.previewHandler = nil }
  let api = DaemonAPI(baseURL: URL(string: "https://daemon.example.invalid")!, token: "test", session: URLSession(configuration: config))
  #expect(try await api.startPreview("web") == "https://assigned.example.invalid")
}

@Test func dockerPreviewWaitsForReachabilityEvenWhenSupervisorIsRunning() async throws {
  var probes = 0
  try await DaemonAPI.waitForPreviewReachability(interval: .zero) { _ in
    probes += 1
    return PreviewStatus(
      running: true, reachable: probes == 2, restartCount: 0, lastError: nil, previewUrl: nil
    )
  }
  #expect(probes == 2)
}

@Test func dockerPreviewReportsSupervisorErrorAtDeadline() async {
  do {
    try await DaemonAPI.waitForPreviewReachability(timeout: .milliseconds(500)) { _ in
      PreviewStatus(
        running: false, reachable: false, restartCount: 1,
        lastError: "Start command exited", previewUrl: nil
      )
    }
    Issue.record("An unreachable preview must not be opened")
  } catch {
    #expect(error.localizedDescription == "Start command exited")
  }
}

// MARK: - Response decoding tests

@Test func partialPodOptionsDeriveResolvedDefaults() throws {
  let decoder = JSONDecoder()
  let suiteWins = try decoder.decode(
    PodConfigResponse.self,
    from: Data(#"{"agentMode":"auto","output":"pr","validationSuite":"off","validate":1}"#.utf8)
  )
  #expect(suiteWins.validate == false)
  #expect(suiteWins.promotable == false)

  let explicit = try decoder.decode(
    PodConfigResponse.self,
    from: Data(#"{"agentMode":"interactive","output":"none","validate":1,"promotable":0}"#.utf8)
  )
  #expect(explicit.validate == true)
  #expect(explicit.promotable == false)

  let profile = try decoder.decode(
    ProfileResponse.self,
    from: Data(
      #"{"name":"partial","pod":{"agentMode":"interactive","output":"branch","validationSuite":"full"},"version":1,"createdAt":"2026-07-01T00:00:00Z","updatedAt":"2026-07-01T00:00:00Z"}"#.utf8
    )
  )
  #expect(profile.pod?.validate == true)
  #expect(profile.pod?.promotable == true)
}

@Test func sessionNestedPartialProfilePodOptionsDecode() throws {
  let json = """
  {
    "id":"reduced-gopher","profileName":"mint","task":"Historical pod","status":"complete",
    "model":"sonnet","runtime":"claude","executionTarget":"local","branch":"autopod/reduced-gopher",
    "containerId":null,"worktreePath":null,"validationAttempts":1,"maxValidationAttempts":3,
    "lastValidationResult":null,"pendingEscalation":null,"escalationCount":0,"skipValidation":false,
    "createdAt":"2026-07-01T00:00:00Z","startedAt":"2026-07-01T00:00:01Z",
    "completedAt":"2026-07-01T00:10:00Z","updatedAt":"2026-07-01T00:10:00Z","userId":"user",
    "filesChanged":1,"linesAdded":2,"linesRemoved":0,"previewUrl":null,"prUrl":null,
    "plan":null,"progress":null,"claudeSessionId":null,"outputMode":"pr",
    "options":{"agentMode":"auto","output":"pr","validate":true,"promotable":false},
    "inputTokens":0,"outputTokens":0,"costUsd":0,"commitCount":1,
    "profileSnapshot":{
      "name":"mint",
      "pod":{"agentMode":"auto","output":"pr","validationSuite":"full"},
      "version":1,"createdAt":"2026-07-01T00:00:00Z","updatedAt":"2026-07-01T00:00:00Z"
    }
  }
  """.data(using: .utf8)!

  let session = try JSONDecoder().decode(SessionResponse.self, from: json)
  #expect(session.profileSnapshot?.pod?.validate == true)
  #expect(session.profileSnapshot?.pod?.promotable == false)
}

@Test func compactPodAPITraversesPagesWithoutDetailRequests() async throws {
  let recorder = PathRecorder()
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [RecordingURLProtocol.self]
  RecordingURLProtocol.podsHandler = { request in
    await recorder.record(request.url!)
    let hasCursor = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?
      .queryItems?.contains(where: { $0.name == "cursor" }) == true
    let id = hasCursor ? "older" : "newer"
    let next = hasCursor ? "null" : #""next-page""#
    let body = """
    {"pods":[{
      "id":"\(id)","title":"\(id) title","taskExcerpt":"Searchable second line","taskSummary":null,"profileName":"test",
      "status":"complete","model":"sonnet","runtime":"claude","executionTarget":"local",
      "branch":"autopod/\(id)","baseBranch":"main","seriesId":null,"seriesName":null,
      "options":{"agentMode":"auto","output":"pr","validationSuite":"full"},
      "hasWebUi":false,"previewUrl":null,"containerId":null,"worktreePath":null,
      "createdAt":"2026-07-01T00:00:00Z","startedAt":null,"runningAt":null,
      "updatedAt":"2026-07-01T00:00:00Z","completedAt":null,"lastHeartbeatAt":null,
      "failureReason":null,"mergeBlockReason":null,"lastCorrectionMessage":null,
      "pendingEscalationSummary":null,"progressSummary":null
    }],"nextCursor":\(next)}
    """
    let response = HTTPURLResponse(
      url: request.url!, statusCode: 200, httpVersion: nil,
      headerFields: ["Content-Type": "application/json"]
    )!
    return (response, Data(body.utf8))
  }
  defer { RecordingURLProtocol.podsHandler = nil }

  let api = DaemonAPI(
    baseURL: URL(string: "https://daemon.example.com")!,
    token: "token",
    session: URLSession(configuration: configuration)
  )
  let pods = try await api.listAllCompactPods(limit: 1)

  #expect(pods.map(\.id) == ["newer", "older"])
  #expect(await recorder.paths == ["/pods", "/pods"])
  #expect(await recorder.queries.allSatisfy { $0.contains("compact=true") })
}

@Test func sessionResponseDecodes() throws {
  let json = """
  {
    "id": "feat-oauth-a1b2",
    "profileName": "my-app",
    "task": "Add OAuth",
    "status": "running",
    "model": "opus",
    "runtime": "claude",
    "executionTarget": "local",
    "branch": "feat/oauth",
    "containerId": "abc123",
    "worktreePath": null,
    "validationAttempts": 0,
    "maxValidationAttempts": 3,
    "lastValidationResult": null,
    "pendingEscalation": null,
    "escalationCount": 0,
    "skipValidation": false,
    "createdAt": "2026-04-01T09:00:00Z",
    "startedAt": "2026-04-01T09:00:05Z",
    "completedAt": null,
    "updatedAt": "2026-04-01T09:05:00Z",
    "userId": "user-1",
    "filesChanged": 5,
    "linesAdded": 89,
    "linesRemoved": 12,
    "previewUrl": null,
    "prUrl": null,
    "plan": { "summary": "Add OAuth flow", "steps": ["Setup routes", "Add middleware"] },
    "progress": { "phase": "implementation", "description": "Writing routes", "currentPhase": 3, "totalPhases": 5 },
    "claudeSessionId": null,
    "outputMode": "pr",
    "baseBranch": null,
    "recoveryWorktreePath": null,
    "lastHeartbeatAt": null,
    "inputTokens": 15000,
    "outputTokens": 3000,
    "costUsd": 0.42,
    "commitCount": 2,
    "lastCommitAt": "2026-04-01T09:04:00Z"
  }
  """.data(using: .utf8)!

  let pod = try JSONDecoder().decode(SessionResponse.self, from: json)
  #expect(pod.id == "feat-oauth-a1b2")
  #expect(pod.status == "running")
  #expect(pod.plan?.steps.count == 2)
  #expect(pod.progress?.currentPhase == 3)
  #expect(pod.costUsd == 0.42)
  #expect(pod.commitCount == 2)
}

@Test func sessionStatsResponseDecodesBareStatusMap() throws {
  let json = """
  {
    "running": 2,
    "validated": 3,
    "complete": 8
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionStatsResponse.self, from: json)

  #expect(response.counts["running"] == 2)
  #expect(response.counts["validated"] == 3)
  #expect(response.counts["complete"] == 8)
}

@Test func sessionStatsResponseDecodesWrappedByStatusMap() throws {
  let json = """
  {
    "total": 568,
    "byStatus": {
      "running": 0,
      "validated": 3,
      "complete": 465,
      "killed": 89
    }
  }
  """.data(using: .utf8)!

  let response = try JSONDecoder().decode(SessionStatsResponse.self, from: json)

  #expect(response.counts["running"] == 0)
  #expect(response.counts["validated"] == 3)
  #expect(response.counts["complete"] == 465)
  #expect(response.counts["killed"] == 89)
}

@Test func profileResponseDecodes() throws {
  let json = """
  {
    "name": "my-app",
    "repoUrl": "https://github.com/org/my-app.git",
    "defaultBranch": "main",
    "template": "node22-pw",
    "buildCommand": "pnpm build",
    "startCommand": "pnpm start",
    "healthPath": "/api/health",
    "healthTimeout": 120,
    "smokePages": [{ "path": "/" }, { "path": "/login" }],
    "maxValidationAttempts": 3,
    "defaultModel": "opus",
    "defaultRuntime": "claude",
    "executionTarget": "local",
    "customInstructions": null,
    "escalation": {
      "askHuman": true,
      "askAi": { "enabled": false, "model": "sonnet", "maxCalls": 3 },
      "autoPauseAfter": 5,
      "humanResponseTimeout": 300
    },
    "extends": null,
    "warmImageTag": null,
    "warmImageBuiltAt": null,
    "mcpServers": [],
    "claudeMdSections": [],
    "skills": [],
    "networkPolicy": { "enabled": true, "mode": "restricted", "allowedHosts": ["api.stripe.com"] },
    "actionPolicy": null,
    "outputMode": "pr",
    "modelProvider": "anthropic",
    "providerAccountId": "team-anthropic",
    "providerCredentials": null,
    "testCommand": "pnpm test",
    "buildTimeout": 300,
    "testTimeout": 600,
    "prProvider": "github",
    "githubPat": "encrypted-value",
    "githubPatExpiresAt": "2026-06-01",
    "privateRegistries": [],
    "registryPat": null,
    "registryPatExpiresAt": null,
    "containerMemoryGb": 4.0,
    "version": 1,
    "createdAt": "2026-03-01T00:00:00Z",
    "updatedAt": "2026-04-01T00:00:00Z"
  }
  """.data(using: .utf8)!

  let profile = try JSONDecoder().decode(ProfileResponse.self, from: json)
  #expect(profile.name == "my-app")
  #expect(profile.template == "node22-pw")
  #expect(profile.smokePages.count == 2)
  #expect(profile.networkPolicy?.mode == "restricted")
  #expect(profile.networkPolicy?.allowedHosts.first == "api.stripe.com")
  #expect(profile.githubPat == "encrypted-value")
  #expect(profile.githubPatExpiresAt == "2026-06-01")
  #expect(profile.containerMemoryGb == 4.0)
  #expect(profile.providerAccountId == "team-anthropic")
}

@Test func piRuntimeAndProfileContractDecode() throws {
  let runtime = try JSONDecoder().decode(ModelsRuntimeKind.self, from: Data(#""pi""#.utf8))
  #expect(runtime == .pi)

  let profile = try JSONDecoder().decode(
    ProfileResponse.self,
    from: Data(
      #"{"name":"pi-profile","defaultRuntime":"pi","modelProvider":"pi","defaultModel":"anthropic/claude-sonnet-4","version":1,"createdAt":"2026-07-16T00:00:00Z","updatedAt":"2026-07-16T00:00:00Z"}"#.utf8
    )
  )
  #expect(profile.defaultRuntime == "pi")
  #expect(profile.modelProvider == "pi")
  #expect(profile.defaultModel == "anthropic/claude-sonnet-4")

  let mapped = ProfileMapper.map(profile)
  #expect(mapped.defaultRuntime == .pi)
  #expect(mapped.modelProvider == .pi)
  let fields = ProfileMapper.mapToFields(mapped)
  #expect(fields["defaultRuntime"] as? String == "pi")
  #expect(fields["modelProvider"] as? String == "pi")
}

@Test func providerAccountFailoverContractDecodesWithoutCredentials() throws {
  let account = try JSONDecoder().decode(
    PublicProviderAccountResponse.self,
    from: Data(
      """
      {
        "id": "claude-max",
        "name": "Claude Max",
        "provider": "max",
        "credentials": null,
        "hasCredentials": true,
        "failoverPolicy": {
          "targets": [
            { "providerAccountId": "openai-pro", "runtime": "codex", "model": "gpt-5.6-terra" }
          ]
        },
        "lastAuthenticatedAt": null,
        "lastUsedAt": null,
        "createdAt": "2026-07-24T00:00:00Z",
        "updatedAt": "2026-07-24T00:00:00Z"
      }
      """.utf8
    )
  )

  #expect(account.failoverPolicy?.targets.first?.providerAccountId == "openai-pro")
  #expect(account.failoverPolicy?.targets.first?.runtime == "codex")
  #expect(account.credentials == nil)
}

@Test func legacyProviderAccountDecodesMissingFailoverPolicyAsNil() throws {
  let account = try JSONDecoder().decode(
    PublicProviderAccountResponse.self,
    from: Data(
      """
      {
        "id": "legacy",
        "name": "Legacy",
        "provider": "openai",
        "credentials": null,
        "hasCredentials": false,
        "createdAt": "",
        "updatedAt": ""
      }
      """.utf8
    )
  )

  #expect(account.failoverPolicy == nil)
}

@Test func profileEditorDecodesTopLevelFailoverResolutionOptionally() throws {
  let payload = try JSONDecoder().decode(
    ProfileEditorResponse.self,
    from: Data(
      """
      {
        "raw": { "name": "child", "version": 1, "createdAt": "", "updatedAt": "" },
        "resolved": { "name": "child", "version": 1, "createdAt": "", "updatedAt": "" },
        "parent": null,
        "sourceMap": {},
        "credentialOwner": null,
        "providerFailoverResolution": {
          "policy": {
            "targets": [
              { "providerAccountId": "openai-pro", "runtime": "codex", "model": "gpt-5" }
            ]
          },
          "source": "account-default"
        }
      }
      """.utf8
    )
  )

  #expect(payload.providerFailoverResolution?.source == "account-default")
  #expect(payload.providerFailoverResolution?.policy?.targets.first?.runtime == "codex")
}

@Test func legacyProfileEditorDecodesMissingFailoverResolutionAsNil() throws {
  let payload = try JSONDecoder().decode(
    ProfileEditorResponse.self,
    from: Data(
      """
      {
        "raw": { "name": "legacy", "version": 1, "createdAt": "", "updatedAt": "" },
        "resolved": { "name": "legacy", "version": 1, "createdAt": "", "updatedAt": "" },
        "parent": null,
        "sourceMap": {},
        "credentialOwner": null
      }
      """.utf8
    )
  )

  #expect(payload.providerFailoverResolution == nil)
}

private actor RequestRecorder {
  private(set) var authorizationHeaders: [String?] = []

  func record(_ header: String?) {
    authorizationHeaders.append(header)
  }
}

private actor PathRecorder {
  private(set) var paths: [String] = []
  private(set) var queries: [String] = []

  func record(_ url: URL) {
    paths.append(url.path)
    queries.append(url.query ?? "")
  }
}

private final class RecordingURLProtocol: URLProtocol, @unchecked Sendable {
  typealias Handler = @Sendable (URLRequest) async throws -> (HTTPURLResponse, Data)

  nonisolated(unsafe) static var previewHandler: Handler?
  nonisolated(unsafe) static var healthHandler: Handler?
  nonisolated(unsafe) static var podsHandler: Handler?

  override class func canInit(with request: URLRequest) -> Bool {
    true
  }

  override class func canonicalRequest(for request: URLRequest) -> URLRequest {
    request
  }

  override func startLoading() {
    let handler = request.url?.path == "/pods/web/preview" ? Self.previewHandler : request.url?.path == "/health" ? Self.healthHandler : Self.podsHandler
    guard let handler else {
      client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
      return
    }

    let request = self.request
    Task { @Sendable [self, request, handler] in
      do {
        let (response, data) = try await handler(request)
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
      } catch {
        client?.urlProtocol(self, didFailWithError: error)
      }
    }
  }

  override func stopLoading() {}
}

@Test func profileResponseDecodesAdvisoryBrowserQaNil() throws {
  let profile = try decodeProfileWithAdvisoryBrowserQa(advisoryBrowserQaFragment: "")

  #expect(profile.pod?.advisoryBrowserQaEnabled == nil)
}

@Test func profileResponseDecodesAdvisoryBrowserQaTrue() throws {
  let profile = try decodeProfileWithAdvisoryBrowserQa(
    advisoryBrowserQaFragment: #","advisoryBrowserQaEnabled": true"#
  )

  #expect(profile.pod?.advisoryBrowserQaEnabled == true)
}

@Test func profileResponseDecodesAdvisoryBrowserQaFalse() throws {
  let profile = try decodeProfileWithAdvisoryBrowserQa(
    advisoryBrowserQaFragment: #","advisoryBrowserQaEnabled": false"#
  )

  #expect(profile.pod?.advisoryBrowserQaEnabled == false)
}

@Test func validationResponseDecodes() throws {
  let json = """
  {
    "podId": "test-1",
    "attempt": 1,
    "timestamp": "2026-04-01T09:10:00Z",
    "setup": { "status": "pass", "output": "tools installed", "duration": 15 },
    "smoke": {
      "status": "pass",
      "build": { "status": "pass", "output": "Build OK", "duration": 45 },
      "health": { "status": "pass", "url": "http://localhost:3001/health", "responseCode": 200, "duration": 2 },
      "pages": [{
        "path": "/",
        "status": "pass",
        "screenshotPath": "/tmp/ss.png",
        "screenshotBase64": null,
        "consoleErrors": [],
        "assertions": [],
        "loadTime": 350
      }]
    },
    "test": { "status": "pass", "duration": 120, "stdout": "All tests passed", "stderr": null },
    "taskReview": {
      "status": "pass",
      "reasoning": "Implementation looks correct",
      "issues": [],
      "model": "opus",
      "screenshots": [],
      "diff": "diff --git a/foo.ts b/foo.ts\\n...",
      "requirementsCheck": [{ "criterion": "Login works", "met": true, "note": null }]
    },
    "advisoryBrowserQa": {
      "status": "error",
      "reasoning": "Exploratory browser QA found polish issues.",
      "model": "gpt-5",
      "durationMs": 2500,
      "observations": [{
        "id": "advisory-1",
        "scenarioId": "scenario-login",
        "status": "fail",
        "summary": "Login form overflows on mobile",
        "details": "The submit button is clipped at 390px width.",
        "screenshots": [{
          "url": "/pods/test-1/screenshots/advisory/advisory-0.png",
          "source": "advisory",
          "path": "advisory-0"
        }],
        "suggestedFacts": ["Add a responsive login viewport fact."]
      }],
      "screenshots": [{
        "url": "/pods/test-1/screenshots/advisory/advisory-0.png",
        "source": "advisory",
        "path": "advisory-0"
      }]
    },
    "overall": "pass",
    "duration": 180
  }
  """.data(using: .utf8)!

  let result = try JSONDecoder().decode(ValidationResponse.self, from: json)
  #expect(result.overall == "pass")
  #expect(result.setup?.status == "pass")
  #expect(result.setup?.output == "tools installed")
  #expect(result.smoke.pages.count == 1)
  #expect(result.test?.status == "pass")
  #expect(result.taskReview?.requirementsCheck?.first?.met == true)
  #expect(result.advisoryBrowserQa?.status == "error")
  #expect(result.advisoryBrowserQa?.observations.first?.suggestedFacts?.count == 1)
  #expect(result.advisoryBrowserQa?.screenshots.first?.source == "advisory")
}

@Test func validationResponseDecodesInfrastructureFailureAndHistoricalRowsRemainCompatible() throws {
  let currentJSON = """
  {
    "podId": "infra-1",
    "attempt": 1,
    "timestamp": "2026-07-31T14:03:31Z",
    "smoke": {
      "status": "pass",
      "build": { "status": "pass", "output": "", "duration": 45 },
      "health": { "status": "skip", "url": "", "responseCode": null, "duration": 0 },
      "pages": []
    },
    "test": { "status": "skip", "duration": 4, "stdout": "", "stderr": "" },
    "taskReview": null,
    "infrastructureFailure": {
      "phase": "test",
      "code": "AZURE_SANDBOX_HTTP_ERROR",
      "statusCode": 403,
      "message": "Azure Sandboxes returned an empty 403",
      "retryable": true
    },
    "overall": "fail",
    "duration": 49
  }
  """.data(using: .utf8)!

  let current = try JSONDecoder().decode(ValidationResponse.self, from: currentJSON)
  #expect(current.test?.status == "skip")
  #expect(current.infrastructureFailure?.phase == "test")
  #expect(current.infrastructureFailure?.statusCode == 403)

  let historicalJSON = """
  {
    "podId": "historical-infra-1",
    "attempt": 1,
    "timestamp": "2026-07-01T09:10:00Z",
    "smoke": {
      "status": "pass",
      "build": { "status": "pass", "output": "", "duration": 45 },
      "health": { "status": "skip", "url": "", "responseCode": null, "duration": 0 },
      "pages": []
    },
    "taskReview": null,
    "overall": "pass",
    "duration": 45
  }
  """.data(using: .utf8)!

  let historical = try JSONDecoder().decode(ValidationResponse.self, from: historicalJSON)
  #expect(historical.infrastructureFailure == nil)
}

@Test func validationResponseDecodesHistoricalWithoutSetup() throws {
  let json = """
  {
    "podId": "historical-1",
    "attempt": 1,
    "timestamp": "2026-04-01T09:10:00Z",
    "smoke": {
      "status": "pass",
      "build": { "status": "pass", "output": "", "duration": 45 },
      "health": { "status": "skip", "url": "", "responseCode": null, "duration": 0 },
      "pages": []
    },
    "overall": "pass",
    "duration": 180
  }
  """.data(using: .utf8)!

  let result = try JSONDecoder().decode(ValidationResponse.self, from: json)
  #expect(result.setup == nil)
  #expect(result.smoke.build.status == "pass")
}

@Test func systemEventParsesSetupPhaseCompletion() throws {
  let json = """
  {
    "type": "pod.validation_phase_completed",
    "timestamp": "2026-04-01T09:10:00Z",
    "podId": "test-1",
    "phase": "setup",
    "phaseStatus": "fail",
    "setupResult": {
      "status": "fail",
      "output": "pip install -e .",
      "duration": 1234,
      "error": "ruff not found"
    }
  }
  """.data(using: .utf8)!

  let raw = try JSONDecoder().decode(RawSystemEvent.self, from: json)
  let event = SystemEvent.parse(raw)

  switch event {
  case .validationPhaseCompleted(let id, let phase, let result):
    #expect(id == "test-1")
    #expect(phase == .setup)
    #expect(result.phaseStatus == "fail")
    #expect(result.setupResult?.error == "ruff not found")
  default:
    Issue.record("Expected validationPhaseCompleted event")
  }
}

@Test func advisoryBrowserQaResponseDecodesSkippedStatus() throws {
  let json = """
  {
    "status": "skipped",
    "reasoning": "No web UI was available for advisory browser QA.",
    "model": null,
    "durationMs": 5,
    "observations": [],
    "screenshots": []
  }
  """.data(using: .utf8)!

  let result = try JSONDecoder().decode(AdvisoryBrowserQaResponse.self, from: json)
  #expect(result.status == "skipped")
  #expect(result.reasoning == "No web UI was available for advisory browser QA.")
  #expect(result.observations.isEmpty)
}

private func decodeProfileWithAdvisoryBrowserQa(
  advisoryBrowserQaFragment: String
) throws -> ProfileResponse {
  let json = """
  {
    "name": "app",
    "pod": {
      "agentMode": "auto",
      "output": "pr",
      "validate": true\(advisoryBrowserQaFragment),
      "promotable": false
    },
    "version": 1,
    "createdAt": "2026-05-25T00:00:00Z",
    "updatedAt": "2026-05-25T00:00:00Z"
  }
  """.data(using: .utf8)!

  return try JSONDecoder().decode(ProfileResponse.self, from: json)
}

@Test func systemEventParses() throws {
  let json = """
  {
    "type": "pod.status_changed",
    "timestamp": "2026-04-01T09:05:00Z",
    "_eventId": 42,
    "podId": "test-1",
    "previousStatus": "running",
    "newStatus": "validating"
  }
  """.data(using: .utf8)!

  let raw = try JSONDecoder().decode(RawSystemEvent.self, from: json)
  let event = SystemEvent.parse(raw)

  switch event {
  case .statusChanged(let id, let from, let to):
    #expect(id == "test-1")
    #expect(from == "running")
    #expect(to == "validating")
  default:
    Issue.record("Expected statusChanged event")
  }
}

@Test func systemEventParsesFirewallDenied() throws {
  let json = """
  {
    "type": "pod.firewall_denied",
    "timestamp": "2026-06-08T07:32:18.686Z",
    "_eventId": 283824,
    "podId": "delightful-clownfish",
    "sni": "oraios-software.de",
    "src": "172.19.0.2"
  }
  """.data(using: .utf8)!

  let raw = try JSONDecoder().decode(RawSystemEvent.self, from: json)
  let event = SystemEvent.parse(raw)

  switch event {
  case .firewallDenied(let podId, let timestamp, let sni, let src):
    #expect(podId == "delightful-clownfish")
    #expect(timestamp == "2026-06-08T07:32:18.686Z")
    #expect(sni == "oraios-software.de")
    #expect(src == "172.19.0.2")
  default:
    Issue.record("Expected firewallDenied event")
  }
}

@Test func firewallDenialResponseDecodes() throws {
  let json = """
  {
    "eventId": 283824,
    "timestamp": "2026-06-08T07:32:18.686Z",
    "sni": "oraios-software.de",
    "src": "172.19.0.2"
  }
  """.data(using: .utf8)!

  let denial = try JSONDecoder().decode(FirewallDenialResponse.self, from: json)

  #expect(denial.id == 283824)
  #expect(denial.sni == "oraios-software.de")
  #expect(denial.src == "172.19.0.2")
}

@Test func agentEventResponseDecodesEventId() throws {
  let json = """
  {
    "eventId": 42,
    "type": "status",
    "timestamp": "2026-06-02T08:00:00Z",
    "message": "Creating worktree"
  }
  """.data(using: .utf8)!

  let event = try JSONDecoder().decode(AgentEventResponse.self, from: json)

  #expect(event.eventId == 42)
  #expect(event.message == "Creating worktree")
}

@Test func agentEventResponseDecodesFirewallReplayFields() throws {
  let json = """
  {
    "eventId": 283824,
    "type": "firewall_denied",
    "timestamp": "2026-06-08T07:32:18.686Z",
    "message": "Denied egress: oraios-software.de",
    "output": "Source: 172.19.0.2",
    "sni": "oraios-software.de",
    "src": "172.19.0.2"
  }
  """.data(using: .utf8)!

  let event = try JSONDecoder().decode(AgentEventResponse.self, from: json)

  #expect(event.eventId == 283824)
  #expect(event.type == "firewall_denied")
  #expect(event.sni == "oraios-software.de")
  #expect(event.src == "172.19.0.2")
}

@Test func createSessionRequestEncodes() throws {
  let contract = SpecContractResponse(
    contractVersion: 1,
    title: "Brief contract",
    dependsOn: [],
    scenarios: [
      ContractScenarioResponse(
        id: "scenario-ui",
        given: ["A user opens New Pod"],
        when: ["They preview a brief"],
        then: ["The contract metadata is sent"]
      ),
    ],
    requiredFacts: [
      RequiredFactResponse(
        id: "fact-wire",
        proves: ["scenario-ui"],
        kind: "unit-test",
        artifact: FactArtifactResponse(path: "Tests/WireTests.swift", change: "update"),
        command: "swift test --filter WireTests"
      ),
    ],
    humanReview: []
  )
  let req = CreateSessionRequest(
    profileName: "my-app",
    task: "Add OAuth login",
    model: "opus",
    contract: contract,
    briefTitle: "Brief contract",
    touches: ["packages/desktop/Sources/AutopodUI"],
    doesNotTouch: ["packages/daemon/src/pods/pod-manager.ts"],
    outputMode: "pr"
  )

  let data = try JSONEncoder().encode(req)
  let dict = try JSONSerialization.jsonObject(with: data) as! [String: Any]
  #expect(dict["profileName"] as? String == "my-app")
  #expect(dict["task"] as? String == "Add OAuth login")
  #expect(dict["model"] as? String == "opus")
  #expect(dict["briefTitle"] as? String == "Brief contract")
  #expect(dict["touches"] as? [String] == ["packages/desktop/Sources/AutopodUI"])
  #expect(dict["doesNotTouch"] as? [String] == ["packages/daemon/src/pods/pod-manager.ts"])
  let encodedContract = dict["contract"] as? [String: Any]
  #expect(encodedContract?["title"] as? String == "Brief contract")
  #expect((encodedContract?["requiredFacts"] as? [[String: Any]])?.first?["id"] as? String == "fact-wire")
  // Optional fields should not be present when nil
  #expect(dict["branch"] == nil)
  #expect(dict["runtime"] == nil)
}

@Test func daemonHealthPreservesUnknownAndStaleEvidence() throws {
  let legacy = try JSONDecoder().decode(DaemonHealthSnapshot.self, from: Data(#"{"status":"ok"}"#.utf8))
  #expect(legacy.releaseSummary == "Release identity unavailable")
  #expect(legacy.backupSummary.contains("freshness unverified"))
  let current = try JSONDecoder().decode(DaemonHealthSnapshot.self, from: Data(#"{"status":"ok","release":{"commitSha":"abc","dirty":true},"backup":{"state":"stale","lastCompletedAt":"2026-09-01T00:00:00Z"}}"#.utf8))
  #expect(current.releaseSummary == "abc · modified source")
  #expect(current.backupSummary.contains("stale"))
}

@Test func validationTimeoutSummaryPreservesBudgetAndCleanup() throws {
  let json = """
  {"phase":"test","code":"EXEC_EXIT_UNVERIFIED","retryable":false,
   "message":"Timeout", "execution":{"cause":"timeout","timeoutMs":600000,"cleanup":"failed"}}
  """
  let failure = try JSONDecoder().decode(ValidationInfrastructureFailureResponse.self, from: Data(json.utf8))
  #expect(failure.executionSummary.contains("600.0 seconds"))
  #expect(failure.executionSummary.contains("Cleanup failed"))
  #expect(failure.executionSummary.contains("Automatic retry blocked"))
  #expect(failure.executionSummary.contains("partial test output"))
}

@Test func legacyValidationInfrastructureSummaryDoesNotClaimTestsNeverRan() throws {
  let json = """
  {"phase":"test","code":"EXEC_EXIT_UNVERIFIED","retryable":false,"message":"Exit unknown"}
  """
  let failure = try JSONDecoder().decode(ValidationInfrastructureFailureResponse.self, from: Data(json.utf8))
  #expect(failure.execution == nil)
  #expect(failure.executionSummary == "Validation did not complete. Exit unknown")
}
