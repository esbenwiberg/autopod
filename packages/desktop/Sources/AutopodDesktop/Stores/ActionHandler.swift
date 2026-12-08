import Foundation
import AppKit
import AutopodClient
import AutopodUI

/// Executes pod actions against the daemon API. Approval waits for daemon
/// acceptance because readiness gates may reject the request.
@Observable
@MainActor
public final class ActionHandler {

  public private(set) var pendingAction: String?
  public private(set) var pendingApprovals: Set<String> = []
  private var bulkApprovalPending = false
  public private(set) var lastError: String?
  /// Error from the most recent preview call, or nil on success. Separate
  /// from lastError so the series sheet doesn't pick up unrelated failures.
  public private(set) var lastPreviewError: String?
  /// Error from the most recent create-pod call. Kept separate from lastError
  /// so creation sheets can show submit failures inline.
  public private(set) var lastCreatePodError: String?

  private struct OwnedControl {
    let id: UUID
    let kind: PendingPodControl
    let task: Task<Bool, Never>
  }
  @ObservationIgnored private var controls: [String: OwnedControl] = [:]
  @ObservationIgnored private var deletionWorkflows: [String: OwnedControl] = [:]
  @ObservationIgnored private var cleanupInFlight: Set<String> = []
  @ObservationIgnored private var azureKillInFlight: Set<String> = []
  private var pendingControls: [String: PendingPodControl] = [:]

  public func pendingControl(_ podId: String) -> PendingPodControl? {
    pendingControls[podId]
  }

  private let api: DaemonAPI
  private var pendingForkRequests: [String: ComposableLaunchRequest] = [:]
  private var pendingWorkerRequests: [String: (draft: Data, request: ComposableLaunchRequest)] = [:]
  private let podStore: PodStore
  private let profileStore: ProfileStore

  private let replyContextID = UUID()
  private let replySource: PodStore.Source?
  private let ownership: PodStore.Ownership?
  private let journalRoot: URL?
  private let recoveryActorScope: String?
  private let currentRecoveryActor: @MainActor @Sendable () -> String?

  public init(api: DaemonAPI, podStore: PodStore, profileStore: ProfileStore, journalRoot: URL? = nil,
    recoveryActorScope: String? = nil, currentRecoveryActor: @escaping @MainActor @Sendable () -> String? = { nil }) {
    self.api = api
    self.podStore = podStore
    self.profileStore = profileStore
    self.ownership = podStore.ownership(for: api)
    self.replySource = podStore.ownership(for: api) == nil ? nil : podStore.retainedSource
    self.journalRoot = journalRoot
    self.recoveryActorScope = recoveryActorScope
    self.currentRecoveryActor = currentRecoveryActor
  }

  private var recoveryIsCurrent: Bool {
    podStore.isCurrent(ownership) && currentRecoveryActor() == recoveryActorScope
  }

  private func requireRecoveryActor() throws {
    guard recoveryIsCurrent else { throw DaemonError.unauthorized("The daemon or signed-in operator changed.") }
  }

  private func requireCurrent() throws {
    guard podStore.isCurrent(ownership) else {
      throw DaemonError.networkError("Connection changed. Refresh before continuing.")
    }
  }

  private func parentBundleSelectionIsCurrent(_ selection: ParentBundleSelection) -> Bool {
    podStore.isCurrent(ownership) && podStore.selectedSessionId == selection.parentId
  }

  private func requireParentBundleSelection(_ selection: ParentBundleSelection) throws {
    guard parentBundleSelectionIsCurrent(selection) else {
      throw DaemonError.networkError("Task or connection changed. Reopen the review.")
    }
  }

  private func retainedCleanupOwnerIsCurrent() -> Bool {
    podStore.isCurrent(ownership)
  }

  /// Admission is local authority, not cancellation of already-admitted server work.
  private func perform<T>(_ operation: @MainActor () async throws -> T) async throws -> T {
    try requireCurrent()
    do {
      let result = try await operation()
      try requireCurrent()
      return result
    } catch {
      // A late 404/error belongs to the old owner too; do not normalize it as current.
      try requireCurrent()
      throw error
    }
  }

  /// Build a PodActions struct wired to this handler.
  public var actions: PodActions {
    var result = PodActions(
      approve: { [weak self] id, reason in await self?.approve(id, reason: reason) },
      reject: { [weak self] id, feedback in await self?.reject(id, feedback: feedback) },
      reply: { [weak self] id, message in await self?.reply(id, message: message) },
      decisionReply: decisionReplyActions,
      nudge: { [weak self] id, message in await self?.nudge(id, message: message) },
      pendingControl: { [weak self] id in self?.pendingControl(id) },
      killAndDelete: { [weak self] id in await self?.requestDisposal(id, intent: "delete") },
      kill: { [weak self] id in await self?.requestDisposal(id, intent: "kill") },
      complete: { [weak self] id in await self?.complete(id) },
      pause: { [weak self] id in await self?.pause(id) },
      rework: { [weak self] id in await self?.rework(id) },
      fixManually: { [weak self] id in await self?.fixManually(id) },
      revalidate: { [weak self] id in await self?.revalidate(id) },
      createPod: { [weak self] profile, task, model, pod, executionTarget, base, branchPrefix, pimGroups, sidecars, refRepos, brief in
        await self?.createPod(
          profileName: profile, task: task, model: model,
          pod: pod,
          executionTarget: executionTarget,
          baseBranch: base, branchPrefix: branchPrefix,
          pimGroups: pimGroups,
          requireSidecars: sidecars,
          referenceRepos: refRepos,
          briefMetadata: brief
        )
      },
      promote: { [weak self] id, target, instructions, skipAgent in
        await self?.promoteSession(
          id,
          targetOutput: target,
          instructions: instructions,
          skipAgent: skipAgent
        )
      },
      approveAll: { [weak self] in await self?.approveAllValidated() },
      killAllFailed: { [weak self] in await self?.killAllFailed() },
      extendAttempts: { [weak self] id, count in await self?.extendAttempts(id, additionalAttempts: count) },
      extendPrAttempts: { [weak self] id, count in await self?.extendPrAttempts(id, additionalAttempts: count) },
      fork: { [weak self] id in await self?.forkSession(id) },
      unarchive: { [weak self] id in await self?.restoreFleetVisibility(id) },
      delete: { [weak self] id in await self?.requestDisposal(id, intent: "delete") },
      deleteSeries: { [weak self] id in await self?.deleteSeries(id) },
      openLiveApp: { [weak self] id in await self?.openLiveApp(id) },
      interruptValidation: { [weak self] id in await self?.interruptValidation(id) },
      setSkipValidation: { [weak self] id, skip in await self?.setSkipValidation(id, skip: skip) },
      addValidationOverride: { [weak self] id, fid, desc, action, reason, guidance in
        await self?.addValidationOverride(id, findingId: fid, description: desc, action: action, reason: reason, guidance: guidance)
      },
      forceApprove: { [weak self] id, reason in await self?.forceApprove(id, reason: reason) },
      approveFactWaiver: { [weak self] id, factId, reason in
        await self?.approveFactWaiver(id, factId: factId, reason: reason)
      },
      spawnFix: { [weak self] id, message in await self?.spawnFixSession(id, userMessage: message) ?? nil },
      retryCreatePr: { [weak self] id in await self?.retryCreatePr(id) },
      retryDraftScope: api.baseURL.absoluteString,
      loadGoal: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        do { return try await self.perform { try await self.api.getGoal(id) } }
        catch DaemonError.notFound { return nil }
      },
      controlGoal: { [weak self] id, request in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.controlGoal(id, body: request) }
      },
      loadValidationRecovery: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.getValidationRecovery(id) }
      },
      requestValidationRecovery: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        try await self.perform { try await self.api.requestValidationRecovery(id, input: input) }
        try await self.perform { await self.podStore.refreshSession(id) }
      },
      loadRetryState: { [weak self] id, stage in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.getRetryState(id, stage: stage) }
      },
      authorizeRetry: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.authorizeRetry(id, request: input) }
      },
      reworkRetry: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        try await self.perform { try await self.api.triggerValidation(id) }
        try await self.perform { await self.podStore.refreshSession(id) }
      },
      resumeRetry: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        _ = try await self.perform { try await self.api.resumePod(id) }
        try await self.perform { await self.podStore.refreshSession(id) }
      },
      resume: { [weak self] id in await self?.resume(id) },
      recoverWorktree: { [weak self] id in await self?.recoverWorktree(id) ?? nil },
      forceComplete: { [weak self] id, reason in await self?.forceComplete(id, reason: reason) },
      kick: { [weak self] id, reason in await self?.kick(id, reason: reason) },
      previewSeriesFolder: { [weak self] path in
        await self?.previewSeriesFolder(path: path) ?? nil
      },
      previewSeriesOnBranch: { [weak self] profile, branch, path in
        await self?.previewSeriesOnBranch(profileName: profile, branch: branch, path: path) ?? nil
      },
      previewBriefFolder: { [weak self] path in
        await self?.previewBriefFolder(path: path) ?? nil
      },
      previewBriefOnBranch: { [weak self] profile, branch, path in
        await self?.previewBriefOnBranch(sourcePodId: profile, branch: branch, path: path) ?? nil
      },
      lastPreviewError: { [weak self] in self?.lastPreviewError },
      lastCreatePodError: { [weak self] in self?.lastCreatePodError },
      createSeries: { [weak self] request in
        await self?.createSeries(request) ?? nil
      },
      launchWorker: { [weak self] podId, task, brief, sidecars in
        await self?.launchWorker(podId, task: task, brief: brief, sidecars: sidecars)
      },
      syncWorkspaceBranch: { [weak self] id in
        await self?.syncWorkspaceBranch(id) ?? nil
      },
      updateFromBase: { [weak self] id in
        await self?.updateFromBase(id) ?? nil
      }
    )
    result.frozenDependencyAuditConnectionID = replyContextID
    result.loadFrozenDependencyAuditEnabled = { [weak self] id in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform { try await self.api.getFrozenDependencyAuditEnabled(id) }
    }
    result.savedWorkDraft = SavedWorkDraftActions(
      scope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      isCurrent: { [weak self] in
        guard let self else { return false }; return self.podStore.isCurrent(self.ownership)
      }, inspect: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.inspectSavedWorkDraft(id) }
      }, prepare: { [weak self] id, request in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.prepareSavedWorkDraft(id, body: request) }
      }, confirm: { [weak self] id, request in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.confirmSavedWorkDraft(id, body: request) }
      }, observe: { [weak self] id, requestId in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.observeSavedWorkDraft(id, requestId: requestId) }
      })
    result.savedWorkDraft.cancel = { [weak self] id, request in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform { try await self.api.cancelSavedWorkDraft(id, body: request) }
    }
    result.savedWorkDraft.cancelPreparation = { [weak self] id, request in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform { try await self.api.cancelSavedWorkDraftPreparation(id, body: request) }
    }
    result.recoverableWork = RecoverableWorkActions(scope: replyContextID.uuidString,
      isCurrent: { [weak self] in self?.recoveryIsCurrent == true },
      discover: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        try self.requireRecoveryActor()
        return try await self.perform { try await self.api.discoverRecoverableWork(id, actorScope: self.recoveryActorScope) }
      }, prepare: { [weak self] id, request in
        guard let self else { throw URLError(.notConnectedToInternet) }
        try self.requireRecoveryActor()
        return try await self.perform { try await self.api.prepareRecoverableWork(id, body: request, actorScope: self.recoveryActorScope) }
      }, download: { [weak self] id, receipt in
        guard let self else { throw URLError(.notConnectedToInternet) }
        try self.requireRecoveryActor()
        return try await self.perform { try await self.api.downloadRecoverableWork(id, receipt: receipt, actorScope: self.recoveryActorScope) }
      })
    if let actor = recoveryActorScope, let connection = replySource?.connectionID {
      result.recoverableWork.newTask = IndependentRecoveryActions(
        journalScope: "\(connection.uuidString):\(actor):\(api.baseURL.absoluteString)",
        journalDirectory: journalRoot?.appendingPathComponent("independent-recovery-v1", isDirectory: true),
        review: { [weak self] id, draft in
          guard let self else { throw URLError(.notConnectedToInternet) }
          try self.requireRecoveryActor()
          return try await self.perform { try await self.api.reviewIndependentRecovery(id, draft: draft, actorScope: actor) }
        }, confirm: { [weak self] id, decision in
          guard let self else { throw URLError(.notConnectedToInternet) }
          return try await self.perform {
            try await self.api.confirmIndependentRecovery(id, decision: decision, actorScope: actor, beforeSend: self.requireRecoveryActor)
          }
        }, observe: { [weak self] id, decision in
          guard let self else { throw URLError(.notConnectedToInternet) }
          try self.requireRecoveryActor()
          return try await self.perform { try await self.api.observeIndependentRecovery(id, decision: decision, actorScope: actor) }
        })
    }
    result.recoveryFork = RecoveryForkActions(scope: replyContextID.uuidString,
      draftScope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("recovery-fork", isDirectory: true),
      isCurrent: { [weak self] in
        guard let self else { return false }; return self.podStore.isCurrent(self.ownership)
      }, inspect: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.inspectRecoveryFork(id) }
      }, preview: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.previewRecoveryFork(id, input: input) }
      }, create: { [weak self] id, request in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.createRecoveryFork(id, body: request) }
      }, observe: { [weak self] id, requestId in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.getRecoveryFork(id, requestId: requestId) }
      }, openPod: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        let response = try await self.perform { try await self.api.getPod(id) }
        self.podStore.upsertSession(PodMapper.map(response)); self.podStore.selectedSessionId = id
      })
    result.recoveryFork.preparationAvailable = true
    result.recoveryFork.prepare = { [weak self] id, request in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform { try await self.api.prepareRecoveryHandoff(id, body: request) }
    }
    result.recoveryFork.prepared = { [weak self] id in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform { try await self.api.getPreparedRecoveryHandoff(id) }
    }
    result.fileRecovery = FileRecoveryActions(scope: replyContextID.uuidString,
      isCurrent: { [weak self] in
        guard let self else { return false }; return self.podStore.isCurrent(self.ownership)
      }, load: { [weak self] id, includeOriginal in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.getRecoveryFiles(id, includeOriginal: includeOriginal) }
      }, read: { [weak self] id, selection in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.readRecoveryFile(id, selection: selection) }
      })
    result.sandboxRecovery = SandboxRecoveryActions(scope: replyContextID.uuidString,
      draftScope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("sandbox-recovery", isDirectory: true),
      isCurrent: { [weak self] in
        guard let self else { return false }
        return self.podStore.isCurrent(self.ownership)
      }, load: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        let state = try await self.perform { try await self.api.getSandboxRecovery(id) }
        if state.podArchived == true { await self.podStore.refreshSession(id) }
        return state
      },
      submit: { [weak self] id, request in
        guard let self else { throw URLError(.notConnectedToInternet) }
        let result = try await self.perform { try await self.api.recoverSandbox(id, body: request) }
        if result.podDeleted { self.podStore.removeSession(id) }
        else if result.podArchived == true { await self.podStore.refreshSession(id) }
        return result
      })
    result.repair = PodRepairActions(scope: replyContextID.uuidString, submit: { [weak self] id, kind, message in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      return try await self.submitRepair(id, kind: kind, message: message)
    }, inspect: { [weak self] id in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      let source = try await self.perform { try await self.api.getPod(id) }
      let pods = try await self.perform { try await self.api.listPods() }
      let mapped = pods.map { PodMapper.map($0) }
      self.podStore.upsertSession(PodMapper.map(source))
      for pod in mapped where pod.linkedSessionId == id || pod.id == source.fixPodId { self.podStore.upsertSession(pod) }
      return PodRepairObservation(source: PodMapper.map(source), related: mapped.filter {
        $0.linkedSessionId == id || $0.id == source.fixPodId || (source.seriesId != nil && $0.seriesId == source.seriesId)
      })
    })
    result.repair.inspectInfrastructure = { [weak self] id in
      guard let self else { throw DaemonError.networkError("Connection unavailable") }
      return try await self.perform { try await self.api.getRepairRetainedContext(id) }
    }
    result.repair.loadReworkEligibility = { [weak self] id in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      return try await self.perform { try await self.api.getReworkEligibility(id) }
    }
    result.repair.submitRework = { [weak self] id, input in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      return try await self.perform { try await self.api.requestRework(id, input: input) }
    }
    result.repair.inspectRework = { [weak self] id, key in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      return try await self.perform { try await self.api.getReworkRequest(id, requestKey: key) }
    }
    result.stalledWorkerRecovery = StalledWorkerRecoveryActions(
      scope: replyContextID.uuidString,
      draftScope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("stalled-worker-recovery", isDirectory: true),
      isCurrent: { [weak self] in
        guard let self else { return false }
        return self.podStore.isCurrent(self.ownership)
      }, load: { [weak self] id in
        guard let self else { throw DaemonError.networkError("Connection unavailable") }
        return try await self.perform { try await self.api.inspectStalledWorkerRecovery(id) }
      }, submit: { [weak self] id, input in
        guard let self else { throw DaemonError.networkError("Connection unavailable") }
        return try await self.perform { try await self.api.recoverStalledWorker(id, input: input) }
      })
    result.retainedFinalization = RetainedFinalizationActions(
      scope: replyContextID.uuidString,
      draftScope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("retained-finalization", isDirectory: true),
      load: { [weak self] id in
        guard let self else { throw DaemonError.networkError("Connection is unavailable") }
        return try await self.perform { try await self.api.inspectRetainedFinalization(id) }
      }, submit: { [weak self] id, input in
        guard let self else { throw DaemonError.networkError("Connection is unavailable") }
        // Only daemon events/observations change local status; pending is not success.
        return try await self.perform { try await self.api.finalizeRetained(id, input: input) }
      })
    result.retainedCleanup = RetainedCleanupActions(
      scope: replyContextID.uuidString,
      connection: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("retained-cleanup-v1", isDirectory: true),
      isCurrent: { [weak self] in self.map { $0.podStore.isCurrent($0.ownership) } ?? false },
      inspect: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.inspectRetainedCleanup(id) }
      }, observe: { [weak self] id, requestId in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.observeRetainedCleanup(id, requestId: requestId) }
      }, submit: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        try self.requireCurrent()
        guard self.cleanupInFlight.insert(id).inserted else {
          throw DaemonError.badRequest("Cleanup is already in flight for this pod. Observe the saved request.")
        }
        defer { self.cleanupInFlight.remove(id) }
        return try await self.perform {
          try await self.api.submitRetainedCleanup(id, input: input, isCurrent: { [weak self] in
            await self?.retainedCleanupOwnerIsCurrent() == true
          })
        }
      }, confirmDeleted: { [weak self] receipt in
        guard let self, self.podStore.isCurrent(self.ownership), receipt.state == .deleted else { return }
        self.podStore.removeSession(receipt.podId)
      })
    result.validationHeldDocker.scope = replyContextID.uuidString
    result.validationHeldDocker.connection = "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)"
    result.validationHeldDocker.journalDirectory = journalRoot?.appendingPathComponent("validation-held-docker-v1", isDirectory: true)
    result.validationHeldDocker.isCurrent = { [weak self] in self.map { $0.podStore.isCurrent($0.ownership) } ?? false }
    result.validationHeldDocker.inspect = { [weak self] id, key in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform { try await self.api.inspectValidationHeldDocker(id, key: key) }
    }
    result.validationHeldDocker.submit = { [weak self] id, input in
      guard let self else { throw URLError(.notConnectedToInternet) }
      try self.requireCurrent()
      return try await self.perform { try await self.api.stopValidationHeldDocker(id, input: input,
        isCurrent: { [weak self] in await self?.retainedCleanupOwnerIsCurrent() == true }) }
    }
    result.repairContinuation = RepairContinuationActions(
      scope: replyContextID.uuidString,
      draftScope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("repair-continuation-v1", isDirectory: true),
      isCurrent: { [weak self] in
        guard let self else { return false }
        return self.podStore.isCurrent(self.ownership)
      }, load: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.inspectRepairContinuation(id) }
      }, preview: { [weak self] id, head, profile in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.previewRepairContinuation(id, sourceHead: head, profileId: profile) }
      }, submit: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.authorizeRepairContinuation(id, input: input) }
      }, observe: { [weak self] id, requestId in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.observeRepairContinuation(id, requestId: requestId) }
      })
    result.repairContinuation.context = { [weak self] id in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform {
        var details = RepairContinuationContext()
        do { details.retained = try await self.api.getRepairRetainedContext(id) }
        catch { details.unavailable.append("Original report/preservation observation unavailable: \(error.localizedDescription)") }
        try self.requireCurrent()
        do { details.budget = try await self.api.getTaskExecution(id) }
        catch { details.unavailable.append("Cumulative budget unavailable: \(error.localizedDescription)") }
        try self.requireCurrent()
        for stage in ["worker", "sandbox_startup", "validation"] {
          do { details.retries.append(try await self.api.getRetryState(id, stage: stage)) }
          catch { details.unavailable.append("\(stage) retry accounting unavailable: \(error.localizedDescription)") }
          try self.requireCurrent()
        }
        return details
      }
    }
    result.memoryChecks = MemoryChecksActions(scope: replyContextID.uuidString,
      draftScope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("memory-checks", isDirectory: true),
      isCurrent: { [weak self] in self.map { $0.podStore.isCurrent($0.ownership) } ?? false },
      load: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.inspectMemoryChecks(id) }
      }, preview: { [weak self] id, profile in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.previewMemoryChecks(id, profileId: profile) }
      }, submit: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.submitMemoryChecks(id, input: input) }
      })
    result.retainedChecks = RetainedChecksActions(scope: replyContextID.uuidString,
      draftScope: "\(replySource?.connectionID?.uuidString ?? "direct"):\(api.baseURL.absoluteString)",
      journalDirectory: journalRoot?.appendingPathComponent("retained-checks", isDirectory: true),
      isCurrent: { [weak self] in self.map { $0.podStore.isCurrent($0.ownership) } ?? false },
      preview: { [weak self] id in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.previewRetainedChecks(id) }
      }, submit: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.runRetainedChecks(id, decision: input) }
      }, observe: { [weak self] id, input in
        guard let self else { throw URLError(.notConnectedToInternet) }
        return try await self.perform { try await self.api.observeRetainedChecks(id, decision: input) }
      })
    result.taskBudget = TaskBudgetActions(scope: replyContextID.uuidString, load: { [weak self] id in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      return try await self.perform { try await self.api.getTaskExecution(id) }
    }, raise: { [weak self] id, input in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      return try await self.perform { try await self.api.raiseTaskBudget(id, request: input) }
    }, approvePause: { [weak self] id in
      guard let self else { throw DaemonError.networkError("Connection is unavailable") }
      let result = try await self.perform { try await self.api.continueBudget(id) }
      try? await self.perform { await self.podStore.refreshSession(id) }
      return result
    })
    result.reviewerBudget = ReviewerBudgetActions(scope: replyContextID, load: { [weak self] id in
      guard let self else { throw CancellationError() }
      return try await self.perform { try await self.api.getReviewerBudget(id) }
    }, increase: { [weak self] id, input in
      guard let self else { throw CancellationError() }
      return try await self.perform {
        try await self.api.increaseReviewerBudget(id, decision: input, beforeSend: {
          try self.requireCurrent()
          guard self.podStore.selectedSessionId == id else {
            throw DaemonError.badRequest("The selected pod changed. Reopen Validation to confirm again.")
          }
        })
      }
    })
    result.loadFindingsContent = { [weak self] id, findings, path in
      guard let self else { throw DaemonError.badRequest("Connection unavailable") }
      return try await self.perform {
        try await self.api.getFindingsFileContent(id, findings: findings, path: path)
      }
    }
    result.acceptFindings = { [weak self] id, findings in
      guard let self else { throw DaemonError.badRequest("Connection unavailable") }
      try await self.perform { try await self.api.acceptFindings(id, findings: findings) }
      try await self.perform { await self.podStore.refreshSession(id) }
    }
    result.closeFailure = { [weak self] id, revision in
      guard let self else { throw DaemonError.badRequest("Connection unavailable") }
      do {
        try await self.perform { try await self.api.closeFailure(id, expectedUpdatedAt: revision) }
      } catch {
        // Observe the latest row before offering another manual request; never replay a write.
        try? await self.perform { await self.podStore.refreshSession(id) }
        throw error
      }
      try await self.perform { await self.podStore.refreshSession(id) }
    }
    result.approvalPending = { [weak self] id in self?.pendingApprovals.contains(id) == true }
    result.parentFamilyConnectionID = replyContextID
    result.loadParentFamily = { [weak self] id in
      guard let self else { throw URLError(.notConnectedToInternet) }
      return try await self.perform { try await self.api.getParentManagedFamily(id) }
    }
    result.parentBundle = ParentBundleActions(
      isCurrent: { [weak self] selection in self?.parentBundleSelectionIsCurrent(selection) ?? false },
      preview: { [weak self] selection, check in
        guard let self else { throw CancellationError() }
        return try await self.perform {
          try self.requireParentBundleSelection(selection)
          try check()
          return try await self.api.previewParentBundle(selection) { [weak self] in
            guard let self else { throw CancellationError() }
            try self.requireParentBundleSelection(selection)
            try check()
          }
        }
      },
      approve: { [weak self] selection, review, check in
        guard let self else { throw CancellationError() }
        return try await self.perform {
          try self.requireParentBundleSelection(selection)
          try check()
          return try await self.api.approveParentBundle(selection, review: review) { [weak self] in
            guard let self else { throw CancellationError() }
            try self.requireParentBundleSelection(selection)
            try check()
          }
        }
      },
      download: { [weak self] selection, approval, check in
        guard let self else { throw CancellationError() }
        return try await self.perform {
          try self.requireParentBundleSelection(selection)
          try check()
          return try await self.api.downloadParentBundle(selection, approval: approval) { [weak self] in
            guard let self else { throw CancellationError() }
            try self.requireParentBundleSelection(selection)
            try check()
          }
        }
      }
    )
    result.observeDisposal = { [weak self] id, key in await self?.observeDisposal(id, requestKey: key) }
    return result
  }

  public func submitRepair(_ id: String, kind: PodRepairKind, message: String?) async throws -> PodRepairReceipt {
    pendingAction = "repair-\(kind.rawValue)-\(id)"
    defer { pendingAction = nil }
    switch kind {
    case .manual:
      let workspace = try await perform { try await api.fixManually(id) }
      podStore.upsertSession(PodMapper.map(workspace))
      return PodRepairReceipt(message: "Linked workspace admitted. Follow its observed state as it provisions.", podID: workspace.id)
    case .rework:
      guard message == nil else { throw DaemonError.badRequest("Use the versioned Rework handoff to retain continuation guidance.") }
      try await perform { try await api.triggerValidation(id) }
      return PodRepairReceipt(message: "Request accepted. Waiting for the pod’s observed execution state.")
    case .revalidate:
      _ = try await perform { try await api.revalidateSession(id) }
      return PodRepairReceipt(message: "Validation request accepted. Follow the pod’s observed validation state.")
    case .resume:
      _ = try await perform { try await api.resumePod(id) }
      return PodRepairReceipt(message: "Recovery request accepted. Follow observed delivery and validation state.")
    case .prFix:
      let response = try await perform { try await api.spawnFixSession(id, userMessage: message) }
      guard response.ok else {
        throw DaemonError.badRequest(response.reason == "parent_terminal" ? "This parent is terminal and cannot accept fix feedback. Your message is retained." : "PR repair was rejected: \(response.reason ?? "no reason supplied"). Your message is retained.")
      }
      return PodRepairReceipt(message: "PR feedback accepted. The daemon may create or reuse a fix pod; later events identify it.", podID: response.fixPodId, unreadFeedback: response.queueLength)
    }
  }

  // MARK: - Actions

  public func approve(_ podId: String, reason: String? = nil) async {
    guard pendingApprovals.insert(podId).inserted else { return }
    let marker = "approve-\(podId)"
    pendingAction = marker
    defer {
      pendingApprovals.remove(podId)
      if pendingAction == marker { pendingAction = nil }
    }
    do {
      try await perform { try await api.approvePod(podId, reason: reason) }
      // Status is updated by the daemon event after readiness gates accept the approval.
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func reject(_ podId: String, feedback: String?) async {
    pendingAction = "reject-\(podId)"
    do {
      try await perform { try await api.rejectPod(podId, feedback: feedback) }
      // Status will be updated via WebSocket event
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func reply(_ podId: String, message: String) async {
    pendingAction = "reply-\(podId)"
    do {
      try await perform { try await api.sendMessage(podId, message: message) }
      // A reply may leave another decision pending or advance into validation.
      // Keep the observed state until the daemon confirms its actual disposition.
      try await perform { await podStore.refreshSession(podId) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func nudge(_ podId: String, message: String) async {
    pendingAction = "nudge-\(podId)"
    do {
      try await perform { try await api.nudgeSession(podId, message: message) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func kill(_ podId: String) async {
    guard permitsOrdinaryDestruction(podId) else { return }
    _ = await controlTask(podId, kind: .kill)?.value
  }

  private var disposalKeys: [String: String] = [:]
  public func requestDisposal(_ podId: String, intent: String) async {
    do {
      try requireCurrent()
      let pod = try await perform { try await api.getPod(podId) }
      if intent == "kill" && pod.executionTarget == "sandbox" {
        do {
          guard pod.id == podId else { throw DaemonError.badRequest("Use the exact full pod ID.") }
          try await confirmAzureKill(podId, generation: pod.lifecycleGeneration)
        } catch {
          lastError = "Azure Kill preview unavailable for \(podId). \(error.localizedDescription)"
        }
        return
      }
      if let existing = pod.operatorDisposal, existing.intent == intent || existing.intent == "delete" {
        podStore.recordOperatorDisposal(existing)
        await podStore.refreshSession(podId)
        lastError = "\(existing.intent.capitalized) already accepted for \(podId): \(existing.state). Read History/Recovery. Request \(existing.requestKey)."
        return
      }
      guard let generation = pod.lifecycleGeneration else {
        lastError = "Daemon does not provide exact disposal generation. Upgrade daemon; no action sent."
        return
      }
      let binding = "\(podId):\(pod.lifecycleGeneration ?? 0):\(intent)"
      let key = disposalKeys[binding] ?? UUID().uuidString
      disposalKeys[binding] = key
      let receipt = try await perform { try await api.requestOperatorDisposal(podId, generation: generation, intent: intent, requestKey: key) }
      podStore.recordOperatorDisposal(receipt)
      await podStore.refreshSession(podId)
      if receipt.cleanupBlocker == "sandbox_unsupported" {
        lastError = "\(intent.capitalized) recorded for \(podId); no Azure cleanup started. Retrying won’t release it. Open History/Recovery to check whether Free storage is available. Request \(key)."
      } else if receipt.state == "cleanup_pending" {
        lastError = "\(intent.capitalized) accepted for \(podId). Cleanup pending; physical completion is unconfirmed. Read History/Recovery. Request \(key)."
      }
    } catch {
      lastError = "Disposal reply unknown or rejected for \(podId): \(error.localizedDescription). Read History/Recovery before retrying; retain the same request key."
    }
  }

  private func confirmAzureKill(_ podId: String, generation: Int?) async throws {
    guard azureKillInFlight.insert(podId).inserted else { return }
    defer { azureKillInFlight.remove(podId) }
    let preview = try await perform { try await api.previewAzureSandboxKill(podId) }
    guard preview.intent == "azure-sandbox-kill", preview.podId == podId,
      preview.generation == generation, !preview.scope.isEmpty, !preview.sandboxIds.isEmpty,
      UUID(uuidString: preview.previewToken) != nil
    else { throw DaemonError.badRequest("The daemon did not return an exact Azure Kill preview.") }
    guard let window = NSApp.keyWindow, window.attachedSheet == nil else {
      throw DaemonError.badRequest("Open the pod in a window to confirm Azure Kill.")
    }
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = "Delete Azure sandboxes for \(podId)?"
    alert.informativeText = "Files and reports stored only in these sandboxes will be permanently lost. Pod history, host checkouts, stored artifacts, pushed branches, and PRs will be retained."
    let details = NSScrollView(frame: NSRect(x: 0, y: 0, width: 420, height: 145))
    details.hasVerticalScroller = true
    let selection = NSTextView(frame: details.bounds)
    selection.isEditable = false
    selection.isVerticallyResizable = true
    selection.textContainer?.widthTracksTextView = true
    selection.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
    selection.autoresizingMask = [.width]
    selection.string = """
      Generation \(preview.generation)
      Azure namespace \(preview.scope)
      Sandbox IDs
      \(preview.sandboxIds.joined(separator: "\n"))
      """
    details.documentView = selection
    alert.accessoryView = details
    let cancel = alert.addButton(withTitle: "Cancel")
    cancel.keyEquivalent = "\r"
    let confirm = alert.addButton(withTitle: "Acknowledge loss and delete sandboxes")
    confirm.keyEquivalent = ""
    confirm.hasDestructiveAction = true
    let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
      alert.beginSheetModal(for: window) { continuation.resume(returning: $0) }
    }
    guard response == .alertSecondButtonReturn else { return }
    let key = UUID().uuidString
    do {
      let receipt = try await perform {
        try await api.requestOperatorDisposal(podId, generation: preview.generation,
          intent: preview.intent, requestKey: key, previewToken: preview.previewToken,
          beforeSend: { try self.requireCurrent() })
      }
      guard receipt.contract == "azure-sandbox-kill-v1", receipt.intent == preview.intent,
        receipt.podId == podId, receipt.generation == preview.generation, receipt.requestKey == key
      else { throw DaemonError.badRequest("The daemon did not confirm the exact Azure Kill receipt.") }
      podStore.recordOperatorDisposal(receipt)
      await podStore.refreshSession(podId)
    } catch {
      lastError = "Azure Kill reply unknown or rejected for \(podId). Request \(key). Read History/Recovery. \(error.localizedDescription)"
    }
  }

  private func observeDisposal(_ podId: String, requestKey: String) async {
    do {
      let receipt = try await perform { try await api.observeOperatorDisposal(podId, requestKey: requestKey) }
      guard receipt.podId == podId, receipt.requestKey == requestKey else { return }
      if podStore.pods.first(where: { $0.id == podId })?.operatorDisposal?.requestKey == requestKey {
        podStore.recordOperatorDisposal(receipt)
      }
      await podStore.refreshSession(podId)
    } catch {
      lastError = error.localizedDescription
    }
  }

  private func permitsOrdinaryDestruction(_ podId: String) -> Bool {
    let pod = podStore.pods.first(where: { $0.id == podId })
    guard pod?.usesRetainedDockerControls != true && pod?.usesValidationHeldDockerControls != true else {
      lastError = "Open Recovery to inspect Stop and retain or Delete & free resources. Do not use ordinary Kill or Delete for this pod."
      return false
    }
    return true
  }

  /// Admission is synchronous on MainActor. Caller cancellation does not cancel
  /// an unstructured task that other callers are also awaiting.
  private func controlTask(_ podId: String, kind: PendingPodControl) -> Task<Bool, Never>? {
    do { try requireCurrent() } catch { lastError = error.localizedDescription; return nil }
    if let workflow = deletionWorkflows[podId] {
      return kind == .kill ? workflow.task : nil
    }
    if let current = controls[podId] {
      return current.kind == kind ? current.task : nil
    }
    let id = UUID()
    let marker = "\(kind == .pause ? "pause" : "kill")-\(podId)"
    pendingAction = marker
    pendingControls[podId] = kind
    let task = Task { @MainActor in
      defer {
        if self.controls[podId]?.id == id {
          self.controls.removeValue(forKey: podId)
          if self.deletionWorkflows[podId] == nil {
            self.pendingControls.removeValue(forKey: podId)
          }
          if self.pendingAction == marker { self.pendingAction = nil }
        }
      }
      do {
        if kind == .pause { try await self.perform { try await self.api.pauseSession(podId) } }
        else { try await self.perform { try await self.api.killPod(podId) } }
        try await self.perform { await self.podStore.refreshSession(podId) }
        return true // POST acknowledgement only; refresh may fail or observe another state.
      } catch {
        self.lastError = error.localizedDescription
        return false
      }
    }
    controls[podId] = OwnedControl(id: id, kind: kind, task: task)
    return task
  }

  public func killAndDelete(_ podId: String) async {
    do { try requireCurrent() } catch { lastError = error.localizedDescription; return }
    if let current = deletionWorkflows[podId] {
      _ = await current.task.value
      return
    }
    guard permitsOrdinaryDestruction(podId) else { return }
    // Admit/join Kill before publishing the combined workflow, avoiding self-join.
    guard let kill = controlTask(podId, kind: .kill) else { return }
    let id = UUID()
    let task = Task { @MainActor in
      defer {
        if self.deletionWorkflows[podId]?.id == id {
          self.deletionWorkflows.removeValue(forKey: podId)
          self.pendingControls.removeValue(forKey: podId)
        }
      }
      guard await kill.value, self.permitsOrdinaryDestruction(podId) else { return false }
      await self.deletePodRaw(podId)
      return true
    }
    deletionWorkflows[podId] = OwnedControl(id: id, kind: .killAndDelete, task: task)
    pendingControls[podId] = .killAndDelete
    _ = await task.value
  }

  public func complete(_ podId: String) async {
    pendingAction = "complete-\(podId)"
    do {
      try await perform { try await api.completeSession(podId) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func pause(_ podId: String) async {
    _ = await controlTask(podId, kind: .pause)?.value
  }

  public func rework(_ podId: String) async {
    pendingAction = "rework-\(podId)"
    do {
      try await perform { try await api.triggerValidation(podId) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func fixManually(_ podId: String) async -> String? {
    pendingAction = "fix-\(podId)"
    do {
      let workspace = try await perform { try await api.fixManually(podId) }
      let pod = PodMapper.map(workspace)
      podStore.upsertSession(pod)
      pendingAction = nil
      return workspace.id
    } catch {
      lastError = error.localizedDescription
      pendingAction = nil
      return nil
    }
  }

  public func revalidate(_ podId: String) async {
    pendingAction = "revalidate-\(podId)"
    do {
      _ = try await perform { try await api.revalidateSession(podId) }
      // Status will be updated via WebSocket event
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func extendAttempts(_ podId: String, additionalAttempts: Int) async {
    pendingAction = "extend-\(podId)"
    do {
      try await perform { try await api.extendAttempts(podId, additionalAttempts: additionalAttempts) }
      // Status will be updated via WebSocket when the checks-only retry begins.
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func extendPrAttempts(_ podId: String, additionalAttempts: Int) async {
    pendingAction = "extend-pr-\(podId)"
    do {
      try await perform { try await api.extendPrAttempts(podId, additionalAttempts: additionalAttempts) }
      // Status will be updated via WebSocket event (back to merge_pending)
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  @discardableResult
  public func spawnFixSession(_ podId: String, userMessage: String? = nil) async -> SpawnFixResponse? {
    pendingAction = "spawn-fix-\(podId)"
    defer { pendingAction = nil }
    do {
      let response = try await perform { try await api.spawnFixSession(podId, userMessage: userMessage) }
      // Fix pod will appear via WebSocket pod.created event
      return response
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  public func retryCreatePr(_ podId: String) async {
    pendingAction = "retry-pr-\(podId)"
    do {
      try await perform { try await api.retryCreatePr(podId) }
      try await perform { await podStore.refreshSession(podId) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func resume(_ podId: String) async {
    pendingAction = "resume-\(podId)"
    do {
      _ = try await perform { try await api.resumePod(podId) }
      // Resume can flip the pod back to validated (Path 1) or kick off a fresh
      // validation (Path 2). Either way the WebSocket will stream the eventual
      // status — but pull a fresh snapshot now so the UI doesn't sit on `failed`.
      try await perform { await podStore.refreshSession(podId) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func recoverWorktree(_ podId: String) async -> RecoverWorktreeResponse? {
    pendingAction = "recover-worktree-\(podId)"
    defer { pendingAction = nil }
    do {
      let result = try await perform { try await api.recoverWorktree(podId) }
      // The daemon clears `worktreeCompromised` on success, so refresh now to
      // re-enable Resume/Rework. On failure the flag stays set; the surfaced
      // message tells the operator what to do next.
      try await perform { await podStore.refreshSession(podId) }
      if !result.recovered {
        lastError = "Recovery failed: \(result.message)"
      }
      return result
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  public func forceComplete(_ podId: String, reason: String?) async {
    pendingAction = "force-complete-\(podId)"
    do {
      let trimmed = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
      try await perform { try await api.forceComplete(podId, reason: (trimmed?.isEmpty ?? true) ? nil : trimmed) }
      try await perform { await podStore.refreshSession(podId) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func kick(_ podId: String, reason: String?) async {
    pendingAction = "kick-\(podId)"
    do {
      let trimmed = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
      _ = try await perform { try await api.kickPod(podId, reason: (trimmed?.isEmpty ?? true) ? nil : trimmed) }
      // Kick may flip a queued pod back into the active queue (status unchanged)
      // or transition a running pod to failed. Either way refresh now so the
      // UI doesn't sit on the old state until the next WebSocket tick.
      try await perform { await podStore.refreshSession(podId) }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func createPod(
    profileName: String, task: String, model: String?,
    pod: PodConfigRequest?,
    executionTarget: String? = nil,
    baseBranch: String?, branchPrefix: String? = nil,
    pimGroups: [PimGroupRequest]? = nil,
    requireSidecars: [String]? = nil,
    referenceRepos: [ReferenceRepoRequest]? = nil,
    briefMetadata: BriefPodMetadata? = nil
  ) async -> String? {
    let profileTarget = profileStore.profiles.first { $0.name == profileName }?.executionTarget.rawValue
    if let reason = LiveExecutionTarget.blockingReason(for: executionTarget ?? profileTarget) {
      lastCreatePodError = reason
      return nil
    }
    pendingAction = "create"
    lastCreatePodError = nil
    let req = CreateSessionRequest(
      profileName: profileName,
      task: task,
      model: model?.isEmpty == true ? nil : model,
      executionTarget: executionTarget,
      contract: briefMetadata?.contract,
      briefTitle: briefMetadata?.briefTitle,
      touches: briefMetadata?.touches,
      doesNotTouch: briefMetadata?.doesNotTouch,
      pod: pod,
      startBranch: briefMetadata?.startBranch?.isEmpty == true ? nil : briefMetadata?.startBranch,
      baseBranch: baseBranch?.isEmpty == true ? nil : baseBranch,
      specFiles: briefMetadata?.specFiles?.isEmpty == true ? nil : briefMetadata?.specFiles,
      branchPrefix: branchPrefix?.isEmpty == true ? nil : branchPrefix,
      pimGroups: pimGroups?.filter { !$0.groupId.isEmpty },
      requireSidecars: (requireSidecars?.isEmpty ?? true) ? nil : requireSidecars,
      referenceRepos: (referenceRepos?.isEmpty ?? true) ? nil : referenceRepos
    )
    do {
      let response = try await perform { try await api.createPod(req, profileExecutionTarget: profileTarget) }
      let pod = PodMapper.map(response)
      podStore.upsertSession(pod)
      lastCreatePodError = nil
      pendingAction = nil
      return response.id
    } catch {
      lastCreatePodError = error.localizedDescription
      pendingAction = nil
      return nil
    }
  }

  public func promoteSession(
    _ podId: String,
    targetOutput: String?,
    instructions: String? = nil,
    skipAgent: Bool = false
  ) async {
    pendingAction = "promote-\(podId)"
    do {
      try await perform { try await api.promoteSession(
        podId,
        targetOutput: targetOutput,
        instructions: instructions,
        skipAgent: skipAgent
      ) }
      // Status will be updated via WebSocket event (running → handoff → provisioning → ...)
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func approveAllValidated() async {
    guard !bulkApprovalPending else { return }
    bulkApprovalPending = true
    // Own only new markers so bulk completion cannot clear an individual request.
    let owned = Set(podStore.pods.filter {
      $0.status == .validated && !pendingApprovals.contains($0.id)
    }.map(\.id))
    pendingApprovals.formUnion(owned)
    pendingAction = "approve-all"
    defer {
      bulkApprovalPending = false
      pendingApprovals.subtract(owned)
      if pendingAction == "approve-all" { pendingAction = nil }
    }
    do {
      _ = try await perform { try await api.approveAllValidated() }
      try await perform { await podStore.loadSessions() }
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func killAllFailed() async {
    pendingAction = "kill-failed"
    do {
      // The bulk endpoint cannot exclude retained tasks. Inspect failed rows
      // first and keep those on their exact recovery routes.
      let failed = try await perform { try await api.listPods(status: "failed") }.map { PodMapper.map($0) }
      for pod in failed where !pod.usesRetainedDockerControls {
        await kill(pod.id)
      }
      if failed.contains(where: \.usesRetainedDockerControls) {
        lastError = "Retained Docker candidates were skipped. Open their Recovery options individually."
      }
      try await perform { await podStore.loadSessions() }
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func forkSession(_ podId: String) async -> String? {
    pendingAction = "fork-\(podId)"
    defer { pendingAction = nil }
    do {
      try requireCurrent()
      var request: ComposableLaunchRequest
      if let pending = pendingForkRequests[podId] { request = pending }
      else {
        guard let source = podStore.pods.first(where: { $0.id == podId }) else {
          throw DaemonError.networkError("Source pod is unavailable")
        }
        let frozen = try await perform { try await api.getLaunchConfiguration(podId) }
        request = ComposableLaunchRequest(
          repositoryId: frozen.fields["repository"]?["id"]?.string,
          profileId: frozen.fields["profileId"]?.string, task: source.task)
        request.repositorySetupId = frozen.fields["repository"]?["setup"]?["id"]?.string
        if request.repositoryId == nil { request.emptyWorkspace = true }
        request.source = LaunchSource(podId: podId, digest: frozen.digest, configuration: "original")
        if request.repositoryId != nil {
          request.work = ["startBranch": .string(source.branch)]
          if let base = source.baseBranch { request.work?["baseBranch"] = .string(base) }
        }
        request.requestId = UUID().uuidString
        request.expectedDigest = try await perform { try await api.resolveLaunch(request) }.digest
        pendingForkRequests[podId] = request
      }
      try requireCurrent()
      _ = try LaunchRequestJournal.save(request, directory: journalRoot?.appendingPathComponent("launches", isDirectory: true))
      let response = try await perform { try await api.launchPod(request) }
      podStore.upsertSession(PodMapper.map(response))
      pendingForkRequests.removeValue(forKey: podId)
      lastError = nil
      return response.id
    } catch { lastError = error.localizedDescription; return nil }
  }

  private func restoreFleetVisibility(_ podId: String) async {
    pendingAction = "unarchive-\(podId)"
    defer { if pendingAction == "unarchive-\(podId)" { pendingAction = nil } }
    do {
      try await perform { try await api.unarchivePod(podId) }
      let response = try await perform { try await api.getPod(podId) }
      podStore.upsertSession(PodMapper.map(response))
      lastError = nil
    } catch { lastError = error.localizedDescription }
  }

  public func deletePod(_ podId: String) async {
    do { try requireCurrent() } catch { lastError = error.localizedDescription; return }
    if let workflow = deletionWorkflows[podId] {
      _ = await workflow.task.value
      return
    }
    guard permitsOrdinaryDestruction(podId) else { return }
    await deletePodRaw(podId)
  }

  private func deletePodRaw(_ podId: String) async {
    pendingAction = "delete-\(podId)"
    do {
      try await perform { try await api.deletePod(podId) }
      podStore.removeSession(podId)
    } catch {
      let message = error.localizedDescription
      if message.contains("Validation execution termination is unverified") || message.contains("Validation execution is unsettled") {
        lastError = "\(message) Open Recovery to see what is still held and which actions are available."
      } else if message.contains("unresolved wakeup") || message.contains("sandbox resume remains outcome-unknown") {
        lastError = "\(message) Open this pod’s details and choose Sandbox recovery to check status or explicitly abandon it."
      } else {
        lastError = message
      }
    }
    if pendingAction == "delete-\(podId)" { pendingAction = nil }
  }

  public func deleteSeries(_ seriesId: String) async {
    pendingAction = "delete-series-\(seriesId)"
    do {
      try await perform { try await api.deleteSeries(seriesId) }
      podStore.removeSeriesPods(seriesId)
    } catch {
      lastError = error.localizedDescription
    }
    pendingAction = nil
  }

  public func openLiveApp(_ podId: String) async {
    let isSandbox = podStore.pods.first { $0.id == podId }?.executionTarget == "sandbox"
    do {
      let previewUrl = try await perform { try await api.startPreview(podId) }
      if !isSandbox {
        try await perform { try await api.waitForPreviewReachability(podId: podId) }
      }
      guard let url = URL(string: previewUrl) else { return }
      NSWorkspace.shared.open(url)
    } catch DaemonError.serverError(_, let message) where !isSandbox {
      lastError = message
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func interruptValidation(_ podId: String) async {
    do {
      try await perform { try await api.interruptValidation(podId: podId) }
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func setSkipValidation(_ podId: String, skip: Bool) async {
    do {
      try await perform { try await api.setSkipValidation(podId, skip: skip) }
      try await perform { await podStore.refreshSession(podId) }
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func addValidationOverride(
    _ podId: String,
    findingId: String,
    description: String,
    action: String,
    reason: String?,
    guidance: String?
  ) async {
    do {
      try await perform { try await api.addValidationOverride(
        podId: podId,
        findingId: findingId,
        description: description,
        action: action,
        reason: reason,
        guidance: guidance
      ) }
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func forceApprove(_ podId: String, reason: String?) async {
    do {
      try await perform { try await api.forceApprove(podId, reason: reason) }
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func approveFactWaiver(_ podId: String, factId: String, reason: String?) async {
    do {
      try await perform { try await api.approveFactWaiver(podId: podId, factId: factId, reason: reason) }
      let response = try await perform { try await api.getPod(podId) }
      podStore.upsertSession(PodMapper.map(response))
    } catch {
      lastError = error.localizedDescription
    }
  }

  public func clearError() {
    lastError = nil
  }

  // MARK: - Series

  public func previewSeriesFolder(path: String) async -> SeriesPreviewResponse? {
    lastPreviewError = nil
    do {
      return try await perform { try await api.previewSeriesFolder(path: path) }
    } catch {
      lastPreviewError = error.localizedDescription
      return nil
    }
  }

  public func previewSeriesOnBranch(
    profileName: String, branch: String, path: String
  ) async -> SeriesPreviewResponse? {
    lastPreviewError = nil
    do {
      return try await perform { try await api.previewSeriesOnBranch(
        repositoryId: profileName, branch: branch, path: path
      ) }
    } catch {
      lastPreviewError = error.localizedDescription
      return nil
    }
  }

  public func previewBriefFolder(path: String) async -> ParsedBriefResponse? {
    lastPreviewError = nil
    do {
      return try await perform { try await api.previewBriefFolder(path: path) }
    } catch {
      lastPreviewError = error.localizedDescription
      return nil
    }
  }

  public func previewBriefOnBranch(
    sourcePodId: String, branch: String, path: String
  ) async -> ParsedBriefResponse? {
    lastPreviewError = nil
    do {
      let source = try await perform { try await api.getLaunchConfiguration(sourcePodId) }
      guard let repositoryId = source.fields["repository"]?["id"]?.string else {
        throw DaemonError.networkError("The source workspace has no repository")
      }
      return try await perform { try await api.previewBriefOnBranch(repositoryId: repositoryId, branch: branch, path: path) }
    } catch { lastPreviewError = error.localizedDescription; return nil }
  }

  public func createSeries(_ request: CreateSeriesRequest) async -> String? {
    pendingAction = "create-series"
    lastCreatePodError = nil
    defer { pendingAction = nil }
    do {
      try requireCurrent()
      _ = try LaunchRequestJournal.saveSeries(request, directory: journalRoot?.appendingPathComponent("series", isDirectory: true))
      let response = try await perform { try await api.createSeries(request) }
      for pod in PodMapper.map(response.pods) {
        podStore.upsertSession(pod)
      }
      return response.seriesId
    } catch {
      lastCreatePodError = error.localizedDescription
      return nil
    }
  }

  public func updateFromBase(_ podId: String) async -> UpdateFromBaseResponse? {
    pendingAction = "update-from-base-\(podId)"
    defer { pendingAction = nil }
    do {
      let result = try await perform { try await api.updateFromBase(podId) }
      if result.action == "rebased" || result.action == "queued_after_abort" {
        try await perform { await podStore.refreshSession(podId) }
      }
      return result
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  public func syncWorkspaceBranch(_ podId: String) async -> SyncBranchResponse? {
    pendingAction = "sync-branch-\(podId)"
    defer { pendingAction = nil }
    do {
      return try await perform { try await api.syncWorkspaceBranch(podId) }
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  public func launchWorker(_ sourcePodId: String, task: String, brief: BriefPodMetadata?, sidecars: [String]?) async -> String? {
    pendingAction = "launch-worker"; lastCreatePodError = nil
    defer { pendingAction = nil }
    do {
      try requireCurrent()
      guard let pod = podStore.pods.first(where: { $0.id == sourcePodId }) else {
        throw DaemonError.networkError("Source workspace is unavailable")
      }
      var work: [String: ConfigurationJSON] = ["startBranch": .string(pod.branch)]
      if let base = pod.baseBranch { work["baseBranch"] = .string(base) }
      if let brief {
        if let contract = brief.contract { work["contract"] = try JSONDecoder().decode(ConfigurationJSON.self, from: JSONEncoder().encode(contract)) }
        if let title = brief.briefTitle { work["briefTitle"] = .string(title) }
        if let touches = brief.touches { work["touches"] = .array(touches.map(ConfigurationJSON.string)) }
        if let untouched = brief.doesNotTouch { work["doesNotTouch"] = .array(untouched.map(ConfigurationJSON.string)) }
        if let files = brief.specFiles { work["specFiles"] = try JSONDecoder().decode(ConfigurationJSON.self, from: JSONEncoder().encode(files)) }
      }
      let draft = ConfigurationJSON.object(["task": .string(task), "work": .object(work),
        "sidecars": .array((sidecars ?? []).sorted().map(ConfigurationJSON.string))])
      let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
      let bytes = try encoder.encode(draft)
      var request: ComposableLaunchRequest
      if let saved = pendingWorkerRequests[sourcePodId], saved.draft == bytes { request = saved.request }
      else {
        let source = try await perform { try await api.getLaunchConfiguration(sourcePodId) }
        if source.fields["repository"]?["id"]?.string != nil {
          let synchronization = try await perform { try await api.syncWorkspaceBranch(sourcePodId) }
          guard synchronization.ok == true, synchronization.pushed == true else {
            throw DaemonError.networkError(synchronization.error ?? "The workspace branch could not be published for the worker. Retry after synchronization succeeds.")
          }
        }
        request = ComposableLaunchRequest(repositoryId: source.fields["repository"]?["id"]?.string,
          profileId: source.fields["profileId"]?.string, task: task)
        request.repositorySetupId = source.fields["repository"]?["setup"]?["id"]?.string
        if request.repositoryId == nil { request.emptyWorkspace = true; work.removeValue(forKey: "startBranch"); work.removeValue(forKey: "baseBranch") }
        request.source = LaunchSource(podId: sourcePodId, digest: source.digest, configuration: "worker")
        request.work = work; request.requiredSidecarIds = sidecars
        request.requestId = UUID().uuidString
        request.expectedDigest = try await perform { try await api.resolveLaunch(request) }.digest
        pendingWorkerRequests[sourcePodId] = (bytes, request)
      }
      try requireCurrent()
      _ = try LaunchRequestJournal.save(request, directory: journalRoot?.appendingPathComponent("launches", isDirectory: true))
      let response = try await perform { try await api.launchPod(request) }
      podStore.upsertSession(PodMapper.map(response))
      pendingWorkerRequests.removeValue(forKey: sourcePodId)
      return response.id
    } catch { lastCreatePodError = error.localizedDescription; return nil }
  }


}

// MARK: - Exact-decision replies

extension ActionHandler {
  private var decisionReplyActions: DecisionReplyActions {
    DecisionReplyActions(
      contextID: replyContextID,
      pod: { [weak self] id in self?.replyPod(id) },
      snapshot: { [weak self] id, decision in self?.replySnapshot(id, decision) ?? .init() },
      isCurrent: { [weak self] id, decision, recordID in
        guard let self, self.podStore.isCurrent(self.ownership),
              let key = self.replyKey(id, decision) else { return false }
        return self.podStore.decisionReplies.read(key)?.id == recordID
      },
      edit: { [weak self] id, decision, text in
        guard let self, let key = self.replyKey(id, decision) else { return }
        self.podStore.decisionReplies.get(key).edit(text)
      },
      discard: { [weak self] id, decision in
        guard let self, let key = self.replyKey(id, decision) else { return }
        self.podStore.decisionReplies.get(key).edit("")
      },
      prepare: { [weak self] id in
        guard let self else { return .unavailable("Connect to load this question.") }
        return await self.prepareReply(id)
      },
      submit: { [weak self] id, decision in
        guard let self else { return Task { .notAdmitted } }
        return self.submitReply(id, decision)
      },
      submitHold: { [weak self] id, decision, choice in
        guard let self else { return Task { .notAdmitted } }
        return self.submitReply(id, decision, hold: choice)
      }
    )
  }

  private func replyPod(_ id: String) -> Pod? {
    guard let replySource, podStore.retainedSource == replySource else { return nil }
    return podStore.pods.first { $0.id == id }
  }

  private func replyKey(_ id: String, _ decision: String?) -> DecisionReplyStore.Key? {
    guard let replySource, let decision, !decision.isEmpty,
          let pod = replyPod(id), pod.status == .awaitingInput,
          pod.escalationId == decision else { return nil }
    return .init(source: replySource, podID: id, decisionID: decision)
  }

  private func replySnapshot(_ id: String, _ decision: String?) -> DecisionReplySnapshot {
    var result = DecisionReplySnapshot()
    guard let key = replyKey(id, decision) else { return result }
    let record = podStore.decisionReplies.read(key)
    result.recordID = record?.id
    result.text = record?.text ?? ""
    result.canEdit = true
    result.pending = podStore.decisionReplies.pending(key) != nil
    result.acknowledged = record?.acknowledged ?? false
    result.canSubmit = podStore.isCurrent(ownership) && !result.pending && !result.acknowledged && record?.holdOutcomeUnknown != true
    if result.acknowledged {
      result.notice = "Reply acknowledged — waiting for an updated question."
    } else if let notice = record?.notice {
      result.notice = notice
    } else if result.pending {
      result.notice = "Sending reply… Draft kept until acknowledgement."
    } else if !podStore.isCurrent(ownership) {
      result.notice = "Reconnecting — draft kept."
    } else {
      result.notice = record?.notice
    }
    return result
  }

  private func prepareReply(_ id: String) async -> DecisionReplyPreparation {
    do {
      try requireCurrent()
      guard replyPod(id) != nil, let replySource else { return .unavailable("This question is no longer available.") }
      let drafts = podStore.decisionReplies
      let lifetime = drafts.lifetime(source: replySource, podID: id)
      _ = try await podStore.readSession(id, accepting: {
        self.replyPod(id) != nil && drafts.ownsLifetime(source: replySource, podID: id, id: lifetime)
      })
      try requireCurrent()
      guard let pod = replyPod(id), replyKey(id, pod.escalationId) != nil else {
        return .unavailable("No unanswered question is available. Refresh to check again.")
      }
      return .ready
    } catch {
      return .unavailable("Could not load this question. Reconnect or refresh to try again.")
    }
  }

  /// This is intentionally synchronous: capture text/revision and publish admission
  /// before returning to any view. Waiters never own or cancel the shared task.
  private func submitReply(_ id: String, _ decision: String, hold: ImplementationHoldChoice? = nil) -> Task<DecisionReplyOutcome, Never> {
    guard let key = replyKey(id, decision) else { return Task { .notAdmitted } }
    let drafts = podStore.decisionReplies
    if let task = drafts.pending(key) { return task }
    let record = drafts.get(key)
    guard !record.acknowledged, !record.holdOutcomeUnknown, podStore.isCurrent(ownership) else {
      return Task { .notAdmitted }
    }
    guard !record.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return Task { .notAdmitted } }
    let message = hold == nil ? record.text.trimmingCharacters(in: .whitespacesAndNewlines) : record.text
    let revision = record.revision
    let attempt = UUID()
    record.attemptID = attempt
    record.notice = nil
    let task = Task { @MainActor [self] in
      defer {
        drafts.settle(key, id: attempt)
        if record.attemptID == attempt {
          record.attemptID = nil
          record.task = nil
        }
      }
      let stillOwnsDecision: @MainActor @Sendable () -> Bool = { [self] in
        podStore.isCurrent(ownership) && drafts.owns(key, record) && replyKey(id, decision) == key
      }
      var postAdmitted = false
      do {
        guard stillOwnsDecision() else { throw CancellationError() }
        let read = try await podStore.readSession(id, accepting: stillOwnsDecision)
        guard stillOwnsDecision(), read.returned.status == .awaitingInput,
              read.returned.escalationId == decision,
              read.current.escalationId == decision else { throw CancellationError() }
        // No suspension between this final authority check and the API call.
        if let hold {
          guard hold.isValid, read.returned.implementationHoldOffer == hold.offer,
                read.current.implementationHoldOffer == hold.offer else { throw CancellationError() }
          postAdmitted = true
          do {
            let receipt = try await api.sendImplementationHold(id, message: message, choice: hold)
            guard receipt.matches(hold, message: message) else { throw URLError(.badServerResponse) }
          } catch {
            // Observe an exact receipt once. Never submit again or downgrade to /message.
            record.holdOutcomeUnknown = true
            guard podStore.isCurrent(ownership), drafts.owns(key, record),
                  let receipt = try? await api.observeImplementationHold(id, decisionId: decision),
                  receipt.matches(hold, message: message) else { throw error }
            record.holdOutcomeUnknown = false
          }
        } else {
          postAdmitted = true
          try await api.sendMessage(id, message: message)
        }
        guard stillOwnsDecision() else { throw CancellationError() }
        record.acknowledged = true
        if record.revision == revision { record.edit("") }
        // Acknowledgement is already visible; refresh cannot revoke it or invent
        // Running. A later decision/source/removal must not be overwritten.
        _ = try? await podStore.readSession(id, accepting: stillOwnsDecision)
        return DecisionReplyOutcome.acknowledged
      } catch {
        if postAdmitted {
          record.notice = hold == nil ? "Delivery unconfirmed — draft kept. Inspect activity before retrying."
            : "Hold outcome unconfirmed. Draft kept; inspect the decision receipt before sending another answer."
          if stillOwnsDecision() {
            _ = try? await podStore.readSession(id, accepting: stillOwnsDecision)
          }
          return .unconfirmed
        }
        record.notice = "Reply not sent. Refresh the question before trying again."
        return .notAdmitted
      }
    }
    record.task = task
    drafts.admit(key, id: attempt, task: task)
    return task
  }
}
