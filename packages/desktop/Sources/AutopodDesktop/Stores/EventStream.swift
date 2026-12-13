import Foundation
import AutopodClient
import AutopodUI

// Internal seam for deterministic callback ordering; production uses EventSocket.
protocol EventStreamSocket: Sendable {
  func connect() async
  func disconnect() async
  func subscribe(podId: String) async
  func unsubscribe(podId: String) async
}

extension EventSocket: EventStreamSocket {}

struct EventStreamSocketCallbacks: Sendable {
  let event: @Sendable (RawSystemEvent) -> Void
  let state: @Sendable (EventSocket.State) -> Void
  let resync: @Sendable () -> Void
}

typealias EventStreamSocketFactory = @MainActor (
  URL, String, DaemonAccessTokenProvider?, EventStreamSocketCallbacks
) -> any EventStreamSocket

/// Bridges the WebSocket event stream into PodStore updates.
/// Owns the EventSocket lifecycle and dispatches events.
@Observable
@MainActor
public final class EventStream {

  // MARK: - Types

  public enum HistoricalLoadState: Equatable {
    case idle, loading, loaded, failed(String)
  }

  public enum HistoricalEventScope: Equatable {
    case latest(Int)
    case full

    var limit: Int? {
      if case .latest(let count) = self { return count }
      return nil
    }
  }

  // MARK: - State

  public private(set) var connectionState: String = "Disconnected"
  public private(set) var recentEvents: [AgentEvent] = []

  /// Per-pod event buffers (keyed by pod ID)
  public private(set) var sessionEvents: [String: [AgentEvent]] = [:]

  /// Load state for the historical REST fetch (keyed by pod ID)
  public private(set) var historicalLoadState: [String: HistoricalLoadState] = [:]

  /// Coverage of the historical events currently loaded into `sessionEvents`.
  public private(set) var historicalEventScope: [String: HistoricalEventScope] = [:]

  private var eventSocket: (any EventStreamSocket)?
  private var connectionGeneration: UInt64 = 0
  private var connectionStartTask: Task<Void, Never>?
  private let notifyEscalation: (Pod, String) -> Void
  private let socketFactory: EventStreamSocketFactory
  private let podStore: PodStore
  private weak var memoryStore: MemoryStore?
  private weak var scheduledJobStore: ScheduledJobStore?
  private var localEventIdCounter = 0
  private var historicalRequestedScope: [String: HistoricalEventScope] = [:]

  private static let globalEventCap = 500
  private static let sessionEventCap = 300
  private static let defaultHistoricalEventLimit = 300

  // Throttle: batch event mutations to avoid flooding SwiftUI's AttributeGraph
  private var pendingGlobalEvents: [AgentEvent] = []
  private var pendingSessionEvents: [(String, AgentEvent)] = []
  private var flushTask: Task<Void, Never>?
  private var questionRefreshTask: Task<Void, Never>?
  private var invalidatedQuestionPod: String?

  // MARK: - Init

  public convenience init(
    podStore: PodStore,
    memoryStore: MemoryStore? = nil,
    scheduledJobStore: ScheduledJobStore? = nil
  ) {
    self.init(podStore: podStore, memoryStore: memoryStore, scheduledJobStore: scheduledJobStore,
      socketFactory: { baseURL, token, tokenProvider, callbacks in
        EventSocket(baseURL: baseURL, token: token, tokenProvider: tokenProvider,
          onEvent: callbacks.event, onStateChange: callbacks.state, onResyncRequired: callbacks.resync)
      })
  }

  init(
    podStore: PodStore,
    memoryStore: MemoryStore? = nil,
    scheduledJobStore: ScheduledJobStore? = nil,
    socketFactory: @escaping EventStreamSocketFactory,
    notifyEscalation: @escaping (Pod, String) -> Void = { pod, question in
      NotificationService.shared.notifyEscalation(pod: pod, question: question)
    }
  ) {
    self.podStore = podStore
    self.memoryStore = memoryStore
    self.scheduledJobStore = scheduledJobStore
    self.socketFactory = socketFactory
    self.notifyEscalation = notifyEscalation
  }

  // MARK: - Lifecycle

  public func connect(
    baseURL: URL,
    token: String,
    api: DaemonAPI,
    tokenProvider: DaemonAccessTokenProvider? = nil
  ) {
    disconnect()
    let generation = connectionGeneration

    let callbacks = EventStreamSocketCallbacks(
      event: { [weak self] raw in
        Task { @MainActor [weak self] in
          guard let self, self.connectionGeneration == generation else { return }
          self.handleRawEvent(raw)
        }
      },
      state: { [weak self] state in
        Task { @MainActor [weak self] in
          guard let self, self.connectionGeneration == generation else { return }
          self.handleStateChange(state)
        }
      },
      resync: { [weak self] in
        Task { @MainActor [weak self] in
          guard let self, self.connectionGeneration == generation else { return }
          await self.handleResyncRequired(api: api)
        }
      }
    )
    let socket = socketFactory(baseURL, token, tokenProvider, callbacks)
    eventSocket = socket

    connectionStartTask = Task { [weak self] in
      guard !Task.isCancelled, self?.connectionGeneration == generation else { return }
      await socket.connect()
    }
  }

  public func disconnect() {
    connectionGeneration &+= 1
    connectionStartTask?.cancel()
    connectionStartTask = nil
    let oldSocket = eventSocket
    eventSocket = nil
    if let oldSocket {
      Task { await oldSocket.disconnect() }
    }
    flushTask?.cancel()
    flushTask = nil
    questionRefreshTask?.cancel()
    questionRefreshTask = nil
    invalidatedQuestionPod = nil
    flushPendingEvents()
    connectionState = "Disconnected"
  }

  /// Subscribe to a specific pod's events (when detail panel opens)
  public func subscribeToSession(_ podId: String) {
    guard let socket = eventSocket else { return }
    let generation = connectionGeneration
    Task { [weak self] in
      guard self?.connectionGeneration == generation else { return }
      await socket.subscribe(podId: podId)
    }
  }

  /// Unsubscribe from a pod (when navigating away)
  public func unsubscribeFromSession(_ podId: String) {
    guard let socket = eventSocket else { return }
    let generation = connectionGeneration
    Task { [weak self] in
      guard self?.connectionGeneration == generation else { return }
      await socket.unsubscribe(podId: podId)
    }
  }

  /// Load historical agent events for a pod from the daemon REST API.
  /// Always refetches; reconciles by preserving any live (positive-ID) events
  /// already in the buffer so a stale partial WS buffer doesn't suppress the backfill.
  public func loadHistoricalEvents(
    podId: String,
    api: DaemonAPI,
    scope explicitScope: HistoricalEventScope? = nil
  ) {
    let requestedScope =
      explicitScope
      ?? historicalRequestedScope[podId]
      ?? .latest(Self.defaultHistoricalEventLimit)
    historicalRequestedScope[podId] = requestedScope
    historicalLoadState[podId] = .loading
    Task {
      await fetchHistoricalEvents(podId: podId, api: api, scope: requestedScope)
    }
  }

  public func reloadHistoricalEvents(podId: String, api: DaemonAPI) {
    loadHistoricalEvents(podId: podId, api: api, scope: historicalRequestedScope[podId])
  }

  func handleResyncRequired(api: DaemonAPI) async {
    flushPendingEvents()
    await podStore.loadSessions()

    var podIds = Set(historicalRequestedScope.keys)
    if let selectedPodId = podStore.selectedSessionId {
      podIds.insert(selectedPodId)
      if let selected = podStore.pods.first(where: { $0.id == selectedPodId }),
         selected.status == .validating || selected.validationProgress?.hasRunningPhase == true {
        await podStore.refreshSession(selectedPodId)
      }
    }
    for podId in podIds.sorted() {
      let scope = historicalRequestedScope[podId] ?? .latest(Self.defaultHistoricalEventLimit)
      historicalRequestedScope[podId] = scope
      historicalLoadState[podId] = .loading
      await fetchHistoricalEvents(podId: podId, api: api, scope: scope)
    }
  }

  private func fetchHistoricalEvents(
    podId: String,
    api: DaemonAPI,
    scope: HistoricalEventScope
  ) async {
    do {
      let events = try await api.getSessionEvents(podId, limit: scope.limit)
      let mapped = events.enumerated().map { (i, e) in
        // Legacy daemon responses did not include eventId, so keep a deterministic fallback.
        mapAgentEvent(e, id: e.eventId ?? -(events.count - i))
      }
      let liveEvents = sessionEvents[podId] ?? []
      sessionEvents[podId] = Self.mergeHistoricalAndLiveEvents(
        historical: mapped,
        live: liveEvents
      )
      let loadedScope: HistoricalEventScope = {
        switch scope {
        case .full:
          return .full
        case .latest(let limit):
          return events.count < limit ? .full : .latest(limit)
        }
      }()
      historicalEventScope[podId] = loadedScope
      historicalRequestedScope[podId] = loadedScope
      historicalLoadState[podId] = .loaded
    } catch {
      historicalLoadState[podId] = .failed(error.localizedDescription)
    }
  }

  // Activity events only invalidate REST evidence. Their presence does not
  // establish which question/cycle they belong to (especially on replay).
  private func invalidateSelectedQuestion(_ id: String) {
    guard podStore.selectedSessionId == id,
          podStore.pods.first(where: { $0.id == id })?.status == .awaitingInput else { return }
    invalidatedQuestionPod = id
    guard questionRefreshTask == nil else { return }
    let generation = connectionGeneration
    questionRefreshTask = Task { @MainActor [weak self] in
      guard let self else { return }
      while !Task.isCancelled, self.connectionGeneration == generation, self.invalidatedQuestionPod != nil {
        try? await Task.sleep(for: .milliseconds(200))
        guard !Task.isCancelled, self.connectionGeneration == generation else { return }
        let latest = self.invalidatedQuestionPod
        self.invalidatedQuestionPod = nil
        if let latest, self.podStore.selectedSessionId == latest { await self.podStore.refreshSession(latest) }
      }
      if self.connectionGeneration == generation { self.questionRefreshTask = nil }
    }
  }

  // MARK: - Event dispatch

  private func handleRawEvent(_ raw: RawSystemEvent) {
    guard let event = SystemEvent.parse(raw) else { return }

    switch event {
    case .sessionCreated(let summary):
      // Refresh from REST to get full pod data
      Task { await podStore.refreshSession(summary.id) }
      // If refresh fails, at least show the pod exists
      // (refreshSession handles the upsert)

    case .statusChanged(let podId, _, let newStatus):
      if let status = PodStatus(rawValue: newStatus) {
        podStore.updateStatus(podId, to: status)
        if status != .validating {
          podStore.endRunningValidationPhase(podId, eventId: raw._eventId, keepAdvisory: status == .validated)
        }
        if status == .validating,
           let pod = podStore.pods.first(where: { $0.id == podId }),
           pod.validationProgress == nil {
          podStore.initValidationProgress(podId, attempt: pod.attempts?.current ?? 1)
        }
      }
      // Full refresh to pick up any other changed fields
      Task { await podStore.refreshSession(podId) }
      // Reload diff when entering states that imply code changes exist
      let diffStates: Set<String> = ["validating", "validated", "approved", "merging", "complete"]
      if diffStates.contains(newStatus) {
        Task { await podStore.loadDiff(podId) }
      }

    case .failureClosed(let podId), .disposalChanged(let podId):
      Task { await podStore.refreshSession(podId) }

    case .agentActivity(let podId, var agentEvent):
      if agentEvent.eventId == nil {
        agentEvent.eventId = raw._eventId
      }
      handleAgentActivity(podId: podId, event: agentEvent)
      if ["tool_use", "file_change", "complete", "status"].contains(agentEvent.type) {
        invalidateSelectedQuestion(podId)
      }

    case .validationStarted(let podId, let attempt):
      podStore.updateStatus(podId, to: .validating)
      podStore.initValidationProgress(podId, attempt: attempt, eventId: raw._eventId)

    case .validationPhaseStarted(let podId, let phase, let startedAt, let estimate):
      let timing = PodMapper.mapPhaseTiming(startedAt, estimate: estimate)
      podStore.markValidationPhaseStarted(podId, phase: phase, timing: timing, eventId: raw._eventId)

    case .validationPhaseCompleted(let podId, let phase, let result):
      podStore.markValidationPhaseCompleted(podId, phase: phase, result: result, eventId: raw._eventId)

    case .reviewProgress(let podId, let response):
      guard let progress = PodMapper.mapReviewProgress(response) else { return }
      podStore.applyReviewProgress(podId, progress: progress, eventId: raw._eventId)
      let activity = AgentEvent(
        id: raw._eventId ?? nextLocalEventId(),
        timestamp: progress.updatedAt,
        type: .progress,
        summary: progress.summary(at: progress.updatedAt),
        detail: progress.activityDetail,
        toolName: "review_council"
      )
      pendingGlobalEvents.append(activity)
      pendingSessionEvents.append((podId, activity))
      scheduleFlush()

    case .validationCompleted(let podId, let result):
      podStore.endRunningValidationPhase(podId, eventId: raw._eventId, keepAdvisory: true)
      let passed = result.overall == "pass"
      let checks = ValidationChecks(
        smoke: result.smoke.status == "pass",
        setup: PodMapper.mapTriState(result.setup?.status),
        build: PodMapper.mapTriState(result.smoke.build.status),
        tests: PodMapper.mapTriState(result.test?.status),
        lint: PodMapper.mapTriState(result.lint?.status),
        sast: PodMapper.mapTriState(result.sast?.status),
        dependencyAudit: result.dependencyAudit,
        review: PodMapper.mapTriState(result.taskReview?.status),
        reviewSkipReason: result.reviewSkipReason,
        reviewSkipKind: result.reviewSkipKind,
        infrastructureFailure: result.infrastructureFailure,
        operationDiagnostic: result.operationDiagnostic,
        validationSuite: result.validationSuite
      )
      podStore.setValidationChecks(podId, checks: checks)
      // Notification
      if let pod = podStore.pods.first(where: { $0.id == podId }) {
        NotificationService.shared.notifyValidationComplete(pod: pod, passed: passed)
      }
      // Full refresh for status change + reload diff (now available post-validation)
      Task { await podStore.refreshSession(podId) }
      Task { await podStore.loadDiff(podId) }

    case .escalationCreated(let podId, let escalation):
      let question = escalation.payload.question ?? escalation.payload.description ?? "Input needed"
      let options: [String]? = {
        guard let opts = escalation.payload.options, !opts.isEmpty else { return nil }
        return opts
      }()
      podStore.setEscalation(podId, question: question, options: options,
        id: escalation.id, type: escalation.type)
      podStore.updateStatus(podId, to: .awaitingInput)
      // Notification
      if let pod = podStore.pods.first(where: { $0.id == podId }) {
        notifyEscalation(pod, question)
      }

    case .escalationResolved(let podId, let escalationId):
      podStore.resolveEscalation(podId, id: escalationId)
      Task { await podStore.refreshSession(podId) }

    case .sessionCompleted(let podId, let finalStatus, _):
      if let status = PodStatus(rawValue: finalStatus) {
        podStore.updateStatus(podId, to: status)
      }
      // Notification
      if let pod = podStore.pods.first(where: { $0.id == podId }) {
        if finalStatus == "complete" {
          NotificationService.shared.notifySessionComplete(pod: pod)
        }
      }
      // Full refresh for final state
      Task { await podStore.refreshSession(podId) }

    case .memorySuggestionCreated(_, let entry):
      memoryStore?.handleSuggestionCreated(entry)

    case .memoryCandidateCreated(_, let candidate):
      memoryStore?.handleCandidateCreated(candidate)

    case .memoryCandidateUpdated(_, let candidate):
      memoryStore?.handleCandidateUpdated(candidate)

    case .validationOverrideQueued(let podId, _):
      // Refresh pod so pending overrides count updates in the UI
      Task { await podStore.refreshSession(podId) }

    case .scheduledJobCatchupRequested(let jobId, let jobName, let lastRunAt):
      scheduledJobStore?.markCatchupPending(jobId)
      NotificationService.shared.notifyMissedJob(jobId: jobId, jobName: jobName, lastRunAt: lastRunAt)

    case .scheduledJobFired(let jobId, _, let podId, _):
      Task { await scheduledJobStore?.refreshJob(jobId) }
      if let podId { Task { await podStore.refreshSession(podId) } }

    case .firewallDenied(let podId, let timestamp, let sni, let src):
      handleFirewallDenied(podId: podId, timestamp: timestamp, sni: sni, src: src, eventId: raw._eventId)
    }
  }

  private func mapFactDeviation(_ dto: FactDeviationRequestResponse) -> FactDeviationItem {
    let replacement = dto.replacement.map {
      FactDeviationReplacement(
        artifactPath: $0.artifactPath,
        command: $0.command,
        proves: $0.proves
      )
    }
    return FactDeviationItem(
      factId: dto.factId,
      action: dto.action,
      reason: dto.reason,
      whyImpossible: dto.whyImpossible,
      decision: dto.decision,
      replacement: replacement
    )
  }

  private func handleAgentActivity(podId: String, event: AgentEventResponse) {
    // Build UI-level AgentEvent
    let eventId = event.eventId ?? nextLocalEventId()
    let uiEvent = mapAgentEvent(event, id: eventId)

    // Buffer events for throttled flush (avoids per-event @Observable mutations)
    pendingGlobalEvents.append(uiEvent)
    pendingSessionEvents.append((podId, uiEvent))
    scheduleFlush()

    // Update card activity with human-readable summary for overview-worthy events only
    if uiEvent.type.isOverviewWorthy {
      podStore.updateActivity(podId, activity: uiEvent.summary)
    }

    // Update pod fields based on event type
    switch event.type {
    case "plan":
      if let summary = event.summary {
        podStore.updatePlan(
          podId,
          plan: SessionPlan(summary: summary, steps: event.steps ?? [])
        )
      }

    case "progress":
      if let current = event.currentPhase, let total = event.totalPhases,
         let desc = event.description {
        podStore.updatePhase(
          podId,
          phase: PhaseProgress(current: current, total: total, description: desc)
        )
      }

    case "error":
      if let msg = event.message {
        podStore.setError(podId, summary: msg)
      }

    case "task_summary":
      if let actualSummary = event.actualSummary {
        let deviations = (event.deviations ?? []).map {
          DeviationItem(step: $0.step, planned: $0.planned, actual: $0.actual, reason: $0.reason)
        }
        podStore.updateTaskSummary(
          podId,
          summary: TaskSummary(
            actualSummary: actualSummary,
            deviations: deviations,
            factEvidence: event.factEvidence,
            factDeviations: (event.factDeviations ?? []).map(mapFactDeviation)
          )
        )
      }

    case "complete":
      if let input = event.totalInputTokens, let output = event.totalOutputTokens,
         let cost = event.costUsd {
        podStore.updateTokens(podId, input: input, output: output, cost: cost)
      }

    default:
      break
    }
  }

  private func handleFirewallDenied(
    podId: String,
    timestamp: String,
    sni: String,
    src: String,
    eventId: Int?
  ) {
    let uiEvent = AgentEvent(
      id: eventId ?? nextLocalEventId(),
      timestamp: PodMapper.parseDate(timestamp),
      type: .firewallDenied,
      summary: "Denied egress: \(sni)",
      detail: "Source: \(src)"
    )
    pendingGlobalEvents.append(uiEvent)
    pendingSessionEvents.append((podId, uiEvent))
    scheduleFlush()
  }

  // MARK: - Throttled flush

  private func scheduleFlush() {
    guard flushTask == nil else { return }
    flushTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(100))
      self?.flushPendingEvents()
      self?.flushTask = nil
    }
  }

  private func flushPendingEvents() {
    guard !pendingGlobalEvents.isEmpty else { return }

    // Batch-apply global events
    recentEvents = Self.appendDeduped(recentEvents, pendingGlobalEvents)
    if recentEvents.count > Self.globalEventCap {
      recentEvents.removeFirst(recentEvents.count - Self.globalEventCap)
    }

    // Batch-apply per-pod events
    for (podId, event) in pendingSessionEvents {
      var buffer = sessionEvents[podId, default: []]
      if !buffer.contains(where: { $0.id == event.id }) {
        buffer.append(event)
      }
      if historicalEventScope[podId] != .full && buffer.count > Self.sessionEventCap {
        buffer.removeFirst(buffer.count - Self.sessionEventCap)
      }
      sessionEvents[podId] = buffer
    }

    pendingGlobalEvents.removeAll()
    pendingSessionEvents.removeAll()
  }

  private func nextLocalEventId() -> Int {
    localEventIdCounter -= 1
    return localEventIdCounter
  }

  public nonisolated static func mergeHistoricalAndLiveEvents(
    historical: [AgentEvent],
    live: [AgentEvent]
  ) -> [AgentEvent] {
    appendDeduped(historical, live)
  }

  public nonisolated static func appendDeduped(
    _ existing: [AgentEvent],
    _ incoming: [AgentEvent]
  ) -> [AgentEvent] {
    var seen = Set(existing.map(\.id))
    var result = existing
    for event in incoming where !seen.contains(event.id) {
      result.append(event)
      seen.insert(event.id)
    }

    // Current daemon events carry positive, monotonically increasing persisted
    // IDs. They are the authoritative order when REST history and live
    // WebSocket batches interleave. Legacy responses use negative local IDs;
    // if any are present, retain deterministic timestamp ordering instead.
    if result.allSatisfy({ $0.id > 0 }) {
      return result.sorted { $0.id < $1.id }
    }
    return result.sorted { lhs, rhs in
      if lhs.timestamp == rhs.timestamp { return lhs.id < rhs.id }
      return lhs.timestamp < rhs.timestamp
    }
  }

  private func mapAgentEvent(_ response: AgentEventResponse, id: Int) -> AgentEvent {
    var type = AgentEventType(rawValue: response.type) ?? .reasoning
    // tool_result events arrive as {type: "tool_use", tool: "tool_result"} from the stream parser
    if type == .toolUse && response.tool == "tool_result" {
      type = .toolResult
    }
    let date = PodMapper.parseDate(response.timestamp)

    let summary: String = {
      switch response.type {
      case "status": return response.message ?? "Status update"
      case "tool_use":
        guard let tool = response.tool else { return "Tool use" }
        let detail = EventStream.toolSummary(tool: tool, input: response.input)
        return detail.map { "\(tool) \($0)" } ?? tool
      case "file_change":
        let action = response.action ?? "changed"
        let path = response.path.map { EventStream.shortenPath($0) } ?? "file"
        return "\(action) \(path)"
      case "escalation": return response.payload?.question ?? "Escalation"
      case "plan": return response.summary ?? "Plan created"
      case "progress": return response.description ?? "Phase progress"
      case "task_summary": return response.actualSummary ?? "Task summary reported"
      case "reasoning": return response.text ?? "Reasoning"
      case "firewall_denied":
        return response.message ?? response.sni.map { "Denied egress: \($0)" } ?? "Denied egress"
      case "error": return response.message ?? "Error"
      case "complete": return "Worker reported a result"
      default: return response.message ?? response.type
      }
    }()

    return AgentEvent(
      id: id,
      timestamp: date,
      type: type,
      summary: summary,
      detail: EventStream.detailForEvent(response),
      toolName: response.tool,
      isFatal: response.fatal ?? false,
      toolInput: type == .toolUse || type == .toolResult ? response.input : nil,
      toolOutput: type == .toolUse || type == .toolResult ? response.output : nil
    )
  }

  /// Resolve the expanded-detail string for a log row.
  ///
  /// Priority: tool/file output, then file diff, then structured payload —
  /// `escalation` events render their full `EscalationPayload`, and `tool_use`
  /// events (including MCP escalation + dynamic action tools) render their
  /// input payload so the agent's question/params are revealed on click.
  /// `tool_result` events keep the output-first path and never fall through
  /// to input rendering.
  private static func detailForEvent(_ response: AgentEventResponse) -> String? {
    if let output = response.output, !output.isEmpty { return output }
    if let diff = response.diff, !diff.isEmpty { return diff }
    if response.type == "firewall_denied" {
      return response.output ?? response.src.map { "Source: \($0)" }
    }
    if response.type == "escalation" {
      return escalationDetail(payload: response.payload)
    }
    if response.type == "tool_use", response.tool != "tool_result" {
      return toolInputDetail(response.input)
    }
    return nil
  }

  // MARK: - Summary helpers

  /// Extract a human-readable detail string from a tool's input parameters.
  private static func toolSummary(tool: String, input: AnyCodable?) -> String? {
    guard let input else { return nil }
    switch tool {
    case "Bash":
      return input["command"]?.stringValue
    case "Read":
      return input["file_path"]?.stringValue.map { shortenPath($0) }
    case "Edit", "MultiEdit":
      return input["file_path"]?.stringValue.map { shortenPath($0) }
    case "Write":
      return input["file_path"]?.stringValue.map { shortenPath($0) }
    case "Grep":
      let pattern = input["pattern"]?.stringValue
      let path = input["path"]?.stringValue.map { shortenPath($0) }
      if let pattern, let path { return "\"\(pattern)\" in \(path)" }
      return pattern.map { "\"\($0)\"" }
    case "Glob":
      return input["pattern"]?.stringValue
    case "ToolSearch":
      return input["query"]?.stringValue
    case "TodoWrite":
      return input["todos"]?.stringValue
    default:
      // Built-in tools above have custom formatting. For everything else —
      // MCP escalation tools (ask_ai, ask_human, report_*, memory_*,
      // validate_in_browser, request_credential, trigger_revalidation) and
      // dynamic action tools registered from the profile's action policy —
      // pick the most useful single field to display inline.
      return genericInputSummary(input)
    }
  }

  /// Extract a one-line inline summary from an unknown tool's input payload.
  /// Tries a priority list of common field names, then falls back to the first
  /// non-empty top-level string value. Nil when nothing usable is present.
  private static func genericInputSummary(_ input: AnyCodable) -> String? {
    let priorityKeys = [
      "question", "description", "summary", "plan", "message",
      "url", "query", "command", "file_path", "path", "name",
      "actionName", "key",
    ]
    let pathKeys: Set<String> = ["file_path", "path"]

    for key in priorityKeys {
      if let value = input[key]?.stringValue, !value.isEmpty {
        return pathKeys.contains(key) ? shortenPath(value) : value
      }
    }
    if let dict = input.asDict {
      for (_, v) in dict.sorted(by: { $0.key < $1.key }) {
        if let s = v.stringValue, !s.isEmpty { return s }
      }
    }
    return nil
  }

  /// Render a tool's full input payload as multi-line key/value text for the
  /// expanded detail bubble. Returns nil for trivial payloads where the inline
  /// summary already shows everything (single short single-line string field).
  private static func toolInputDetail(_ input: AnyCodable?) -> String? {
    guard let input, let dict = input.asDict, !dict.isEmpty else { return nil }
    if dict.count == 1, let only = dict.values.first,
       let s = only.stringValue, !s.contains("\n"), s.count <= 80 {
      return nil
    }
    return prettyPayload(input, indent: 0)
  }

  /// Render an EscalationPayload's non-nil fields as multi-line key/value text.
  private static func escalationDetail(payload: EscalationPayload?) -> String? {
    guard let payload else { return nil }
    var lines: [String] = []

    func appendString(_ key: String, _ value: String?) {
      guard let value, !value.isEmpty else { return }
      if value.contains("\n") {
        lines.append("\(key):")
        for line in value.components(separatedBy: "\n") {
          lines.append("  \(line)")
        }
      } else {
        lines.append("\(key): \(value)")
      }
    }

    func appendList(_ key: String, _ items: [String]?) {
      guard let items, !items.isEmpty else { return }
      lines.append("\(key):")
      for item in items { lines.append("  - \(item)") }
    }

    appendString("question", payload.question)
    appendString("context", payload.context)
    appendString("domain", payload.domain)
    appendList("options", payload.options)
    appendString("description", payload.description)
    appendList("attempted", payload.attempted)
    appendString("needs", payload.needs)
    appendString("actionName", payload.actionName)
    if let params = payload.params, !params.isEmpty {
      lines.append("params:")
      for (k, v) in params.sorted(by: { $0.key < $1.key }) {
        if let s = v.stringValue, !s.contains("\n") {
          lines.append("  \(k): \(s)")
        } else {
          lines.append("  \(k): \(v.displayValue)")
        }
      }
    }

    return lines.isEmpty ? nil : lines.joined(separator: "\n")
  }

  /// Pretty-print an AnyCodable payload as YAML-ish indented text.
  /// String values with newlines are preserved on their own indented lines;
  /// nested dicts/arrays recurse one indent level deeper.
  private static func prettyPayload(_ value: AnyCodable, indent: Int) -> String {
    let pad = String(repeating: "  ", count: indent)
    if let dict = value.asDict {
      return dict.sorted(by: { $0.key < $1.key }).map { key, val in
        if let s = val.stringValue {
          if s.contains("\n") {
            let block = s.components(separatedBy: "\n")
              .map { "\(pad)  \($0)" }
              .joined(separator: "\n")
            return "\(pad)\(key):\n\(block)"
          }
          return "\(pad)\(key): \(s)"
        }
        if val.asDict != nil || val.asArray != nil {
          return "\(pad)\(key):\n\(prettyPayload(val, indent: indent + 1))"
        }
        return "\(pad)\(key): \(val.displayValue)"
      }.joined(separator: "\n")
    }
    if let arr = value.asArray {
      return arr.map { v in
        if v.asDict != nil {
          return "\(pad)-\n\(prettyPayload(v, indent: indent + 1))"
        }
        return "\(pad)- \(v.displayValue)"
      }.joined(separator: "\n")
    }
    return "\(pad)\(value.displayValue)"
  }

  /// Strip /workspace/ prefix and leading ./ from container paths.
  private static func shortenPath(_ path: String) -> String {
    var p = path
    if p.hasPrefix("/workspace/") { p = String(p.dropFirst("/workspace/".count)) }
    if p.hasPrefix("./") { p = String(p.dropFirst(2)) }
    return p
  }

  /// Truncate to max characters, appending ellipsis if needed.
  private static func truncate(_ s: String, max: Int) -> String {
    s.count <= max ? s : String(s.prefix(max)) + "…"
  }

  // MARK: - State change

  private func handleStateChange(_ state: EventSocket.State) {
    switch state {
    case .disconnected: connectionState = "Disconnected"
    case .connecting: connectionState = "Connecting…"
    case .connected: connectionState = "Connected"
    case .reconnecting(let attempt): connectionState = "Reconnecting (\(attempt))…"
    }
  }
}
