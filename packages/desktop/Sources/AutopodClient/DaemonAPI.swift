import CryptoKit
import Foundation

private final class RefuseDaemonRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

/// Async REST client for the Autopod daemon API.
/// Actor-isolated for thread safety — all methods are safe to call from any context.
public actor DaemonAPI {
  public nonisolated let baseURL: URL
  public let token: String
  private let pod: URLSession
  private let decoder: JSONDecoder
  private let encoder: JSONEncoder
  private let tokenProvider: DaemonAccessTokenProvider?
  /// The daemon binds inherited placement to the preview digest at admission.
  /// Keep recent proofs in this connection so exact-request retries can reuse them.
  private var supportedLaunchDigests: [String] = []

  public init(baseURL: URL, token: String, session: URLSession = .shared) {
    self.baseURL = baseURL
    self.token = Self.normalizeBearerToken(token)
    self.pod = session
    self.decoder = JSONDecoder()
    self.encoder = JSONEncoder()
    self.tokenProvider = nil
  }

  public init(
    baseURL: URL,
    initialToken: String,
    session: URLSession = .shared,
    tokenProvider: @escaping DaemonAccessTokenProvider
  ) {
    self.baseURL = baseURL
    self.token = Self.normalizeBearerToken(initialToken)
    self.pod = session
    self.decoder = JSONDecoder()
    self.encoder = JSONEncoder()
    self.tokenProvider = tokenProvider
  }

  public static func normalizeBearerToken(_ token: String) -> String {
    DaemonAuth.normalizeBearerToken(token)
  }

  public func getRuntimeInventory() async throws -> RuntimeInventoryReport {
    let report: RuntimeInventoryReport = try await request("GET", "/runtime-inventory",
      delegate: RefuseDaemonRedirect(), cachePolicy: .reloadIgnoringLocalCacheData)
    guard report.version == 1 else { throw DaemonError.decodingError("Unsupported runtime inventory version") }
    return report
  }

  // MARK: - Sandbox recovery (never resumes the coding agent)

  public func getSandboxRecovery(_ id: String) async throws -> SandboxRecoveryState {
    try await request("GET", "/pods/\(id)/sandbox-recovery")
  }

  public func recoverSandbox(_ id: String, body: SandboxRecoveryRequest) async throws -> SandboxRecoveryResult {
    try await request("POST", "/pods/\(id)/sandbox-recovery", body: encode(body), timeout: 180)
  }

  // MARK: - Independent, inert work recovery (no compute)

  public func discoverRecoverableWork(_ id: String, actorScope: String? = nil) async throws -> RecoverableWorkDiscovery {
    let result: RecoverableWorkDiscovery = try await request("GET", try recoverableWorkPath(id), timeout: 40,
      delegate: RefuseDaemonRedirect(), expectedRecoveryActor: actorScope)
    try result.validate(podId: id)
    return result
  }

  public func prepareRecoverableWork(_ id: String, body: RecoverableWorkPreparation, actorScope: String? = nil) async throws -> RecoverableWorkReceipt {
    let result: RecoverableWorkReceipt = try await request("POST", try recoverableWorkPath(id) + "/prepare",
      body: encode(body), timeout: 40, delegate: RefuseDaemonRedirect(), expectedRecoveryActor: actorScope)
    try result.validate(podId: id, request: body)
    return result
  }

  public func downloadRecoverableWork(_ id: String, receipt: RecoverableWorkReceipt, actorScope: String? = nil) async throws -> RecoverableWorkExport {
    guard receipt.podId == id, UUID(uuidString: receipt.id) != nil else { throw URLError(.badServerResponse) }
    let endpoint = try recoverableWorkPath(id) + "/exports/" + receipt.id
    var req = URLRequest(url: try makeRequestURL(endpoint), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 40)
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.setValue(try await recoveryAuthorization(actorScope), forHTTPHeaderField: "Authorization")
    try Task.checkCancellation()
    let (stream, response) = try await pod.bytes(for: req, delegate: RefuseDaemonRedirect())
    defer { stream.task.cancel() }
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    let limit = http.statusCode == 200 ? 14 * 1024 * 1024 : 16 * 1024
    guard http.mimeType == "application/json", http.expectedContentLength <= Int64(limit) else {
      throw URLError(.badServerResponse)
    }
    var data = Data()
    for try await byte in stream {
      guard data.count < limit else { throw URLError(.dataLengthExceedsMaximum) }
      data.append(byte)
    }
    guard http.statusCode == 200 else {
      throw DaemonError.serverError(http.statusCode, decodeErrorMessage(data) ?? "The sealed export is unavailable.")
    }
    let result = try decoder.decode(RecoverableWorkExport.self, from: data)
    guard result.receipt == receipt else { throw URLError(.badServerResponse) }
    return result
  }

  public func reviewIndependentRecovery(_ id: String, draft: IndependentRecoveryReviewRequest, actorScope: String) async throws -> IndependentRecoveryReview {
    let result: IndependentRecoveryReview = try await request("POST", try recoverableWorkPath(id) + "/new-task/review",
      body: encode(draft), timeout: 40, delegate: RefuseDaemonRedirect(), expectedRecoveryActor: actorScope)
    try result.validate(podId: id, request: draft)
    return result
  }

  public func confirmIndependentRecovery(_ id: String, decision: IndependentRecoveryDecision, actorScope: String,
    beforeSend: @escaping @MainActor @Sendable () throws -> Void) async throws -> IndependentRecoveryLaunchReceipt {
    let result: IndependentRecoveryLaunchReceipt = try await request("POST", try recoverableWorkPath(id) + "/new-task/confirm",
      body: encode(decision), timeout: 40, delegate: RetainedCleanupTransportDelegate(), beforeSend: beforeSend,
      expectedRecoveryActor: actorScope)
    try result.validate(original: id, decision: decision)
    return result
  }

  public func observeIndependentRecovery(_ id: String, decision: IndependentRecoveryDecision, actorScope: String) async throws -> IndependentRecoveryLaunchReceipt {
    guard UUID(uuidString: decision.requestId) != nil else { throw URLError(.badURL) }
    let result: IndependentRecoveryLaunchReceipt = try await request("GET", try recoverableWorkPath(id) + "/new-task/requests/" + decision.requestId,
      delegate: RefuseDaemonRedirect(), expectedRecoveryActor: actorScope)
    try result.validate(original: id, decision: decision)
    return result
  }

  private func recoveryAuthorization(_ expected: String?) async throws -> String {
    let auth = try await authorizationHeader()
    if let expected, IndependentRecoveryActor.scope(token: auth) != expected {
      throw DaemonError.unauthorized("The signed-in operator changed. Open a new recovery review.")
    }
    return auth
  }

  private func recoverableWorkPath(_ id: String) throws -> String {
    guard id.range(of: #"^[a-zA-Z0-9_-]{1,128}$"#, options: .regularExpression) != nil else { throw URLError(.badURL) }
    return "/pods/\(id)/recoverable-work"
  }

  // MARK: - Source-bound continuation in a separate pod

  public func inspectRecoveryFork(_ id: String) async throws -> RecoveryForkInspection {
    let result: RecoveryForkInspection = try await request("GET", try recoveryForkPath(id))
    try result.validate(podId: id); return result
  }
  public func prepareRecoveryHandoff(_ id: String, body: RecoveryHandoffPreparationRequest) async throws -> RecoveryHandoffPreparation {
    let result: RecoveryHandoffPreparation = try await request("POST", try recoveryForkPath(id) + "/prepare-handoff", body: encode(body), timeout: 180)
    try result.validate(podId: id); return result
  }
  public func getPreparedRecoveryHandoff(_ id: String) async throws -> RecoveryHandoffPreparationState {
    let result: RecoveryHandoffPreparationState = try await request("GET", try recoveryForkPath(id) + "/prepared-handoff")
    try result.validate(podId: id); return result
  }
  public func previewRecoveryFork(_ id: String, input: RecoveryForkInput) async throws -> RecoveryForkPreview {
    guard input.isValid else { throw DaemonError.badRequest("Review the source and continuation instructions first.") }
    let result: RecoveryForkPreview = try await request("POST", try recoveryForkPath(id) + "/preview", body: encode(input))
    try result.validate(podId: id, input: input); return result
  }
  public func createRecoveryFork(_ id: String, body: RecoveryForkRequest) async throws -> RecoveryForkOperation {
    guard body.isValid else { throw DaemonError.badRequest("Recovery decision is invalid; nothing was sent.") }
    let result: RecoveryForkOperation = try await request("POST", try recoveryForkPath(id), body: encode(body), timeout: 180, recoveryForkRejection: (id, body))
    try result.validate(podId: id, request: body); return result
  }
  public func getRecoveryFork(_ id: String, requestId: String) async throws -> RecoveryForkOperation {
    guard requestId.range(of: #"^[a-zA-Z0-9-]{1,64}$"#, options: .regularExpression) != nil else { throw DaemonError.badRequest("Invalid saved recovery decision.") }
    let result: RecoveryForkOperation = try await request("GET", try recoveryForkPath(id) + "/" + requestId)
    try result.validate(podId: id)
    guard result.id == requestId else { throw URLError(.badServerResponse) }
    return result
  }
  private func recoveryForkPath(_ id: String) throws -> String {
    guard id.range(of: #"^[a-zA-Z0-9_-]{1,128}$"#, options: .regularExpression) != nil else { throw DaemonError.badRequest("Invalid source pod.") }
    return "/pods/\(id)/recovery-fork"
  }

  // MARK: - Health

  public func inspectSavedWorkDraft(_ id: String) async throws -> SavedWorkDraftPreview {
    try await request("GET", try savedWorkDraftPath(id))
  }
  public func cancelSavedWorkDraftPreparation(_ id: String, body: SavedWorkDraftPrepare) async throws -> SavedWorkDraftPreparationCancellation {
    try await request("POST", try savedWorkDraftPath(id) + "/cancel-preparation", body: encode(body))
  }
  public func cancelSavedWorkDraft(_ id: String, body: SavedWorkDraftCancel) async throws -> SavedWorkDraftOperation {
    try await request("POST", try savedWorkDraftPath(id) + "/cancel", body: encode(body))
  }
  public func prepareSavedWorkDraft(_ id: String, body: SavedWorkDraftPrepare) async throws -> SavedWorkDraftOperation {
    try await request("POST", try savedWorkDraftPath(id) + "/prepare", body: encode(body), timeout: 180)
  }
  public func confirmSavedWorkDraft(_ id: String, body: SavedWorkDraftConfirm) async throws -> SavedWorkDraftOperation {
    // Allow the daemon's bounded full-tree scan plus provider round trips.
    try await request("POST", try savedWorkDraftPath(id) + "/confirm", body: encode(body), timeout: 600)
  }
  public func observeSavedWorkDraft(_ id: String, requestId: String) async throws -> SavedWorkDraftOperation {
    guard requestId.range(of: #"^[a-zA-Z0-9-]{1,64}$"#, options: .regularExpression) != nil else { throw URLError(.badURL) }
    return try await request("GET", try savedWorkDraftPath(id) + "/" + requestId)
  }
  private func savedWorkDraftPath(_ id: String) throws -> String {
    guard id.range(of: #"^[a-zA-Z0-9_-]{1,128}$"#, options: .regularExpression) != nil else { throw URLError(.badURL) }
    return "/pods/\(id)/saved-work-draft"
  }

  public func healthCheck() async throws -> Bool {
    let _: HealthResponse = try await request("GET", "/health")
    return true
  }

  public func healthSnapshot() async throws -> DaemonHealthSnapshot {
    try await request("GET", "/health")
  }

  public func version() async throws -> String {
    let res: VersionResponse = try await request("GET", "/version")
    return res.version
  }

  // MARK: - Composable configuration
  public func listDeployments() async throws -> [ConfigurationJSON] {
    try await request("GET", "/deployments")
  }
  public func reviewDeployment(_ id: String) async throws -> ConfigurationJSON {
    try await request("GET", "/deployments/\(id)/review")
  }
  public func decideDeployment(_ id: String, body: ConfigurationJSON) async throws -> ConfigurationJSON {
    try await request("POST", "/deployments/\(id)/decision", body: encode(body))
  }
  public func reconcileDeployment(_ id: String, body: ConfigurationJSON) async throws -> ConfigurationJSON {
    try await request("POST", "/deployments/\(id)/reconcile", body: encode(body))
  }

  public func listRegistryCredentials() async throws -> [ConfigurationJSON] {
    try await request("GET", "/configuration/credentials")
  }
  public func saveRegistryCredential(_ id: String?, body: ConfigurationJSON) async throws -> ConfigurationJSON {
    if let id {
      return try await request("PUT", "/configuration/credentials/\(id)", body: encode(body))
    }
    return try await request("POST", "/configuration/credentials", body: encode(body))
  }
  public func testPackageFeed(_ id: String, revision: Int) async throws -> ConfigurationJSON {
    try await request("POST", "/configuration/package-feeds/\(id)/test", body: encode(["expectedRevision": revision]))
  }

  public func configurationCapabilities() async throws -> ConfigurationJSON {
    try await request("GET", "/configuration/capabilities")
  }
  public func listWatcherBindings() async throws -> [WatcherBindingResponse] {
    try await request("GET", "/configuration/watchers")
  }
  public func writeWatcherBinding(_ body: WatcherBindingWrite) async throws -> WatcherBindingResponse {
    try await request("POST", "/configuration/watchers", body: encode(body))
  }
  public func listConfigurations(_ kind: ConfigurationKind) async throws -> [ConfigurationDocument] {
    try await request("GET", kind.endpoint)
  }
  public func writeConfiguration(_ kind: ConfigurationKind, body: ConfigurationWriteRequest) async throws -> ConfigurationDocument {
    if body.expectedRevision != nil {
      guard let id = body.id, !id.isEmpty else { throw DaemonError.badRequest("Configuration ID is required for an update") }
      return try await request("PUT", "\(kind.endpoint)/\(id)", body: encode(body))
    }
    return try await request("POST", kind.endpoint, body: encode(body))
  }
  public func archiveConfiguration(_ kind: ConfigurationKind, id: String, expectedRevision: Int) async throws {
    let _: EmptyResponse = try await request("DELETE", "\(kind.endpoint)/\(id)", body: encode(["expectedRevision": expectedRevision]))
  }
  public func uploadInputs(_ attachments: [InputAttachment]) async throws -> InputBundleReference {
    try InputAttachment.validate(attachments)
    guard !attachments.isEmpty else { throw DaemonError.badRequest("Select reference files first") }
    let ordered = attachments.sorted { $0.file.path < $1.file.path }
    let files = ordered.map(\.file)
    let canonical = JSONEncoder(); canonical.outputFormatting = [.sortedKeys]
    let digest = SHA256.hash(data: try canonical.encode(files)).map { String(format: "%02x", $0) }.joined()
    let chars = Array(digest.prefix(32))
    let key = String(chars[0..<8]) + "-" + String(chars[8..<12]) + "-5" + String(chars[13..<16]) + "-a" + String(chars[17..<20]) + "-" + String(chars[20..<32])
    struct Create: Encodable { let requestKey: String; let files: [InputFileManifest] }
    struct Response: Decodable { let id: String; let digest: String; let files: [InputFileManifest]; let status: String }
    let bundle: Response = try await request("POST", "/input-bundles", body: encode(Create(requestKey: key, files: files)))
    guard bundle.files.count == files.count, bundle.files.allSatisfy({ files.contains($0) }), bundle.id.range(of: #"^inputs-[a-f0-9-]{36}$"#, options: .regularExpression) != nil else { throw DaemonError.badRequest("Attachment manifest changed") }
    if bundle.status != "sealed" {
      for (index, file) in bundle.files.enumerated() {
        guard let attachment = ordered.first(where: { $0.file == file }) else { throw DaemonError.badRequest("Attachment manifest changed") }
        let _: EmptyResponse = try await request("PUT", "/input-bundles/\(bundle.id)/files/\(index)", body: attachment.bytes, timeout: 120, contentType: "application/octet-stream")
      }
    }
    let sealed: Response = try await request("POST", "/input-bundles/\(bundle.id)/seal")
    guard sealed.status == "sealed", sealed.files == bundle.files, sealed.id == bundle.id, sealed.digest == bundle.digest else { throw DaemonError.badRequest("References were not sealed consistently") }
    return InputBundleReference(id: sealed.id, digest: sealed.digest, files: sealed.files)
  }

  /// Original sealed reference bytes; never a worker-generated artifact or an active URL.
  public func getInputFile(_ bundle: InputBundleReference, index: Int) async throws -> Data {
    try bundle.validateManifest()
    guard bundle.files.indices.contains(index) else {
      throw DaemonError.badRequest("Invalid reference attachment index")
    }
    let path = "/input-bundles/\(bundle.id)/files/\(index)"
    var req = URLRequest(url: try makeRequestURL(path))
    req.httpMethod = "GET"
    req.setValue(try await authorizationHeader(), forHTTPHeaderField: "Authorization")
    req.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
    req.cachePolicy = .reloadIgnoringLocalCacheData
    req.timeoutInterval = 60
    let (data, response) = try await pod.data(for: req)
    try Task.checkCancellation()
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    switch http.statusCode {
    case 200:
      let file = bundle.files[index]
      let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      guard data.count == file.byteLength, hash == file.sha256 else {
        throw DaemonError.serverError(409, "Reference attachment failed its integrity check")
      }
      return data
    case 401:
      throw DaemonError.unauthorized(decodeErrorMessage(data))
    case 404:
      throw DaemonError.notFound(path)
    default:
      throw DaemonError.serverError(http.statusCode, decodeErrorMessage(data) ?? "Reference attachment unavailable")
    }
  }

  public func listDelegationPolicies(repositoryId: String) async throws -> [LaunchDelegationPolicy] {
    let items: [LaunchDelegationPolicy] = try await request("GET", "/launch/delegation-policies", query: ["repositoryId": repositoryId])
    guard items.count <= 64, Set(items.map(\.id)).count == items.count,
      items.allSatisfy({ $0.repositoryId == repositoryId && $0.selection.isValid && !$0.name.isEmpty }) else {
      throw URLError(.badServerResponse)
    }
    return items
  }

  public func resolveLaunch(_ body: ComposableLaunchRequest) async throws -> EffectiveLaunchPreview {
    if let reason = LiveExecutionTarget.blockingReason(forField: body.overrides?.execution?["target"]) {
      throw DaemonError.badRequest(reason)
    }
    try body.validateSavedDelegation(requirePreview: false)
    let preview: EffectiveLaunchPreview = try await request("POST", "/launch/resolve", body: encode(body),
      delegate: body.delegation == nil ? nil : RefuseDaemonRedirect())
    if body.delegation != nil {
      guard preview.delegation?.matches(body) == true, preview.intent == "task",
        preview.fields["repository"]?["id"]?.string == body.repositoryId else {
        throw DaemonError.decodingError("Delegation preview did not match this Task request")
      }
    } else if preview.fields["delegationPreview"] != nil {
      throw DaemonError.decodingError("Unrequested delegation in launch preview")
    }
    if let reason = LiveExecutionTarget.blockingReason(for: preview.executionTarget) {
      throw DaemonError.badRequest(reason)
    }
    let digest = preview.delegation?.digest ?? preview.digest
    if !digest.isEmpty {
      supportedLaunchDigests.removeAll { $0 == digest }
      supportedLaunchDigests.append(digest)
      if supportedLaunchDigests.count > 128 { supportedLaunchDigests.removeFirst() }
    }
    return preview
  }
  public func getLaunchConfiguration(_ podId: String) async throws -> EffectiveLaunchPreview {
    try await request("GET", "/pods/\(podId)/configuration")
  }
  public func launchPod(_ body: ComposableLaunchRequest) async throws -> SessionResponse {
    if let reason = LiveExecutionTarget.blockingReason(forField: body.overrides?.execution?["target"]) {
      throw DaemonError.badRequest(reason)
    }
    try body.validateParentEnrollment()
    try body.validateSavedDelegation(requirePreview: true)
    if body.overrides?.execution?["target"] == nil {
      guard let digest = body.expectedDigest, supportedLaunchDigests.contains(digest) else {
        throw DaemonError.badRequest("Preview the launch to verify its inherited execution target.")
      }
    }
    return try await request("POST", "/pods", body: encode(body),
      delegate: body.requireParentEnrollment == true || body.delegation != nil ? RefuseDaemonRedirect() : nil)
  }
  public func discoverGitHubRepositories() async throws -> [ConfigurationJSON] {
    try await request("GET", "/configuration/github/repositories")
  }
  public func discoverGitHubWorkflows(repositoryId: String) async throws -> [ConfigurationJSON] {
    try await request("GET", "/configuration/github/repositories/\(repositoryId)/workflows")
  }

  /// The daemon caches discovery; `fresh` bypasses that cache for an explicit user refresh.
  public func discoverPimEligibility(fresh: Bool = false) async throws -> ConfigurationJSON {
    try await request("GET", "/pim/eligibility", query: fresh ? ["fresh": "1"] : [:])
  }
  public func saveProfileFromLaunch(_ body: ConfigurationJSON) async throws -> ConfigurationJSON {
    try await request("POST", "/profiles/from-launch", body: encode(body))
  }

  // MARK: - Pods
  public func getGoal(_ id: String) async throws -> PodGoalResponse {
    try await request("GET", "/pods/\(id)/goal")
  }
  public func controlGoal(_ id: String, body: PodGoalControlRequest) async throws -> PodGoalResponse {
    try await request("POST", "/pods/\(id)/goal/control", body: encode(body))
  }

  public func listPods(
    profileName: String? = nil,
    status: String? = nil
  ) async throws -> [SessionResponse] {
    var query: [String: String] = [:]
    if let p = profileName { query["profileName"] = p }
    if let s = status { query["status"] = s }
    return try await request("GET", "/pods", query: query)
  }

  public func getPod(_ id: String) async throws -> SessionResponse {
    try await request("GET", "/pods/\(id)")
  }

  public func getParentManagedFamily(_ id: String) async throws -> ParentManagedFamily? {
    guard id.range(of: #"\A[a-zA-Z0-9_-]{1,128}\z"#, options: .regularExpression) != nil else {
      throw DaemonError.badRequest("Invalid parent pod ID")
    }

    do {
      let family: ParentManagedFamily = try await request(
        "GET", "/orchestration/parents/\(id)/family"
      )
      guard family.parent == id else {
        throw DaemonError.decodingError("Parent-managed family did not match the requested parent")
      }
      return family
    } catch DaemonError.unauthorized {
      return nil
    } catch DaemonError.notFound {
      return nil
    } catch DaemonError.serverError(let status, _) where status == 403 {
      return nil
    }
  }

  // MARK: - Owner-only private parent bundle handoff

  public func previewParentBundle(
    _ selection: ParentBundleSelection,
    beforeSend: (@MainActor @Sendable () throws -> Void)? = nil
  ) async throws -> ParentBundleReview {
    let review: ParentBundleReview = try await request(
      "GET", selection.reviewPath + "/preview", delegate: RefuseDaemonRedirect(), beforeSend: beforeSend
    )
    guard review.matches(selection) else { throw URLError(.badServerResponse) }
    return review
  }

  public func approveParentBundle(
    _ selection: ParentBundleSelection, review: ParentBundleReview,
    beforeSend: (@MainActor @Sendable () throws -> Void)? = nil
  ) async throws -> ParentBundleApproval {
    guard review.matches(selection) else { throw URLError(.badServerResponse) }
    let decision = ParentBundleDecision(evidenceDigest: review.evidenceDigest, expectedReviewDigest: review.reviewDigest)
    let approval: ParentBundleApproval = try await request(
      "POST", selection.reviewPath + "/approve", body: encode(decision),
      delegate: RefuseDaemonRedirect(), beforeSend: beforeSend
    )
    guard approval.matches(review) else { throw URLError(.badServerResponse) }
    return approval
  }

  public func downloadParentBundle(
    _ selection: ParentBundleSelection, approval: ParentBundleApproval,
    beforeSend: (@MainActor @Sendable () throws -> Void)? = nil
  ) async throws -> Data {
    let review = approval.review
    guard review.matches(selection), approval.matches(review) else { throw URLError(.badServerResponse) }
    let endpoint = selection.reviewPath + "/bundle"
    var req = URLRequest(url: try makeRequestURL(endpoint), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
    req.httpMethod = "GET"
    req.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
    req.setValue(try await authorizationHeader(), forHTTPHeaderField: "Authorization")
    if let beforeSend { try await beforeSend() }
    try Task.checkCancellation()
    let (stream, response) = try await pod.bytes(for: req, delegate: RefuseDaemonRedirect())
    defer { stream.task.cancel() }
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    let limit = 64 * 1024 * 1024 // daemon MAX_CANDIDATE_BYTES
    switch http.statusCode {
    case 200: break
    case 401: throw DaemonError.unauthorized(nil)
    case 404: throw DaemonError.notFound(endpoint)
    default: throw DaemonError.serverError(http.statusCode, "Private bundle unavailable")
    }
    guard http.mimeType == "application/octet-stream",
      http.value(forHTTPHeaderField: "x-autopod-bundle-digest") == review.bundleDigest,
      http.expectedContentLength <= Int64(limit) else { throw URLError(.badServerResponse) }
    var data = Data()
    for try await byte in stream {
      guard data.count < limit else { throw URLError(.dataLengthExceedsMaximum) }
      data.append(byte)
    }
    guard !data.isEmpty, Self.sha256(data) == review.bundleDigest else { throw URLError(.badServerResponse) }
    return data
  }

  public func listCompactPodPage(
    cursor: String? = nil,
    limit: Int = 500,
    includeArchived: Bool = false
  ) async throws -> CompactPodPageResponse {
    var query = ["compact": "true", "page": "true", "limit": String(limit)]
    if includeArchived { query["archive"] = "include" }
    if let cursor { query["cursor"] = cursor }
    return try await request("GET", "/pods", query: query)
  }

  public func listAllCompactPods(limit: Int = 500, includeArchived: Bool = false) async throws -> [CompactPodResponse] {
    var pods: [CompactPodResponse] = []
    var cursor: String?
    var seenCursors = Set<String>()
    repeat {
      let page = try await listCompactPodPage(cursor: cursor, limit: limit, includeArchived: includeArchived)
      pods.append(contentsOf: page.pods)
      cursor = page.nextCursor
      if let cursor, !seenCursors.insert(cursor).inserted {
        throw URLError(.cannotParseResponse)
      }
    } while cursor != nil
    return pods
  }

  public func listManagedPodPage(
    cursor: String? = nil,
    limit: Int = 100
  ) async throws -> ManagedPodPageResponse {
    var query = ["limit": String(limit)]
    if let cursor { query["cursor"] = cursor }
    return try await request("GET", "/managed/pods", query: query)
  }

  public func getManagedPod(_ id: String) async throws -> ManagedPodDetailResponse {
    try await request("GET", "/managed/pods/\(id)")
  }

  public func getManagedArtifactManifest(_ id: String) async throws -> ManagedArtifactManifest {
    try await request("GET", "/artifacts/\(id)/manifest")
  }

  public func downloadManagedArtifact(_ id: String) async throws -> Data {
    var req = URLRequest(url: try makeRequestURL("/artifacts/\(id)/download"))
    req.httpMethod = "POST"
    req.setValue(try await authorizationHeader(), forHTTPHeaderField: "Authorization")
    req.timeoutInterval = 60
    let (data, response) = try await pod.data(for: req)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    guard http.statusCode == 200 else {
      if http.statusCode == 401 { throw DaemonError.unauthorized(nil) }
      throw DaemonError.serverError(http.statusCode, "Artifact unavailable")
    }
    return data
  }

  public func getManagedArtifactFile(
    _ id: String,
    file: ManagedArtifactFile,
    bundle: ManagedArtifactBundle
  ) async throws -> Data {
    guard file.size <= 5 * 1024 * 1024 else {
      throw DaemonError.badRequest("Artifact file is too large to preview")
    }

    do {
      let data = try await managedArtifactFileData(id, path: file.path)
      try Self.verifyManagedArtifactBytes(data, file: file)
      return data
    } catch DaemonError.notFound {
      // Older daemons only expose the signed bundle. Read the selected member without
      // materializing the archive so the desktop viewer works during rolling upgrades.
      let archive = try await downloadManagedArtifact(id)
      guard Self.sha256(archive) == bundle.sha256 else {
        throw DaemonError.serverError(409, "Artifact bundle failed its integrity check")
      }
      let data = try Self.readManagedArtifactFile(file.path, from: archive)
      try Self.verifyManagedArtifactBytes(data, file: file)
      return data
    }
  }

  public func listAllManagedPods(limit: Int = 100) async throws -> [ManagedPodSummary] {
    var pods: [ManagedPodSummary] = []
    var cursor: String?
    var seenCursors = Set<String>()
    repeat {
      let page = try await listManagedPodPage(cursor: cursor, limit: limit)
      pods.append(contentsOf: page.pods)
      cursor = page.nextCursor
      if let cursor, !seenCursors.insert(cursor).inserted {
        throw URLError(.cannotParseResponse)
      }
    } while cursor != nil
    return pods
  }

  public func getSessionStats(profileName: String? = nil) async throws -> [String: Int] {
    var query: [String: String] = [:]
    if let p = profileName { query["profile"] = p }
    let res: SessionStatsResponse = try await request("GET", "/pods/stats", query: query)
    return res.counts
  }

  public func createPod(_ body: CreateSessionRequest, profileExecutionTarget: String? = nil) async throws -> SessionResponse {
    guard let target = body.executionTarget ?? profileExecutionTarget else {
      throw DaemonError.badRequest("Load the profile to verify its inherited execution target.")
    }
    if let reason = LiveExecutionTarget.blockingReason(for: target) {
      throw DaemonError.badRequest(reason)
    }
    return try await request("POST", "/pods", body: try encode(body))
  }

  static let approvalTimeout: TimeInterval = 300

  public func acceptFindings(_ id: String, findings: ResearchFindingsResponse) async throws {
    let _: ResearchFindingsResponse = try await request("POST", "/pods/\(id)/accept-findings", body: try encode(AcceptFindingsRequest(findings)))
  }

  public func closeFailure(_ id: String, expectedUpdatedAt: String) async throws {
    struct Receipt: Decodable { let failureClosedAt: String }
    let _: Receipt = try await request(
      "POST", "/pods/\(id)/close-failure", body: try encode(["expectedUpdatedAt": expectedUpdatedAt])
    )
  }

  public func approvePod(_ id: String, squash: Bool? = nil, reason: String? = nil) async throws {
    let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
    let body: Data? = if squash != nil || trimmedReason?.isEmpty == false {
      try encode(ApproveBody(squash: squash, reason: trimmedReason?.isEmpty == false ? trimmedReason : nil))
    } else {
      nil
    }
    // Approval runs delivery inline: it may wait for advisory QA, resume a suspended
    // sandbox (150s wake budget), preserve reports (120s export budget), then publish.
    do {
      let _: OkResponse = try await request(
        "POST", "/pods/\(id)/approve", body: body, timeout: Self.approvalTimeout
      )
    } catch DaemonError.networkError {
      // The daemon keeps going after the client gives up. Don't invite a blind retry.
      throw DaemonError.networkError(
        "Approval is still running on the daemon or the connection dropped. "
          + "Check the pod's activity log before approving again."
      )
    }
  }

  public func rejectPod(_ id: String, feedback: String? = nil) async throws {
    let body = try feedback.map { try encode(RejectBody(feedback: $0)) }
    let _: OkResponse = try await request("POST", "/pods/\(id)/reject", body: body)
  }

  public func sendMessage(_ id: String, message: String) async throws {
    let _: OkResponse = try await request(
      "POST", "/pods/\(id)/message",
      body: try encode(MessageBody(message: message))
    )
  }

  public func sendImplementationHold(_ id: String, message: String, choice: ImplementationHoldChoice) async throws -> ImplementationHoldReceipt {
    struct Body: Encodable {
      let message: String
      let version: Int
      let decisionId: String
      let generation: Int
      let contractDigest: String
      let factIds: [String]
      let confirmed: Bool
    }
    let encoded = try encode(Body(message: message, version: 1, decisionId: choice.offer.decisionId,
      generation: choice.offer.generation, contractDigest: choice.offer.contractDigest,
      factIds: choice.factIds, confirmed: true))
    return try await request("POST", "/pods/\(id)/implementation-hold-v1", body: encoded)
  }

  public func observeImplementationHold(_ id: String, decisionId: String) async throws -> ImplementationHoldReceipt {
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
    guard !decisionId.isEmpty, decisionId.unicodeScalars.allSatisfy(allowed.contains) else { throw URLError(.badURL) }
    return try await request("GET", "/pods/\(id)/implementation-hold-v1/\(decisionId)")
  }

  public func nudgeSession(_ id: String, message: String = "Please refocus on the task.") async throws {
    let _: OkResponse = try await request(
      "POST", "/pods/\(id)/nudge",
      body: try encode(MessageBody(message: message))
    )
  }

  public func killPod(_ id: String) async throws {
    let _: OkResponse = try await request("POST", "/pods/\(id)/kill")
  }

  public func previewAzureSandboxKill(_ id: String) async throws -> AzureSandboxKillPreview {
    try await request("GET", "/pods/\(id)/operator-disposal/azure-kill/preview",
      delegate: RefuseDaemonRedirect())
  }

  public func observeOperatorDisposal(_ id: String, requestKey: String) async throws -> OperatorDisposalReceipt {
    try await request("POST", "/pods/\(id)/operator-disposal/\(requestKey)/observe",
      delegate: RefuseDaemonRedirect())
  }

  public func requestOperatorDisposal(_ id: String, generation: Int, intent: String, requestKey: String,
    previewToken: String? = nil, beforeSend: (@MainActor @Sendable () throws -> Void)? = nil
  ) async throws -> OperatorDisposalReceipt {
    struct Body: Encodable {
      let expectedGeneration: Int
      let intent: String
      let requestKey: String
      let acknowledgeDataLoss: Bool?
      let previewToken: String?
    }
    return try await request("POST", "/pods/\(id)/operator-disposal", body: try encode(Body(
      expectedGeneration: generation, intent: intent, requestKey: requestKey,
      acknowledgeDataLoss: intent == "delete" || previewToken != nil ? true : nil,
      previewToken: previewToken)),
      delegate: previewToken == nil ? nil : RetainedCleanupTransportDelegate(), beforeSend: beforeSend)
  }

  /// Commit + push a running workspace's branch without changing pod state.
  /// Best-effort — daemon returns ok=false with an error string on failure
  /// rather than throwing, so callers can fall through (e.g. open the Create
  /// Series sheet anyway and let the user pick local-folder mode).
  public func syncWorkspaceBranch(_ id: String) async throws -> SyncBranchResponse {
    return try await request("POST", "/pods/\(id)/sync-branch")
  }

  public func completeSession(
    _ id: String,
    promoteTo: String? = nil,
    instructions: String? = nil
  ) async throws {
    let body: Data?
    if promoteTo != nil || instructions != nil {
      body = try encode(CompleteBody(promoteTo: promoteTo, instructions: instructions))
    } else {
      body = nil
    }
    let _: OkResponse = try await request("POST", "/pods/\(id)/complete", body: body)
  }

  /// Promote an interactive pod to agent-driven (in-place, same pod ID).
  /// `targetOutput` must be one of `pr`, `branch`, `artifact`, `none`. Defaults to `pr` daemon-side.
  /// `instructions` is the human's typed handoff text from the desktop sheet (or CLI flag);
  /// it is composed into a `## Handoff` section in the agent's CLAUDE.md.
  /// `skipAgent` bypasses the runtime spawn entirely — the pod goes straight to
  /// validation/PR with the human's commits as-is. Daemon refuses the combo with
  /// `targetOutput == "none"`.
  public func promoteSession(
    _ id: String,
    targetOutput: String? = nil,
    instructions: String? = nil,
    skipAgent: Bool = false
  ) async throws {
    let body: Data?
    if targetOutput != nil || instructions != nil || skipAgent {
      body = try encode(PromoteBody(
        targetOutput: targetOutput,
        instructions: instructions,
        skipAgent: skipAgent ? true : nil
      ))
    } else {
      body = nil
    }
    let _: OkResponse = try await request("POST", "/pods/\(id)/promote", body: body)
  }

  // MARK: - Conditional repair continuation v1 (never falls back to legacy controls)

  public func inspectRepairContinuation(_ id: String) async throws -> RepairContinuationInspectionV1 {
    let value: RepairContinuationInspectionV1 = try await request("GET", "/pods/\(id)/repair-continuation-v1")
    try value.validate(podId: id)
    return value
  }
  public func previewRepairContinuation(_ id: String, sourceHead: String, profileId: String) async throws -> RepairContinuationPreviewV1 {
    guard sourceHead.range(of: "^(?:[a-f0-9]{40}|[a-f0-9]{64})$", options: .regularExpression) != nil,
      profileId.utf16.count <= 128, profileId.range(of: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$", options: .regularExpression) != nil else {
      throw DaemonError.badRequest("Preview requires exact HOST HEAD and reviewed profile ID")
    }
    let value: RepairContinuationPreviewV1 = try await request("GET", "/pods/\(id)/repair-continuation-v1/preview",
      query: ["sourceHead": sourceHead, "executionProfileId": profileId])
    try value.validate(podId: id, sourceHead: sourceHead, profileId: profileId)
    return value
  }
  public func authorizeRepairContinuation(_ id: String, input: RepairContinuationRequestV1) async throws -> RepairContinuationOperationV1 {
    try input.validate()
    let value: RepairContinuationOperationV1 = try await request("POST", "/pods/\(id)/repair-continuation-v1", body: encode(input))
    try value.validate(podId: id, requestId: input.id, expected: input)
    return value
  }
  public func observeRepairContinuation(_ id: String, requestId: String) async throws -> RepairContinuationOperationV1 {
    guard requestId.utf16.count <= 128, requestId.range(of: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$", options: .regularExpression) != nil else {
      throw DaemonError.badRequest("Invalid saved repair request ID")
    }
    let value: RepairContinuationOperationV1 = try await request("GET", "/pods/\(id)/repair-continuation-v1/requests/\(requestId)")
    try value.validate(podId: id, requestId: requestId)
    return value
  }
  public func getRepairRetainedContext(_ id: String) async throws -> RepairRetainedContext {
    try await request("GET", "/pods/\(id)/checkpoint-recovery")
  }

  public func inspectMemoryChecks(_ id: String) async throws -> MemoryChecksInspection {
    try await request("GET", "/pods/\(id)/checkpoint-recovery")
  }
  public func previewMemoryChecks(_ id: String, profileId: String) async throws -> MemoryChecksPreview {
    try await request("GET", "/pods/\(id)/retained-continuation/execution", query: ["profileId": profileId])
  }
  public func submitMemoryChecks(_ id: String, input: MemoryChecksRequest) async throws -> MemoryChecksOperation {
    try input.validate()
    struct Response: Decodable { let operation: MemoryChecksOperation }
    let response: Response = try await request("POST", "/pods/\(id)/infrastructure-recovery", body: encode(input))
    try response.operation.validate(podId: id, request: input)
    return response.operation
  }

  public func previewRetainedChecks(_ id: String) async throws -> RetainedChecksPreview {
    do {
      let preview: RetainedChecksPreview = try await request("GET", "/pods/\(id)/retained-continuation/checks-preview-v1")
      try preview.validate(podId: id)
      return preview
    } catch DaemonError.notFound(_) {
      throw DaemonError.badRequest("Fresh checks on saved work requires a compatible daemon. No recovery was requested.")
    }
  }

  public func runRetainedChecks(_ id: String, decision: RetainedChecksDecision) async throws -> RetainedChecksOperation {
    try decision.validate(podId: id)
    struct Input: Encodable {
      let id: String
      let expectedGeneration: Int
      let expectedResultHash: String
      let checkpointHead: String
      let reason: String
    }
    struct Response: Decodable { let operation: RetainedChecksOperation }
    let selected = decision.preview
    let input = Input(id: decision.id, expectedGeneration: selected.expectedGeneration,
      expectedResultHash: selected.expectedResultHash, checkpointHead: selected.checkpointHead, reason: decision.reason)
    let value: Response = try await request("POST", "/pods/\(id)/retained-continuation", body: encode(input))
    try value.operation.validate(podId: id, decision: decision)
    return value.operation
  }

  public func observeRetainedChecks(_ id: String, decision: RetainedChecksDecision) async throws -> RetainedChecksOperation {
    try decision.validate(podId: id)
    struct Response: Decodable { let operations: [RetainedChecksOperation] }
    let value: Response = try await request("GET", "/pods/\(id)/checkpoint-recovery")
    guard let operation = value.operations.first(where: { $0.id == decision.id }) else {
      throw DaemonError.badRequest("Saved request not observed. This does not permit a second submission.")
    }
    try operation.validate(podId: id, decision: decision)
    return operation
  }

  public func inspectStalledWorkerRecovery(_ id: String) async throws -> StalledWorkerRecoveryView {
    try await request("GET", "/pods/\(id)/stalled-worker-recovery")
  }

  /// Single HTTP attempt; an uncertain response requires observation of the saved request.
  public func recoverStalledWorker(_ id: String, input: StalledWorkerRecoveryRequest) async throws -> StalledWorkerRecoveryReceipt {
    try await request("POST", "/pods/\(id)/stalled-worker-recovery", body: encode(input), timeout: 180)
  }

  public func inspectRetainedFinalization(_ id: String) async throws -> RetainedFinalizationView {
    try await request("GET", "/pods/\(id)/retained-finalization")
  }

  public func finalizeRetained(_ id: String, input: RetainedFinalizationRequest) async throws -> RetainedFinalizationReceipt {
    try await request("POST", "/pods/\(id)/retained-finalization", body: encode(input))
  }

  public func getReworkEligibility(_ id: String) async throws -> ReworkEligibility {
    try await request("GET", "/pods/\(id)/rework-v1/eligibility")
  }
  public func requestRework(_ id: String, input: ReworkRequest) async throws -> ReworkRequestReceipt {
    try await request("POST", "/pods/\(id)/rework-v1", body: encode(input))
  }
  public func getReworkRequest(_ id: String, requestKey: String) async throws -> ReworkRequestReceipt {
    try await request("GET", "/pods/\(id)/rework-v1/requests/\(requestKey)")
  }
  public func triggerValidation(_ id: String) async throws {
    let _: OkResponse = try await request("POST", "/pods/\(id)/validate")
  }

  public func forceApprove(_ id: String, reason: String? = nil) async throws {
    let _: OkResponse = try await request(
      "POST", "/pods/\(id)/force-approve",
      body: try encode(ForceApproveBody(reason: reason))
    )
  }

  public func approveFactWaiver(podId: String, factId: String, reason: String? = nil) async throws {
    let _: EmptyResponse = try await request(
      "POST", "/pods/\(podId)/facts/\(factId)/approve-waiver",
      body: try encode(FactWaiverBody(reason: reason))
    )
  }

  public func startPreview(_ id: String) async throws -> String {
    let res: PreviewResponse = try await request("POST", "/pods/\(id)/preview", timeout: 360)
    return res.previewUrl
  }

  public func previewStatus(podId: String) async throws -> PreviewStatus {
    try await request("GET", "/pods/\(podId)/preview/status")
  }

  public func waitForPreviewReachability(podId: String) async throws {
    try await Self.waitForPreviewReachability { timeout in
      try await self.request(
        "GET", "/pods/\(podId)/preview/status", timeout: timeout,
        cachePolicy: .reloadIgnoringLocalCacheData
      )
    }
  }

  static func waitForPreviewReachability(
    timeout: Duration = .seconds(30),
    interval: Duration = .seconds(1),
    isolation: isolated (any Actor)? = #isolation,
    status: (TimeInterval) async throws -> PreviewStatus
  ) async throws {
    let clock = ContinuousClock()
    let deadline = clock.now + timeout
    var lastError: String?
    while clock.now < deadline {
      try Task.checkCancellation()
      let remaining = (deadline - clock.now).components
      let requestTimeout = Double(remaining.seconds) + Double(remaining.attoseconds) / 1e18
      guard requestTimeout > 0 else { break }
      let current: PreviewStatus
      do {
        current = try await status(requestTimeout)
      } catch DaemonError.networkError(_) where clock.now >= deadline {
        try Task.checkCancellation()
        break
      }
      try Task.checkCancellation()
      if current.reachable { return }
      if let message = current.lastError, !message.isEmpty { lastError = message }
      try await clock.sleep(until: min(deadline, clock.now + interval))
    }
    throw PreviewUnreachableError(
      errorDescription: lastError ?? "The preview app is not responding. Check the start command."
    )
  }

  public func revalidateSession(_ id: String) async throws -> RevalidateResponse {
    try await request("POST", "/pods/\(id)/revalidate")
  }

  public func fixManually(_ id: String) async throws -> SessionResponse {
    try await request("POST", "/pods/\(id)/fix-manually")
  }

  public func pauseSession(_ id: String) async throws {
    let _: OkResponse = try await request("POST", "/pods/\(id)/pause")
  }

  public func extendAttempts(_ id: String, additionalAttempts: Int) async throws {
    let _: OkResponse = try await request(
      "POST", "/pods/\(id)/extend-attempts",
      body: try encode(ExtendAttemptsBody(additionalAttempts: additionalAttempts))
    )
  }

  public func extendPrAttempts(_ id: String, additionalAttempts: Int) async throws {
    let _: OkResponse = try await request(
      "POST", "/pods/\(id)/extend-pr-attempts",
      body: try encode(ExtendAttemptsBody(additionalAttempts: additionalAttempts))
    )
  }

  public func spawnFixSession(_ id: String, userMessage: String? = nil) async throws -> SpawnFixResponse {
    let body = try encode(SpawnFixBody(message: userMessage ?? ""))
    return try await request("POST", "/pods/\(id)/spawn-fix", body: body)
  }

  public func retryCreatePr(_ id: String) async throws {
    let _: OkResponse = try await request("POST", "/pods/\(id)/retry-pr")
  }

  /// Recover a worktree-compromised pod. The daemon tries the live container
  /// first, then falls back to restoring deleted files from HEAD when the
  /// agent's commits are already safe on the bare repo. Returns the daemon's
  /// outcome so the UI can surface the human-readable reason on either path.
  public func recoverWorktree(_ id: String) async throws -> RecoverWorktreeResponse {
    try await request("POST", "/pods/\(id)/recover-worktree")
  }

  /// Operator escape hatch for `failed` pods — picks the cheapest recovery path
  /// (push + open PR if validation already passed, otherwise re-run validation).
  /// Returns the action the daemon took, so the UI can confirm what happened.
  public func getExecutionProvenance(_ id: String) async throws -> ExecutionProvenanceResponse {
    try await request("GET", "/pods/\(id)/execution-provenance", query: ["schemaVersion": "2"])
  }
  public func getDispatchPreflight(_ id: String) async throws -> DispatchPreflightResponse {
    try await request("GET", "/pods/\(id)/dispatch-preflight")
  }
  public func createIntentionalRerun(_ body: IntentionalRerunDraft) async throws -> SessionResponse {
    try await request("POST", "/pods", body: encode(body))
  }
  public func getRerunTemplate(_ id: String) async throws -> IntentionalRerunDraft {
    try await request("GET", "/pods/\(id)/rerun-template")
  }
  public func getRetryState(_ id: String, stage: String = "validation") async throws -> TaskRetryState {
    try await request("GET", "/pods/\(id)/retry-state", query: ["stage": stage])
  }
  public func authorizeRetry(_ id: String, request input: TaskRetryAuthorizationRequest) async throws -> TaskRetryAuthorization {
    try await request("POST", "/pods/\(id)/retry-authorizations", body: encode(input))
  }

  public func getValidationRecovery(_ id: String) async throws -> ValidationRecoveryState {
    try await request("GET", "/pods/\(id)/validation-recovery")
  }

  public func requestValidationRecovery(_ id: String, input: ValidationRecoveryRequest) async throws {
    let _: OkResponse = try await request("POST", "/pods/\(id)/validation-recovery", body: encode(input))
  }

  public func resumePod(_ id: String) async throws -> ResumeResponse {
    try await request("POST", "/pods/\(id)/resume")
  }

  /// Admin override: transition a `failed` pod to `complete`, skipping push/PR/merge.
  /// Reason is optional and persisted as audit metadata on the pod row.
  public func forceComplete(_ id: String, reason: String?) async throws {
    let body = try reason.map { try encode(ForceCompleteBody(reason: $0)) }
    let _: OkResponse = try await request("POST", "/pods/\(id)/force-complete", body: body)
  }

  /// Operator unstick: re-enqueues a stuck queued pod, or kills+fails a stuck
  /// running/provisioning pod so its concurrency slot frees up. Action in the
  /// response says which path the daemon took ("requeued" or "failed").
  public func kickPod(_ id: String, reason: String?) async throws -> KickResponse {
    let body = try reason.map { try encode(KickBody(reason: $0)) }
    return try await request("POST", "/pods/\(id)/kick", body: body)
  }

  public func unarchivePod(_ id: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/pods/\(id)/archive")
  }

  public func deletePod(_ id: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/pods/\(id)")
  }

  public func deleteSeries(_ seriesId: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/pods/series/\(seriesId)")
  }

  public func approveAllValidated() async throws -> ApproveAllResponse {
    try await request("POST", "/pods/approve-all")
  }

  public func killAllFailed() async throws -> [String] {
    let results: [SessionSummaryResponse] = try await request("POST", "/pods/kill-failed")
    return results.map(\.id)
  }

  /// Nil means the frozen launch did not record whether the check was configured.
  public func getFrozenDependencyAuditEnabled(_ id: String) async throws -> Bool? {
    let launch: FrozenDependencyAuditConfiguration = try await request("GET", "/pods/\(id)/configuration")
    return launch.enabled
  }

  public func getValidationHistory(_ id: String) async throws -> [StoredValidationResponse] {
    try await request("GET", "/pods/\(id)/validations")
  }

  public func getSessionEvents(_ id: String, limit: Int? = nil) async throws -> [AgentEventResponse] {
    var query: [String: String] = [:]
    if let limit { query["limit"] = "\(limit)" }
    return try await request("GET", "/pods/\(id)/events", query: query)
  }

  public func getFirewallDenials(
    _ id: String,
    limit: Int? = nil,
    until: String? = nil
  ) async throws -> [FirewallDenialResponse] {
    var query: [String: String] = [:]
    if let limit { query["limit"] = "\(limit)" }
    if let until { query["until"] = until }
    return try await request("GET", "/pods/\(id)/firewall-denials", query: query)
  }

  public func getActionAudit(
    _ id: String,
    limit: Int? = nil,
    until: String? = nil
  ) async throws -> ActionAuditResponse {
    var query: [String: String] = [:]
    if let limit { query["limit"] = "\(limit)" }
    if let until { query["until"] = until }
    return try await request("GET", "/pods/\(id)/action-audit", query: query)
  }

  public func getPodQuality(_ id: String) async throws -> PodQualitySignals {
    try await request("GET", "/pods/\(id)/quality")
  }

  public func getPodCost(_ id: String) async throws -> PodCostBreakdownResponse {
    try await request("GET", "/pods/\(id)/cost")
  }

  public func getTaskExecution(_ id: String) async throws -> TaskExecutionSummary {
    try await request("GET", "/pods/\(id)/task-execution")
  }

  public func raiseTaskBudget(_ id: String, request input: TaskBudgetChangeRequest) async throws -> TaskExecutionSummary {
    try await request("POST", "/pods/\(id)/budget", body: encode(input))
  }

  public func getReviewerBudget(_ id: String) async throws -> ReviewerBudgetSnapshot {
    try await request("GET", try reviewerBudgetPath(id), delegate: RefuseDaemonRedirect())
  }

  public func increaseReviewerBudget(
    _ id: String, decision: ReviewerBudgetIncrease,
    beforeSend: (@MainActor @Sendable () throws -> Void)? = nil
  ) async throws -> ReviewerBudgetReceipt {
    try await request("POST", try reviewerBudgetPath(id), body: encode(decision),
                      delegate: RefuseDaemonRedirect(), beforeSend: beforeSend)
  }

  private func reviewerBudgetPath(_ id: String) throws -> String {
    guard id.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$"#, options: .regularExpression) != nil
    else { throw DaemonError.badRequest("Invalid pod ID") }
    return "/pods/\(id)/reviewer-budget"
  }

  /// Approve one soft token-budget extension for a pod paused on its token budget
  /// (the CLI's `ap budget <pod> <n> --continue`). Validation continues in the background.
  public func continueBudget(_ id: String) async throws -> BudgetContinuationResponse {
    try await request("POST", "/pods/\(id)/continue-budget")
  }

  /// GET /pods/scores — persisted quality-score leaderboard.
  public func listQualityScores(
    runtime: String? = nil,
    model: String? = nil,
    profileName: String? = nil,
    since: String? = nil,
    limit: Int? = nil
  ) async throws -> [PodQualityScore] {
    var query: [String: String] = [:]
    if let runtime { query["runtime"] = runtime }
    if let model { query["model"] = model }
    if let profileName { query["profileName"] = profileName }
    if let since { query["since"] = since }
    if let limit { query["limit"] = "\(limit)" }
    return try await request("GET", "/pods/scores", query: query)
  }

  /// GET /pods/quality/trends — daily average quality scores per runtime/model.
  public func listQualityTrends(days: Int = 30) async throws -> [QualityTrend] {
    try await request("GET", "/pods/quality/trends", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/cost — 30-day cost breakdown with sparkline, per-phase,
  /// profile×model, top-10, and waste summary.
  public func getCostAnalytics(days: Int = 30) async throws -> CostAnalyticsResponse {
    try await request("GET", "/pods/analytics/cost", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/reliability — trailing-window first-pass rate, funnel,
  /// stage failures, profile heatmap, and summary.
  public func getReliabilityAnalytics(days: Int = 30) async throws -> ReliabilityAnalyticsResponse {
    try await request("GET", "/pods/analytics/reliability", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/quality — trailing-window quality score analytics with
  /// histogram, reason breakdown, and full scores list.
  public func getQualityAnalytics(days: Int = 30) async throws -> QualityAnalyticsResponse {
    try await request("GET", "/pods/analytics/quality", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/safety — trailing-window guardrail-fire totals with
  /// PII-by-pattern, quarantine histogram, injection table, audit-chain status,
  /// and network-policy distribution.
  public func getSafetyAnalytics(days: Int = 30) async throws -> SafetyAnalyticsResponse {
    try await request("GET", "/pods/analytics/safety", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/throughput — trailing-window throughput summary, per-pod
  /// cohort, hourly queue-depth time-series, and time-in-status box-plot stats.
  public func getThroughputAnalytics(days: Int = 30) async throws -> ThroughputAnalyticsResponse {
    try await request("GET", "/pods/analytics/throughput", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/escalations — trailing-window self-recovery rate, ask_human TTR
  /// histogram, per-profile escalation rates, and top-10 blocker patterns.
  public func getEscalationsAnalytics(days: Int = 30) async throws -> EscalationsAnalyticsResponse {
    try await request("GET", "/pods/analytics/escalations", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/models — trailing-window per-model leaderboard, per-runtime aggregates,
  /// failure-stage matrix, and unknown-model samples.
  public func getModelsAnalytics(days: Int = 30) async throws -> ModelsAnalyticsResponse {
    try await request("GET", "/pods/analytics/models", query: ["days": "\(days)"])
  }

  /// GET /pods/analytics/memory — evidence-only memory effectiveness card.
  public func getMemoryAnalytics(days: Int = 30) async throws -> MemoryAnalyticsResponse {
    try await request("GET", "/pods/analytics/memory", query: ["days": "\(days)"])
  }

  public func getScheduleAnalytics(days: Int) async throws -> ScheduleAnalyticsResponse {
    try await request("GET", "/scheduled-jobs/analytics", query: ["days": "\(days)"])
  }

  /// POST /audit-chain/verify — runs a fleet-wide audit-chain integrity check.
  /// Records the result in `audit_chain_verifications` and returns a summary.
  public func verifyAuditChain() async throws -> AuditChainVerifyResponse {
    try await request("POST", "/audit-chain/verify")
  }

  public func getSessionDiff(_ id: String) async throws -> DiffApiResponse {
    try await request("GET", "/pods/\(id)/diff")
  }

  // MARK: - Files (worktree browser)

  public func getRecoveryFiles(_ id: String, includeOriginal: Bool = false) async throws -> RecoveryFilesSnapshot {
    let value: RecoveryFilesSnapshot = try await request("GET", "/pods/\(id)/file-recovery", query: includeOriginal ? ["original": "1"] : [:])
    try value.validate(podId: id)
    return value
  }

  public func readRecoveryFile(_ id: String, selection: RecoveryFileSelection) async throws -> RecoveryFileContent {
    try await request("GET", "/pods/\(id)/file-recovery/content", query: [
      "sourceId": selection.sourceId, "binding": selection.binding, "generation": String(selection.generation),
      "path": selection.path, "version": selection.version,
    ])
  }

  public func listSessionFiles(_ id: String, ext: String = "md") async throws -> [SessionFileEntry] {
    let res: SessionFilesResponse = try await request(
      "GET", "/pods/\(id)/files", query: ["ext": ext]
    )
    return res.files
  }

  public func getFindingsFileContent(
    _ id: String, findings: ResearchFindingsResponse, path: String
  ) async throws -> SessionFileContent {
    let value: FindingsFileResponse = try await request(
      "GET", "/pods/\(id)/findings-receipts/\(findings.generation)/\(findings.cycle)/content",
      query: ["evidenceHash": findings.evidenceHash, "path": path]
    )
    guard value.evidenceHash == findings.evidenceHash, value.path == path,
          value.encoding == "base64", let bytes = Data(base64Encoded: value.content),
          bytes.count == value.size else {
      throw DaemonError.badRequest("Report does not match the displayed findings receipt")
    }
    let binary = ["png", "jpg", "jpeg", "gif", "pdf", "webp", "ico"]
      .contains((path as NSString).pathExtension.lowercased())
    return SessionFileContent(path: path,
      content: binary ? value.content : String(decoding: bytes, as: UTF8.self),
      size: value.size, encoding: binary ? "base64" : nil)
  }

  public func getSessionFileContent(_ id: String, path: String) async throws -> SessionFileContent {
    try await request("GET", "/pods/\(id)/files/content", query: ["path": path])
  }

  // MARK: - Series

  public func getSeries(_ seriesId: String) async throws -> SeriesResponse {
    try await request("GET", "/pods/series/\(seriesId)")
  }

  public func createSeries(_ body: CreateSeriesRequest) async throws -> SeriesResponse {
    try await request("POST", "/pods/series", body: try encode(body))
  }

  /// Ask the daemon to parse a local brief folder and return the DAG preview.
  /// The folder path is resolved on the daemon host — the desktop app and
  /// daemon must share a filesystem (i.e. daemon running locally).
  public func previewSeriesFolder(path: String) async throws -> SeriesPreviewResponse {
    let body = try JSONSerialization.data(withJSONObject: ["folderPath": path])
    return try await request("POST", "/pods/series/preview", body: body)
  }

  /// Parse a contract-backed brief folder living on a git branch (produced by
  /// `/plan-feature` or an interactive pod). Reads the files directly from the
  /// profile's bare repo.
  public func previewSeriesOnBranch(
    repositoryId: String,
    branch: String,
    path: String
  ) async throws -> SeriesPreviewResponse {
    let body = try JSONSerialization.data(withJSONObject: [
      "repositoryId": repositoryId,
      "branch": branch,
      "path": path,
    ])
    return try await request("POST", "/pods/series/preview-branch", body: body)
  }

  /// Ask the daemon to parse one `/prep` folder containing `brief.md` and
  /// `contract.yaml`.
  public func previewBriefFolder(path: String) async throws -> ParsedBriefResponse {
    let body = try JSONSerialization.data(withJSONObject: ["folderPath": path])
    return try await request("POST", "/pods/brief/preview", body: body)
  }

  /// Parse one `/prep` folder living on a git branch.
  public func previewBriefOnBranch(
    repositoryId: String,
    branch: String,
    path: String
  ) async throws -> ParsedBriefResponse {
    let body = try JSONSerialization.data(withJSONObject: [
      "repositoryId": repositoryId,
      "branch": branch,
      "path": path,
    ])
    return try await request("POST", "/pods/brief/preview-branch", body: body)
  }

  // MARK: - Profiles

  public func listProfiles() async throws -> [ProfileResponse] {
    try await request("GET", "/profiles")
  }

  public func getProfile(_ name: String) async throws -> ProfileResponse {
    try await request("GET", "/profiles/\(name)")
  }

  public func getDaemonGitHubAuthStatus() async throws -> DaemonGitHubAuthStatusResponse {
    try await request("GET", "/profiles/github-auth/status")
  }

  /// Editor-oriented fetch: returns raw + resolved + parent + per-field source map.
  /// Used by the profile editor to render Inherited/Overridden chips.
  public func getProfileEditor(_ name: String) async throws -> ProfileEditorResponse {
    try await request("GET", "/profiles/\(name)/editor")
  }

  public func createProfile(_ body: ProfileResponse) async throws -> ProfileResponse {
    try await request("POST", "/profiles", body: try encode(body))
  }

  public func updateProfile(_ name: String, body: ProfileResponse) async throws -> ProfileResponse {
    try await request("PUT", "/profiles/\(name)", body: try encode(body))
  }

  /// Partial update — only sends the fields present in the dictionary.
  public func patchProfile(_ name: String, fields: [String: Any]) async throws -> ProfileResponse {
    let body = try JSONSerialization.data(withJSONObject: fields)
    return try await request("PATCH", "/profiles/\(name)", body: body)
  }

  /// Create profile from a raw dictionary.
  public func createProfileFromFields(_ fields: [String: Any]) async throws -> ProfileResponse {
    let body = try JSONSerialization.data(withJSONObject: fields)
    return try await request("POST", "/profiles", body: body)
  }

  public func deleteProfile(_ name: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/profiles/\(name)")
  }

  public func warmProfile(
    _ name: String, rebuild: Bool? = nil, gitPat: String? = nil
  ) async throws -> WarmResult {
    try await request("POST", "/profiles/\(name)/warm", body: try encode(WarmBody(rebuild: rebuild, gitPat: gitPat)))
  }

  // MARK: - Provider accounts

  public func listProviderAccounts(provider: String? = nil) async throws -> [PublicProviderAccountResponse] {
    var query: [String: String] = [:]
    if let provider { query["provider"] = provider }
    return try await request("GET", "/provider-accounts", query: query)
  }

  public func getProviderAccount(_ id: String) async throws -> PublicProviderAccountResponse {
    try await request("GET", "/provider-accounts/\(id)")
  }

  public func createProviderAccount(
    name: String,
    provider: String,
    id: String? = nil,
    apiKey: String? = nil,
    credentials: [String: String]? = nil
  ) async throws -> PublicProviderAccountResponse {
    var fields: [String: Any] = ["name": name, "provider": provider]
    if let id { fields["id"] = id }
    if let credentials {
      fields["credentials"] = credentials
    } else if let apiKey {
      fields["credentials"] = [
        "provider": "api-key",
        "providerId": provider,
        "apiKey": apiKey,
      ]
    }
    let body = try JSONSerialization.data(withJSONObject: fields)
    return try await request("POST", "/provider-accounts", body: body)
  }

  public func updateProviderAccount(
    _ id: String,
    fields: [String: Any]
  ) async throws -> PublicProviderAccountResponse {
    let body = try JSONSerialization.data(withJSONObject: fields)
    return try await request("PATCH", "/provider-accounts/\(id)", body: body)
  }

  public func deleteProviderAccount(_ id: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/provider-accounts/\(id)")
  }

  public func linkProviderAccount(
    _ id: String,
    profileName: String,
    clearLegacyCredentials: Bool = false
  ) async throws -> ProfileResponse {
    let body = try JSONSerialization.data(withJSONObject: [
      "accountId": id,
      "clearLegacyCredentials": clearLegacyCredentials,
    ])
    return try await request("POST", "/profiles/\(profileName)/provider-account", body: body)
  }

  public func unlinkProviderAccount(profileName: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/profiles/\(profileName)/provider-account")
  }

  public func importProviderAccountFromProfile(
    profileName: String,
    accountId: String? = nil,
    accountName: String? = nil,
    linkProfileNames: [String] = [],
    clearLegacyCredentials: Bool = false
  ) async throws -> ProviderAccountImportResponse {
    var fields: [String: Any] = [
      "profileName": profileName,
      "linkProfileNames": linkProfileNames,
      "clearLegacyCredentials": clearLegacyCredentials,
    ]
    if let accountId { fields["accountId"] = accountId }
    if let accountName { fields["accountName"] = accountName }
    let body = try JSONSerialization.data(withJSONObject: fields)
    return try await request("POST", "/provider-accounts/import-from-profile", body: body)
  }

  // MARK: - Podsitter

  public func getPodsitterStatus() async throws -> PodsitterStatusResponse {
    try await request("GET", "/podsitter")
  }

  public func configurePodsitter(
    _ configuration: PodsitterConfigurationRequest
  ) async throws -> PodsitterConfigurationResponse {
    try await request("PUT", "/podsitter/config", body: try encode(configuration))
  }

  public func enablePodsitter(
    authorizedUntil: String? = nil
  ) async throws -> PodsitterConfigurationResponse {
    try await request(
      "POST",
      "/podsitter/enable",
      body: try encode(PodsitterEnableBody(authorizedUntil: authorizedUntil))
    )
  }

  public func disablePodsitter() async throws -> PodsitterConfigurationResponse {
    try await request("POST", "/podsitter/disable")
  }

  public func checkPodsitter() async throws -> PodsitterCheckResponse {
    try await request("POST", "/podsitter/check")
  }

  public func probePodsitterProvider() async throws -> PodsitterProbeResponse {
    try await request("POST", "/podsitter/provider/probe")
  }

  public func listPodsitterDecisions(
    podId: String? = nil,
    limit: Int = 20,
    offset: Int = 0
  ) async throws -> PodsitterDecisionListResponse {
    var query = ["limit": String(limit), "offset": String(offset)]
    if let podId { query["podId"] = podId }
    return try await request("GET", "/podsitter/decisions", query: query)
  }

  // MARK: - Actions

  public func fetchActionCatalog() async throws -> [ActionCatalogEntry] {
    try await request("GET", "/actions/catalog")
  }

  public func fetchModelProviderCatalog() async throws -> ProviderCatalogResponse {
    try await request("GET", "/model-providers")
  }

  // MARK: - Skills

  public func fetchBuiltinSkills() async throws -> [BuiltinSkillEntry] {
    struct Response: Codable { let skills: [BuiltinSkillEntry] }
    let res: Response = try await request("GET", "/api/skills")
    return res.skills
  }

  // MARK: - Memory

  public func listMemories(
    scope: String,
    scopeId: String? = nil,
    approvedOnly: Bool = true
  ) async throws -> [MemoryEntry] {
    var query: [String: String] = ["scope": scope, "approved": approvedOnly ? "true" : "false"]
    if let s = scopeId { query["scopeId"] = s }
    return try await request("GET", "/memory", query: query)
  }

  public func createMemory(scope: String, scopeId: String?, path: String, content: String) async throws -> MemoryEntry {
    let body = try JSONSerialization.data(withJSONObject: [
      "scope": scope,
      "scopeId": scopeId as Any,
      "path": path,
      "content": content,
    ])
    return try await request("POST", "/memory", body: body)
  }

  public func approveMemory(_ id: String) async throws {
    let body = try JSONSerialization.data(withJSONObject: ["action": "approve"])
    let _: EmptyResponse = try await request("PATCH", "/memory/\(id)", body: body)
  }

  public func rejectMemory(_ id: String) async throws {
    let body = try JSONSerialization.data(withJSONObject: ["action": "reject"])
    let _: EmptyResponse = try await request("PATCH", "/memory/\(id)", body: body)
  }

  public func updateMemory(_ id: String, content: String) async throws {
    let body = try JSONSerialization.data(withJSONObject: ["action": "update", "content": content])
    let _: EmptyResponse = try await request("PATCH", "/memory/\(id)", body: body)
  }

  public func deleteMemory(_ id: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/memory/\(id)")
  }

  public func listMemoryCandidates(
    scopeId: String,
    status: MemoryCandidateStatus? = .pending
  ) async throws -> [MemoryCandidate] {
    var query = ["scopeId": scopeId]
    if let status { query["status"] = status.queryValue }
    return try await request("GET", "/memory/candidates", query: query)
  }

  public func listAllMemoryCandidates(scopeId: String) async throws -> [MemoryCandidate] {
    try await request("GET", "/memory/candidates", query: ["scopeId": scopeId, "status": "all"])
  }

  public func getMemoryCandidateSourceEvidence(_ id: String) async throws -> MemorySourceEvidenceResponse {
    try await request("GET", "/memory/candidates/\(id)/source-evidence")
  }

  public func listMemoryExtractionAttempts(
    profileName: String,
    limit: Int = 20
  ) async throws -> [MemoryExtractionAttempt] {
    try await request(
      "GET",
      "/memory/extraction-attempts",
      query: ["profileName": profileName, "limit": "\(limit)"]
    )
  }

  public func approveMemoryCandidate(_ id: String) async throws -> MemoryCandidate {
    try await request(
      "PATCH",
      "/memory/candidates/\(id)",
      body: try encode(MemoryCandidatePatchBody(action: "approve"))
    )
  }

  public func rejectMemoryCandidate(_ id: String) async throws -> MemoryCandidate {
    try await request(
      "PATCH",
      "/memory/candidates/\(id)",
      body: try encode(MemoryCandidatePatchBody(action: "reject"))
    )
  }

  public func updateMemoryCandidate(
    _ id: String,
    updates: MemoryCandidateUpdate
  ) async throws -> MemoryCandidate {
    try await request(
      "PATCH",
      "/memory/candidates/\(id)",
      body: try encode(MemoryCandidatePatchBody(action: "update", updates: updates))
    )
  }

  public func getMemoryUsage(_ id: String) async throws -> MemoryUsageResponse {
    try await request("GET", "/memory/\(id)/usage")
  }

  public func getMemorySourceEvidence(_ id: String) async throws -> MemorySourceEvidenceResponse {
    try await request("GET", "/memory/\(id)/source-evidence")
  }

  public func getMemoryStaleEvidence(_ id: String) async throws -> MemoryUsageEvidenceResponse {
    try await request("GET", "/memory/\(id)/stale-evidence")
  }

  public func getMemoryHarmfulEvidence(_ id: String) async throws -> MemoryUsageEvidenceResponse {
    try await request("GET", "/memory/\(id)/harmful-evidence")
  }

  // MARK: - Scheduled Jobs

  public func listScheduledJobTemplates() async throws -> [ScheduledJobTemplate] {
    try await request("GET", "/scheduled-job-templates")
  }

  public func getScheduledJobTemplate(_ id: String) async throws -> ScheduledJobTemplate {
    try await request("GET", "/scheduled-job-templates/\(id)")
  }

  public func createScheduledJobTemplate(_ body: CreateScheduledJobTemplateRequest) async throws -> ScheduledJobTemplate {
    try await request("POST", "/scheduled-job-templates", body: try encode(body))
  }

  public func updateScheduledJobTemplate(_ id: String, _ body: UpdateScheduledJobTemplateRequest) async throws -> ScheduledJobTemplate {
    try await request("PUT", "/scheduled-job-templates/\(id)", body: try encode(body))
  }

  public func deleteScheduledJobTemplate(_ id: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/scheduled-job-templates/\(id)")
  }

  public func listScanReportPage(_ jobId: String, before: String? = nil) async throws -> ScanReportPage {
    return try await request("GET", "/scheduled-jobs/\(jobId)/report-page", query: before.map { ["before": $0] } ?? [:])
  }
  public func listScanReports(_ jobId: String) async throws -> [ScheduledScanReport] {
    try await request("GET", "/scheduled-jobs/\(jobId)/reports")
  }
  public func getScanReportReview(_ id: String) async throws -> ScanReportDetail {
    try await request("GET", "/scan-reports/\(id)/review")
  }
  public func getScanFindings(_ id: String, after: String? = nil) async throws -> ScanFindingPage {
    try await request("GET", "/scan-reports/\(id)/findings", query: after.map { ["after": $0] } ?? [:])
  }
  public func getScanDecisions(_ id: String, before: String? = nil) async throws -> ScanDecisionPage {
    try await request("GET", "/scan-reports/\(id)/decisions", query: before.map { ["before": $0] } ?? [:])
  }
  public func getScanReport(_ id: String) async throws -> ScanReportDetail {
    try await request("GET", "/scan-reports/\(id)")
  }
  public func triageScanReport(_ id: String, _ body: ScanTriageRequest) async throws -> ScanTriageDecision {
    try await request("POST", "/scan-reports/\(id)/triage", body: try encode(body))
  }
  public func launchScanRepair(_ reportId: String, selectionId: String) async throws -> ScanRepairDispatch {
    try await request("POST", "/scan-reports/\(reportId)/repairs", body: try encode(["selectionId": selectionId]))
  }

  public func listScheduledJobs() async throws -> [ScheduledJob] {
    try await request("GET", "/scheduled-jobs")
  }

  public func getScheduledJob(_ id: String) async throws -> ScheduledJob {
    try await request("GET", "/scheduled-jobs/\(id)")
  }

  public func runScheduledJobCatchup(_ id: String) async throws -> ScheduledRunResponse {
    try await request("POST", "/scheduled-jobs/\(id)/catchup")
  }

  public func skipScheduledJobCatchup(_ id: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/scheduled-jobs/\(id)/catchup")
  }

  public func createScheduledJob(_ body: CreateScheduledJobRequest) async throws -> ScheduledJob {
    try await request("POST", "/scheduled-jobs", body: try encode(body))
  }

  public func updateScheduledJob(_ id: String, _ body: UpdateScheduledJobRequest) async throws -> ScheduledJob {
    try await request("PUT", "/scheduled-jobs/\(id)", body: try encode(body))
  }

  public func deleteScheduledJob(_ id: String) async throws {
    let _: EmptyResponse = try await request("DELETE", "/scheduled-jobs/\(id)")
  }

  public func triggerScheduledJob(_ id: String) async throws -> ScheduledRunResponse {
    try await request("POST", "/scheduled-jobs/\(id)/trigger")
  }

  // MARK: - Validation

  public func updateFromBase(_ id: String) async throws -> UpdateFromBaseResponse {
    let path = "/pods/\(id)/update-from-base"
    let url = try makeRequestURL(path)
    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.setValue(try await authorizationHeader(), forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.timeoutInterval = 30
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await pod.data(for: req)
    } catch {
      throw DaemonError.networkError(error.localizedDescription)
    }
    guard let http = response as? HTTPURLResponse else {
      throw DaemonError.networkError("Non-HTTP response")
    }
    switch http.statusCode {
    case 200, 201:
      do { return try decoder.decode(UpdateFromBaseResponse.self, from: data) }
      catch { throw DaemonError.decodingError("\(error)") }
    case 409:
      // 409 is either a typed conflict result or an INVALID_STATE error.
      if let result = try? decoder.decode(UpdateFromBaseResponse.self, from: data),
         result.action == "conflict" {
        return result
      }
      let msg = decodeErrorMessage(data) ?? "Invalid state"
      throw DaemonError.serverError(409, msg)
    case 400:
      let msg = decodeErrorMessage(data) ?? "Bad request"
      throw DaemonError.badRequest(msg)
    case 401:
      throw DaemonError.unauthorized(decodeErrorMessage(data))
    case 404:
      throw DaemonError.notFound(path)
    default:
      let msg = decodeErrorMessage(data) ?? "Unknown error"
      throw DaemonError.serverError(http.statusCode, msg)
    }
  }

  public func interruptValidation(podId: String) async throws {
    let _: EmptyResponse = try await request("POST", "/pods/\(podId)/interrupt-validation")
  }

  public func setSkipValidation(_ id: String, skip: Bool) async throws {
    let _: EmptyResponse = try await request(
      "POST", "/pods/\(id)/skip-validation",
      body: try encode(["skip": skip])
    )
  }

  public func addValidationOverride(
    podId: String,
    findingId: String,
    description: String,
    action: String,
    reason: String? = nil,
    guidance: String? = nil
  ) async throws {
    var dict: [String: Any] = [
      "findingId": findingId,
      "description": description,
      "action": action,
    ]
    if let reason = reason { dict["reason"] = reason }
    if let guidance = guidance { dict["guidance"] = guidance }
    let body = try JSONSerialization.data(withJSONObject: dict)
    let _: EmptyResponse = try await request("POST", "/pods/\(podId)/validation-overrides", body: body)
  }

  // MARK: - Human, exact-bound retained cleanup

  public func inspectRetainedCleanup(_ id: String) async throws -> RetainedCleanupInspection {
    let (result, _): (RetainedCleanupInspection, Int) = try await retainedCleanupRequest("GET", cleanupPath(id))
    try result.validate(podId: id)
    return result
  }

  public func inspectValidationHeldDocker(_ id: String, key: String? = nil) async throws -> ValidationHeldDockerView {
    if let key, !RetainedCleanupRequest.validId(key) { throw RetainedCleanupError.invalidReply }
    let path = try cleanupPath(id).replacingOccurrences(of: "/retained-cleanup", with: "/validation-held-docker")
    let (result, _): (ValidationHeldDockerView, Int) = try await retainedCleanupRequest("GET", path + (key.map { "/\($0)" } ?? ""))
    try result.validate(podId: id, key: key)
    return result
  }

  public func stopValidationHeldDocker(_ id: String, input: RetainedFinalizationRequest,
    isCurrent: (@Sendable () async -> Bool)? = nil) async throws -> ValidationHeldDockerView {
    guard input.mode == .stopRetain, RetainedCleanupRequest.validId(input.requestKey),
      (10...4000).contains(input.reason.utf16.count) else { throw RetainedCleanupError.invalidReply }
    let path = try cleanupPath(id).replacingOccurrences(of: "/retained-cleanup", with: "/validation-held-docker")
    let (result, status): (ValidationHeldDockerView, Int) = try await retainedCleanupRequest("POST", path,
      body: encode(input), isCurrent: isCurrent)
    try result.validate(podId: id, key: input.requestKey)
    guard result.binding == input.expectedBinding, result.generation == input.expectedGeneration,
      status == (["unknown", "pending"].contains(result.state) ? 202 : 200)
      else { throw RetainedCleanupError.invalidReply }
    return result
  }

  public func observeRetainedCleanup(_ id: String, requestId: String) async throws -> RetainedCleanupReceipt {
    guard RetainedCleanupRequest.validId(requestId) else { throw DaemonError.badRequest("Invalid cleanup request ID") }
    let (result, _): (RetainedCleanupReceipt, Int) = try await retainedCleanupRequest("GET", "\(cleanupPath(id))/\(requestId)")
    try result.validate(podId: id, requestId: requestId)
    return result
  }

  public func submitRetainedCleanup(_ id: String, input: RetainedCleanupRequest,
    isCurrent: (@Sendable () async -> Bool)? = nil) async throws -> RetainedCleanupSubmission {
    guard input.valid else { throw DaemonError.badRequest("Invalid cleanup request") }
    let (result, status): (RetainedCleanupSubmission, Int) = try await retainedCleanupRequest(
      "POST", cleanupPath(id), body: encode(input), isCurrent: isCurrent)
    switch result {
    case .blocked(let rejection):
      try rejection.validate(podId: id)
      guard status == 200 else { throw RetainedCleanupError.invalidReply }
    case .receipt(let receipt):
      try receipt.validate(podId: id, requestId: input.id, expectedRequest: input)
      guard status == (receipt.state == .deleted ? 200 : 202) else { throw RetainedCleanupError.invalidReply }
    }
    return result
  }

  private func cleanupPath(_ id: String) throws -> String {
    guard id.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) == id.startIndex..<id.endIndex,
      ["http", "https"].contains(baseURL.scheme ?? ""), baseURL.user == nil, baseURL.password == nil,
      baseURL.query == nil, baseURL.fragment == nil
    else { throw DaemonError.badRequest("Invalid exact cleanup pod or daemon endpoint") }
    return "/pods/\(id)/retained-cleanup"
  }

  private func retainedCleanupRequest<T: Decodable>(
    _ method: String, _ path: String, body: Data? = nil,
    isCurrent: (@Sendable () async -> Bool)? = nil
  ) async throws -> (T, Int) {
    var req = URLRequest(url: try makeRequestURL(path), cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: method == "POST" ? 120 : 30)
    req.httpMethod = method
    req.httpShouldHandleCookies = false
    req.setValue(try await authorizationHeader(), forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = body
    }
    guard await isCurrent?() ?? true else { throw DaemonError.networkError("Connection changed before dispatch.") }
    try Task.checkCancellation()
    // Neither redirects nor authentication challenges may replay this command.
    let (data, response) = try await pod.data(for: req, delegate: RetainedCleanupTransportDelegate())
    guard let status = (response as? HTTPURLResponse)?.statusCode else { throw RetainedCleanupError.invalidReply }
    switch status {
    case 200: break
    case 202 where method == "POST": break
    case 401: throw DaemonError.unauthorized(decodeErrorMessage(data))
    case 404:
      if (try? decoder.decode(RetainedCleanupErrorCode.self, from: data))?.code == "POD_NOT_FOUND" {
        throw RetainedCleanupError.notFound
      }
      throw RetainedCleanupError.unsupported
    default: throw DaemonError.serverError(status, decodeErrorMessage(data) ?? "Cleanup request failed")
    }
    do { return (try decoder.decode(T.self, from: data), status) }
    catch { throw RetainedCleanupError.invalidReply }
  }

  // MARK: - Internal request helper

  private func encode(_ value: some Encodable) throws -> Data {
    try encoder.encode(value)
  }

  private func request<T: Decodable>(
    _ method: String,
    _ path: String,
    query: [String: String] = [:],
    body: Data? = nil,
    timeout: TimeInterval = 30,
    contentType: String = "application/json",
    recoveryForkRejection: (podId: String, request: RecoveryForkRequest)? = nil,
    delegate: (any URLSessionTaskDelegate)? = nil,
    beforeSend: (@MainActor @Sendable () throws -> Void)? = nil,
    expectedRecoveryActor: String? = nil,
    cachePolicy: URLRequest.CachePolicy = .useProtocolCachePolicy
  ) async throws -> T {
    let url = try makeRequestURL(path, query: query)

    var req = URLRequest(url: url, cachePolicy: cachePolicy)
    req.httpMethod = method
    req.setValue(try await recoveryAuthorization(expectedRecoveryActor), forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.timeoutInterval = timeout

    if let body {
      req.setValue(contentType, forHTTPHeaderField: "Content-Type")
      req.httpBody = body
    }

    if let beforeSend {
      try await beforeSend()
      try Task.checkCancellation()
    }
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await pod.data(for: req, delegate: delegate)
    } catch {
      throw DaemonError.networkError(error.localizedDescription)
    }

    guard let http = response as? HTTPURLResponse else {
      throw DaemonError.networkError("Non-HTTP response")
    }
    if [400, 409, 422].contains(http.statusCode), let expected = recoveryForkRejection,
      let proof = try? decoder.decode(RecoveryForkRejection.self, from: data),
      proof.matches(podId: expected.podId, request: expected.request) { throw proof }

    switch http.statusCode {
    case 200, 201:
      do {
        return try decoder.decode(T.self, from: data)
      } catch {
        throw DaemonError.decodingError("\(error)")
      }
    case 202:
      // Accepted (e.g. shutdown) — try to decode, fall back to empty
      if let result = try? decoder.decode(T.self, from: data) { return result }
      if let empty = EmptyResponse() as? T { return empty }
      throw DaemonError.decodingError("Unexpected 202 response")
    case 204:
      // No content — return empty
      if let empty = EmptyResponse() as? T { return empty }
      throw DaemonError.decodingError("Expected empty response for 204")
    case 401:
      throw DaemonError.unauthorized(decodeErrorMessage(data))
    case 404:
      throw DaemonError.notFound(path)
    case 400:
      let msg = decodeErrorMessage(data) ?? "Bad request"
      throw DaemonError.badRequest(msg)
    default:
      let msg = decodeErrorMessage(data) ?? "Unknown error"
      throw DaemonError.serverError(http.statusCode, msg)
    }
  }

  private func managedArtifactFileData(_ id: String, path: String) async throws -> Data {
    let endpoint = "/artifacts/\(id)/files/content"
    var req = URLRequest(url: try makeRequestURL(endpoint, query: ["path": path]))
    req.httpMethod = "GET"
    req.setValue(try await authorizationHeader(), forHTTPHeaderField: "Authorization")
    req.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
    req.timeoutInterval = 60
    let (data, response) = try await pod.data(for: req)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    switch http.statusCode {
    case 200:
      return data
    case 401:
      throw DaemonError.unauthorized(decodeErrorMessage(data))
    case 404:
      throw DaemonError.notFound(endpoint)
    case 400:
      throw DaemonError.badRequest(decodeErrorMessage(data) ?? "Invalid artifact file")
    default:
      throw DaemonError.serverError(
        http.statusCode,
        decodeErrorMessage(data) ?? "Artifact file unavailable"
      )
    }
  }

  private nonisolated static func readManagedArtifactFile(
    _ path: String,
    from archive: Data
  ) throws -> Data {
    let archiveURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("autopod-artifact-\(UUID().uuidString).tar.gz")
    try archive.write(to: archiveURL, options: .atomic)
    defer { try? FileManager.default.removeItem(at: archiveURL) }

    let process = Process()
    let output = Pipe()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
    process.arguments = ["-xOf", archiveURL.path, path]
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
      throw DaemonError.serverError(409, "Artifact file could not be read from its bundle")
    }
    return data
  }

  private nonisolated static func verifyManagedArtifactBytes(
    _ data: Data,
    file: ManagedArtifactFile
  ) throws {
    guard data.count == file.size, sha256(data) == file.sha256 else {
      throw DaemonError.serverError(409, "Artifact file failed its integrity check")
    }
  }

  private nonisolated static func sha256(_ data: Data) -> String {
    let digest = SHA256.hash(data: data)
    return "sha256:" + digest.map { String(format: "%02x", $0) }.joined()
  }

  nonisolated func makeRequestURL(_ path: String, query: [String: String] = [:]) throws -> URL {
    var components = URLComponents(
      url: baseURL.appendingPathComponent(path),
      resolvingAgainstBaseURL: false
    )!
    if !query.isEmpty {
      components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
    }
    guard let url = components.url else {
      throw DaemonError.networkError("Invalid URL: \(path)")
    }
    return url
  }

  /// Extract a human-readable message from a daemon error body shaped as
  /// `{"error": "...", "message": "..."}`. Falls back to the raw body string
  /// if it isn't JSON, or nil if there's nothing usable.
  private func decodeErrorMessage(_ data: Data) -> String? {
    struct ErrorBody: Decodable {
      let error: String?
      let message: String?
    }
    if let body = try? decoder.decode(ErrorBody.self, from: data),
       let message = body.message,
       !message.isEmpty {
      return message
    }
    if let body = try? decoder.decode(ErrorBody.self, from: data),
       let error = body.error,
       !error.isEmpty {
      return error
    }
    if let text = String(data: data, encoding: .utf8)?
      .trimmingCharacters(in: .whitespacesAndNewlines),
      !text.isEmpty {
      return text
    }
    return nil
  }

  private func authorizationHeader() async throws -> String {
    let accessToken: String
    if let tokenProvider {
      accessToken = try await tokenProvider()
    } else {
      accessToken = token
    }
    return "Bearer \(Self.normalizeBearerToken(accessToken))"
  }
}

private struct RetainedCleanupErrorCode: Decodable { let code: String? }

private final class RetainedCleanupTransportDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }

  func urlSession(_ session: URLSession, task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    (challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
      ? .performDefaultHandling : .rejectProtectionSpace, nil)
  }
}

private struct PodsitterEnableBody: Encodable {
  let authorizedUntil: String?
}

// MARK: - Internal request/response types

struct OkResponse: Codable {
  let ok: Bool?
}

public struct RevalidateResponse: Codable, Sendable {
  public let newCommits: Bool
  public let result: String
}

struct EmptyResponse: Codable {
  init() {}
  init(from decoder: any Decoder) throws {}
  func encode(to encoder: any Encoder) throws {}
}

public struct ApproveAllResponse: Codable, Sendable {
  public let approved: [String]
  public let skipped: [ApproveAllSkippedResponse]?
}

public struct ApproveAllSkippedResponse: Codable, Sendable {
  public let podId: String
  public let status: String
  public let reason: String
}

struct HealthResponse: Codable {
  let status: String
}

struct VersionResponse: Codable {
  let version: String
}

private struct MemoryCandidatePatchBody: Encodable {
  let action: String
  let path: String?
  let content: String?
  let rationale: String?
  let kind: MemoryKind?
  let tags: [String]?
  let appliesWhen: String?
  let avoidWhen: String?
  let confidence: Double?
  let sourceEvidence: [MemorySourceEvidence]?
  let impactSummary: String?

  init(action: String, updates: MemoryCandidateUpdate? = nil) {
    self.action = action
    self.path = updates?.path
    self.content = updates?.content
    self.rationale = updates?.rationale
    self.kind = updates?.kind
    self.tags = updates?.tags
    self.appliesWhen = updates?.appliesWhen
    self.avoidWhen = updates?.avoidWhen
    self.confidence = updates?.confidence
    self.sourceEvidence = updates?.sourceEvidence
    self.impactSummary = updates?.impactSummary
  }
}

struct MessageBody: Codable {
  let message: String
}

struct ApproveBody: Codable {
  let squash: Bool?
  let reason: String?
}

struct RejectBody: Codable {
  let feedback: String?
}

struct ForceApproveBody: Codable {
  let reason: String?
}

struct FactWaiverBody: Codable {
  let reason: String?
}

struct CompleteBody: Codable {
  let promoteTo: String?
  let instructions: String?
}

struct PromoteBody: Codable {
  let targetOutput: String?
  let instructions: String?
  let skipAgent: Bool?
}

struct WarmBody: Codable {
  let rebuild: Bool?
  let gitPat: String?
}

struct ExtendAttemptsBody: Codable {
  let additionalAttempts: Int
}

struct SpawnFixBody: Codable {
  let message: String
}

/// Response from POST /pods/:id/spawn-fix (brief 03 contract).
public struct SpawnFixResponse: Codable, Sendable {
  public let ok: Bool
  public let queued: Bool?
  public let queueLength: Int?
  public let fixPodId: String?
  /// Set when ok == false. Value is "parent_terminal" when the parent pod is in a terminal state.
  public let reason: String?
}

struct ForceCompleteBody: Codable {
  let reason: String
}

public struct ResumeResponse: Codable, Sendable {
  public let ok: Bool?
  /// "retry-pr" (push + open PR), "revalidate" (validation only), or
  /// "retry-fix-delivery" (push an already-validated fix pod), or
  /// "collect-artifacts" (copy the settled worker output without starting a worker).
  public let action: String?
}

/// Daemon's response to POST /pods/:id/recover-worktree. `recovered=true` means
/// the worktreeCompromised flag was cleared and the pod is resumable again.
/// `message` is human-readable context (e.g. "Restored 62 deleted files from
/// HEAD" on success, or the safety check that refused on failure).
public struct RecoverWorktreeResponse: Codable, Sendable {
  public let recovered: Bool
  public let message: String
  public let blockers: [RecoverWorktreeBlocker]?
  /// Present on newer daemons. Optional keeps older daemon responses decodable.
  public let checkpoint: RecoverWorktreeCheckpoint?
}

public struct RecoverWorktreeCheckpoint: Codable, Sendable {
  public let sequence: Int
  public let snapshotCommit: String
  public let snapshotTree: String
  public let lineageVerified: Bool
  public let promoted: Bool
  public let materialized: Bool
  public let quarantineRef: String
}

public struct RecoverWorktreeBlocker: Codable, Sendable {
  public let status: String
  public let path: String
}

public struct SyncBranchResponse: Codable, Sendable {
  public let ok: Bool?
  public let committed: Bool?
  public let pushed: Bool?
  public let error: String?
}

struct KickBody: Codable {
  let reason: String
}

public struct KickResponse: Codable, Sendable {
  public let ok: Bool?
  /// Either "requeued" (queued pod re-enqueued) or "failed" (running/provisioning pod was killed and force-failed).
  public let action: String?
}

struct PreviewResponse: Codable {
  let previewUrl: String
}

struct PreviewUnreachableError: LocalizedError {
  let errorDescription: String?
}

public struct PreviewStatus: Decodable, Sendable {
  public let running: Bool
  public let reachable: Bool
  public let restartCount: Int
  public let lastError: String?
  public let previewUrl: String?

  public init(
    running: Bool,
    reachable: Bool,
    restartCount: Int,
    lastError: String?,
    previewUrl: String?
  ) {
    self.running = running
    self.reachable = reachable
    self.restartCount = restartCount
    self.lastError = lastError
    self.previewUrl = previewUrl
  }
}

struct HistoryWorkspaceBody: Codable {
  let profileName: String?
  let limit: Int?
  let since: String?
  let failuresOnly: Bool?
}

/// Response from POST /pods/:id/update-from-base.
/// The conflict outcome arrives as HTTP 409 but is decoded as a typed result
/// (not an error) when `action == "conflict"`. All other 409s are INVALID_STATE.
public struct UpdateFromBaseResponse: Codable, Sendable {
  public let ok: Bool
  /// One of: "queued_after_abort" | "already_up_to_date" | "rebased" | "conflict"
  public let action: String
  public let baseBranch: String?
  /// "started" when the daemon kicked off a follow-up validation run.
  public let validation: String?
  /// Non-empty only when action == "conflict".
  public let conflicts: [String]?
}
