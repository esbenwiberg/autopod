import SwiftUI
import AutopodUI
import AutopodClient

/// Root view that bridges stores into AutopodUI views.
public struct AppRootView: View {
  @AppStorage("autopod.desktop.redesign") private var redesign = DesktopIdentity.isPreview
  public let connectionManager: ConnectionManager
  public let podStore: PodStore
  public let managedPodStore: ManagedPodStore
  public let profileStore: ProfileStore
  public let memoryStore: MemoryStore
  public let scheduledJobStore: ScheduledJobStore
  public let actionHandler: ActionHandler?
  public let eventStream: EventStream?
  public let terminalManager: TerminalManager?
  @Binding public var showSetup: Bool
  private let onConnectionRecovered: @MainActor () -> Void

  public init(
    connectionManager: ConnectionManager,
    podStore: PodStore,
    managedPodStore: ManagedPodStore,
    profileStore: ProfileStore,
    memoryStore: MemoryStore,
    scheduledJobStore: ScheduledJobStore,
    actionHandler: ActionHandler?,
    eventStream: EventStream?,
    terminalManager: TerminalManager?,
    showSetup: Binding<Bool>,
    onConnectionRecovered: @escaping @MainActor () -> Void
  ) {
    self.connectionManager = connectionManager
    self.podStore = podStore
    self.managedPodStore = managedPodStore
    self.profileStore = profileStore
    self.memoryStore = memoryStore
    self.scheduledJobStore = scheduledJobStore
    self.actionHandler = actionHandler
    self.eventStream = eventStream
    self.terminalManager = terminalManager
    self._showSetup = showSetup
    self.onConnectionRecovered = onConnectionRecovered
  }

  @State private var launchConfiguration = LaunchConfigurationStore()
  private func requireScheduledConnection() throws {
    guard connectionManager.isConnected, connectionManager.api != nil else {
      throw DaemonError.badRequest("Connect to the daemon before changing or running schedules.")
    }
  }
  private var scheduledWorkspaceActions: ScheduledWorkspaceActions {
    ScheduledWorkspaceActions(
      reload: { try requireScheduledConnection(); await scheduledJobStore.load(); if let error = scheduledJobStore.error { throw DaemonError.badRequest(error) } },
      run: { job, catchup in
        try requireScheduledConnection()
        if catchup { try await scheduledJobStore.runCatchup(job.id) }
        else { try await scheduledJobStore.triggerJob(job.id) }
        return scheduledJobStore.notice ?? "Run requested."
      },
      skip: { try requireScheduledConnection(); try await scheduledJobStore.skipCatchup($0.id) },
      create: { try requireScheduledConnection(); try await scheduledJobStore.createJob($0) },
      update: { try requireScheduledConnection(); try await scheduledJobStore.updateJob($0, $1) },
      delete: { try requireScheduledConnection(); try await scheduledJobStore.deleteJob($0.id) },
      createTemplate: { try requireScheduledConnection(); try await scheduledJobStore.createTemplate($0) },
      updateTemplate: { try requireScheduledConnection(); try await scheduledJobStore.updateTemplate($0, $1) },
      deleteTemplate: { try requireScheduledConnection(); try await scheduledJobStore.deleteTemplate($0.id) })
  }

  @State private var scanJob: ScheduledJob?
  @State private var showError = false
  @State private var showAuthRecoveryFailure = false
  @State private var authRecoveryFailureMessage = ""
  @State private var showSettings = false
  @State private var settingsProfileToEdit: String?

  /// Only read events for the selected pod — avoids observing the entire dictionary
  /// and triggering full view recomputation on every agent event.
  private var selectedSessionEvents: [AgentEvent] {
    guard let id = podStore.selectedSessionId else { return [] }
    return eventStream?.sessionEvents[id] ?? []
  }

  private var selectedSessionIsLoadingLogs: Bool {
    guard let id = podStore.selectedSessionId else { return false }
    return eventStream?.historicalLoadState[id] == .some(.loading)
  }

  private var selectedSessionLogsError: String? {
    guard let id = podStore.selectedSessionId,
          let state = eventStream?.historicalLoadState[id] else { return nil }
    if case .failed(let msg) = state { return msg }
    return nil
  }

  private var selectedSessionLimitedLogCount: Int? {
    guard let id = podStore.selectedSessionId,
          let scope = eventStream?.historicalEventScope[id],
          case .latest(let count) = scope else { return nil }
    return count
  }

  public var body: some View {
    MainView(
      pods: podStore.pods,
      managedPods: managedPodStore.pods,
      managedPodAPI: managedPodStore.api,
      runtimeInventoryAPI: connectionManager.api,
      runtimeInventoryConnection: connectionManager.connection.map { "\($0.id)|\($0.url.absoluteString)" },
      selectedManagedPodId: Binding(
        get: { managedPodStore.selectedPodId },
        set: { managedPodStore.selectedPodId = $0 }
      ),
      managedPodsLoading: managedPodStore.isLoading,
      managedPodsError: managedPodStore.error,
      onRefreshManagedPods: { await managedPodStore.refresh() },
      scheduledJobs: scheduledJobStore.jobs,
      scheduledJobTemplates: scheduledJobStore.templates,
      selectedSessionId: Binding(
        get: { podStore.selectedSessionId },
        set: { podStore.selectedSessionId = $0 }
      ),
      isConnected: connectionManager.isConnected,
      connectionLabel: connectionManager.connectionLabel,
      connectionState: connectionManager.state.label,
      activityStreamConnected: eventStream?.connectionState == "Connected",
      isLoading: podStore.isLoading,
      actions: actionHandler?.actions ?? .preview,
      profileNames: profileStore.profileNames,
      profileDetails: profileStore.profiles,
      configurationActions: launchConfiguration.actions(selectingIn: podStore),
      selectedSessionEvents: selectedSessionEvents,
      eventsForPod: { [eventStream] id in
        eventStream?.sessionEvents[id] ?? []
      },
      loadEventsForPod: { [connectionManager, eventStream] id in
        guard let api = connectionManager.api else { return }
        eventStream?.loadHistoricalEvents(podId: id, api: api)
      },
      relatedEventLoadStateForPod: { [eventStream] id in
        guard let state = eventStream?.historicalLoadState[id] else { return .notLoaded }
        switch state {
        case .idle:
          return .notLoaded
        case .loading:
          return .loading
        case .loaded:
          return .loaded
        case .failed(let message):
          return .failed(message)
        }
      },
      isLoadingLogs: selectedSessionIsLoadingLogs,
      logsLoadError: selectedSessionLogsError,
      limitedLogCount: selectedSessionLimitedLogCount,
      onReloadLogs: {
        guard let id = podStore.selectedSessionId, let api = connectionManager.api else { return }
        eventStream?.reloadHistoricalEvents(podId: id, api: api)
      },
      onLoadAllLogs: {
        guard let id = podStore.selectedSessionId, let api = connectionManager.api else { return }
        eventStream?.loadHistoricalEvents(podId: id, api: api, scope: .full)
      },
      sessionDiffs: podStore.sessionDiffs,
      terminalState: terminalManager?.state ?? "disconnected",
      terminalDataPipe: terminalManager?.dataPipe,
      onTerminalSendData: { [weak terminalManager] bytes in terminalManager?.sendData(bytes) },
      onTerminalResize: { [weak terminalManager] cols, rows in terminalManager?.resize(cols: cols, rows: rows) },
      onTerminalConnect: { podId in terminalManager?.connect(podId: podId) },
      onTerminalDisconnect: { terminalManager?.disconnect() },
      loadError: podStore.error,
      onRefresh: {
        await podStore.loadSessions()
        await launchConfiguration.load()
      },
      onSelectSession: { podId in
        if let prev = podStore.selectedSessionId {
          eventStream?.unsubscribeFromSession(prev)
        }
        if let id = podId {
          eventStream?.subscribeToSession(id)
          Task { await podStore.hydrateSessionIfNeeded(id) }
          Task { await podStore.loadDiff(id) }
        }
      },
      onRefreshDiff: { podId in
        Task { await podStore.loadDiff(podId) }
      },
      onShowSettings: { showSettings = true },
      settingsWorkspace: { route in AnyView(settingsContent(embedded: true, route: route)) },
      onEditProfile: { name in
        settingsProfileToEdit = name
        showSettings = true
      },
      loadFiles: { [connectionManager] (id: String) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.listSessionFiles(id)
      },
      loadArtifacts: { [connectionManager] (id: String) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.listSessionFiles(
          id, ext: "html,md,svg,json,txt,log,csv,png,jpg,jpeg,gif,webp,pdf"
        )
      },
      loadContent: { [connectionManager] (id: String, path: String) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getSessionFileContent(id, path: path)
      },
      loadQuality: { [connectionManager] (id: String) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getPodQuality(id)
      },
      loadCost: { [connectionManager] (id: String) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getPodCost(id)
      },
      loadPreviewStatus: { [connectionManager] (id: String) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.previewStatus(podId: id)
      },
      loadValidationHistory: { [connectionManager] (id: String) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getValidationHistory(id)
      },
      loadFirewallDenials: { [connectionManager] (id: String, until: String?) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getFirewallDenials(id, limit: 100, until: until)
      },
      loadActionAudit: { [connectionManager] (id: String, until: String?) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getActionAudit(id, limit: 100, until: until)
      },
      loadQualityScores: { [connectionManager] in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.listQualityScores()
      },
      loadCostAnalytics: { [connectionManager] days in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getCostAnalytics(days: days)
      },
      loadReliabilityAnalytics: { [connectionManager] days in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getReliabilityAnalytics(days: days)
      },
      loadQualityAnalytics: { [connectionManager] (days: Int) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getQualityAnalytics(days: days)
      },
      loadSafetyAnalytics: { [connectionManager] (days: Int) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getSafetyAnalytics(days: days)
      },
      loadThroughputAnalytics: { [connectionManager] (days: Int) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getThroughputAnalytics(days: days)
      },
      loadEscalationsAnalytics: { [connectionManager] (days: Int) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getEscalationsAnalytics(days: days)
      },
      loadModelsAnalytics: { [connectionManager] (days: Int) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getModelsAnalytics(days: days)
      },
      loadMemoryAnalytics: { [connectionManager] (days: Int) in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getMemoryAnalytics(days: days)
      },
      loadScheduleAnalytics: { [connectionManager] days in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.getScheduleAnalytics(days: days)
      },
      verifyAuditChain: { [connectionManager] in
        guard let api = connectionManager.api else { throw URLError(.notConnectedToInternet) }
        return try await api.verifyAuditChain()
      },
      qualityScores: podStore.qualityScores,
      onRunCatchup: { job in Task { try? await scheduledJobStore.runCatchup(job.id) } },
      onSkipCatchup: { job in Task { try? await scheduledJobStore.skipCatchup(job.id) } },
      onOpenScanReports: { job in scanJob = job },
      scheduledWorkspaceActions: scheduledWorkspaceActions,
      scanWorkspace: { job, presented in
        AnyView(Group {
          if let api = connectionManager.api {
            ScanInboxView(job: job, api: api, embedded: true, onClose: { presented.wrappedValue = false })
          } else { ContentUnavailableView("Connect to review scan reports", systemImage: "network") }
        })
      },
      onTriggerJob: { job in Task { try? await scheduledJobStore.triggerJob(job.id) } },
      onCreateJob: { req in Task { try? await scheduledJobStore.createJob(req) } },
      onEditJob: { id, req in Task { try? await scheduledJobStore.updateJob(id, req) } },
      onDeleteJob: { job in Task { try? await scheduledJobStore.deleteJob(job.id) } },
      onCreateJobTemplate: { req in Task { try? await scheduledJobStore.createTemplate(req) } },
      onEditJobTemplate: { id, req in Task { try? await scheduledJobStore.updateTemplate(id, req) } },
      onDeleteJobTemplate: { template in Task { try? await scheduledJobStore.deleteTemplate(template.id) } },
      memoryEntries: memoryStore.entries,
      activeMemories: memoryStore.activeMemories,
      pendingMemoryCandidates: memoryStore.pendingCandidates,
      memoryExtractionAttempts: memoryStore.extractionAttempts,
      selectedMemoryUsage: memoryStore.selectedUsage,
      selectedMemorySourceEvidence: memoryStore.selectedSourceEvidence,
      selectedMemoryStaleEvidence: memoryStore.selectedStaleEvidence,
      selectedMemoryHarmfulEvidence: memoryStore.selectedHarmfulEvidence,
      selectedMemoryDetailId: memoryStore.selectedMemoryDetailId,
      selectedMemoryCandidateDetailId: memoryStore.selectedCandidateDetailId,
      memoryAnalytics: memoryStore.analytics,
      isLoadingMemoryDetails: memoryStore.isLoadingDetails,
      memoryError: memoryStore.error,
      pendingMemoryCount: memoryStore.pendingCount,
      onApproveMemory: { id in Task { await memoryStore.approve(id) } },
      onRejectMemory: { id in Task { await memoryStore.reject(id) } },
      onDeleteMemory: { id in Task { await memoryStore.delete(id) } },
      onEditMemory: { id, content in Task { await memoryStore.update(id, content: content) } },
      onApproveMemoryCandidate: { id in Task { await memoryStore.approveCandidate(id) } },
      onRejectMemoryCandidate: { id in Task { await memoryStore.rejectCandidate(id) } },
      onEditMemoryCandidate: { id, update in Task { await memoryStore.updateCandidate(id, updates: update) } },
      onSelectMemory: { id in Task { await memoryStore.loadDetails(memoryId: id) } },
      onSelectMemoryCandidate: { id in Task { await memoryStore.loadCandidateEvidence(id) } },
      onCreateMemory: { scope, scopeId, path, content in
        Task { await memoryStore.create(scope: scope, scopeId: scopeId, path: path, content: content) }
      },
      onLoadMemories: {
        await memoryStore.loadMemories()
        let repositoryIds = launchConfiguration.documents.filter { $0.kind == .repository }.map(\.id)
        await memoryStore.loadPendingCandidates(scopeIds: profileStore.profileNames + repositoryIds)
        await memoryStore.loadExtractionAttempts(profileNames: profileStore.profileNames)
        await memoryStore.loadAnalytics()
      },
      memoryWorkspaceActions: MemoryWorkspaceActions(
        create: { scope, scopeID, path, content in
          guard await memoryStore.create(scope: scope, scopeId: scopeID, path: path, content: content) else { throw DaemonError.badRequest(memoryStore.error ?? "Memory creation failed.") }
        },
        update: { id, content in
          guard await memoryStore.update(id, content: content) else { throw DaemonError.badRequest(memoryStore.error ?? "Memory save failed.") }
        },
        updateCandidate: { id, update in
          guard await memoryStore.updateCandidate(id, updates: update) else { throw DaemonError.badRequest(memoryStore.error ?? "Candidate save failed.") }
        }), memoryLoading: memoryStore.isLoading
    )
    .environment(\.daemonAuthToken, connectionManager.activeToken ?? "")
    .environment(\.daemonBaseURL, connectionManager.api?.baseURL)
    .environment(\.fleetActionDetailIDs, podStore.hydratedPodIds)
    .environment(\.loadFleetActionDetail, { id in await podStore.hydrateSessionIfNeeded(id) })
    .modifier(SelectedPodHistoryLoader(selectedPodID: podStore.selectedSessionId,
      api: connectionManager.api, podStore: podStore, eventStream: eventStream))
    .alert("Error", isPresented: $showError) {
      Button("OK") { actionHandler?.clearError() }
    } message: {
      Text(actionHandler?.lastError ?? "Unknown error")
    }
    .alert("Sign In Required", isPresented: $showAuthRecoveryFailure) {
      Button("Sign in") {
        Task { await recoverAuthenticationAndReload(fallbackMessage: authRecoveryFailureMessage) }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(authRecoveryFailureMessage)
    }
    .onChange(of: actionHandler?.lastError) { old, new in
      if new != nil, new != old, !isUnauthorizedMessage(new) { showError = true }
      handleAuthenticationError(new)
    }
    .onChange(of: podStore.error) { _, new in
      handleAuthenticationError(new)
    }
    .onChange(of: profileStore.error) { _, new in
      handleAuthenticationError(new)
    }
    .onChange(of: memoryStore.error) { _, new in
      handleAuthenticationError(new)
    }
    .onChange(of: scheduledJobStore.error) { _, new in
      handleAuthenticationError(new)
    }
    .alert(
      "Scheduled Job Error",
      isPresented: Binding(
        get: { scheduledJobStore.error != nil },
        set: { if !$0 { scheduledJobStore.error = nil } }
      )
    ) {
      Button("OK") { scheduledJobStore.error = nil }
    } message: {
      Text(scheduledJobStore.error ?? "Unknown error")
    }
    .alert(
      "Scheduled Job",
      isPresented: Binding(
        get: { scheduledJobStore.notice != nil && scheduledJobStore.error == nil },
        set: { if !$0 { scheduledJobStore.notice = nil } }
      )
    ) {
      Button("OK") { scheduledJobStore.notice = nil }
    } message: {
      Text(scheduledJobStore.notice ?? "")
    }
    .task(id: "\(connectionManager.isConnected)-\(connectionManager.connectionLabel)") {
      if let api = connectionManager.api, connectionManager.isConnected { launchConfiguration.configure(api: api); await launchConfiguration.load() }
      else { launchConfiguration.disconnect() }
    }
    .sheet(item: $scanJob) { job in
      if let api = connectionManager.api { ScanInboxView(job: job, api: api) }
      else { Text("Connect to the daemon to review scan reports.").padding() }
    }
    .sheet(isPresented: $showSetup) {
      SetupSheet(
        isPresented: $showSetup,
        connectionManager: connectionManager
      )
    }
    .sheet(isPresented: $showSettings) {
      settingsContent(embedded: false, route: .appearance)
    }
    .modifier(DesktopAppearanceModifier())
    .environment(\.desktopRedesign, redesign)
    .tint(redesign ? DesktopTheme.accent : .accentColor)
    .onChange(of: showSettings) { _, isShowing in
      if isShowing {
        Task { await launchConfiguration.load() }
      }
    }
  }

  private func settingsContent(embedded: Bool, route: DesktopSettingsRoute) -> some View {
    SettingsView(
      connectionManager: connectionManager,
      profiles: profileStore.profiles,
      configurationActions: launchConfiguration.actions(selectingIn: podStore),
        actionCatalog: profileStore.actionCatalog,
        builtinSkills: profileStore.builtinSkills,
        profileError: profileStore.error,
        onSaveProfile: { [profileStore] profile in
          try await profileStore.saveProfile(profile)
        },
        onCreateProfile: { [profileStore] profile in
          try await profileStore.createProfile(profile)
        },
        onAuthenticateProfile: { [connectionManager, profileStore] (name: String, provider: String, completion: @escaping (String?) -> Void) in
          guard let api = connectionManager.api else {
            completion("Not connected to daemon")
            return
          }
          let authenticator = ProfileAuthenticator(api: api)
          Task {
            do {
              let msg: String
              switch provider {
              case "max":
                msg = try await authenticator.authenticateMax(profileName: name)
              case "openai":
                msg = try await authenticator.authenticateOpenAI(profileName: name)
              case "copilot":
                msg = try await authenticator.authenticateCopilot(profileName: name)
              case let value where value.hasPrefix("pi:"):
                guard let provider = ProfileAuthenticator.PiOAuthProvider(
                  rawValue: String(value.dropFirst(3))
                ) else {
                  completion("Unknown Pi provider")
                  return
                }
                msg = try await authenticator.authenticatePi(
                  profileName: name,
                  providerId: provider
                )
              default:
                completion("Unknown provider: \(provider)")
                return
              }
              print("[AppRootView] \(msg)")
              await launchConfiguration.load()
              await MainActor.run { completion(nil) }
            } catch {
              print("[AppRootView] Auth failed: \(error)")
              await MainActor.run { completion(error.localizedDescription) }
            }
          }
        },
        onLoadProfileEditor: { [connectionManager] name in
          guard let api = connectionManager.api else {
            throw DaemonError.networkError("Not connected to daemon")
          }
          return try await api.getProfileEditor(name)
        },
        onSaveProfileWithInheritance: { [profileStore] profile, current, initial, mergeStrategy in
          try await profileStore.saveProfileWithInheritance(
            profile,
            currentInherited: current,
            initialInherited: initial,
            mergeStrategy: mergeStrategy
          )
        },
        onCreateProfileWithInheritance: { [profileStore] profile, current, mergeStrategy in
          try await profileStore.createProfileWithInheritance(
            profile,
            currentInherited: current,
            mergeStrategy: mergeStrategy
          )
        },
        onDeleteProfile: { [profileStore] name in
          try await profileStore.deleteProfile(name)
        },
        onReloadProfiles: {
          await launchConfiguration.load()
        },
        deepLinkedProfileName: $settingsProfileToEdit,
      isPresented: $showSettings, embedded: embedded, initialRoute: route
    )
  }

  private func handleAuthenticationError(_ message: String?) {
    guard isUnauthorizedMessage(message), !connectionManager.isRecoveringAuthentication else { return }
    Task { await recoverAuthenticationAndReload(fallbackMessage: message) }
  }

  private func recoverAuthenticationAndReload(fallbackMessage: String?) async {
    let recovered = await recoverDesktopConnection(
      recover: { await connectionManager.recoverAuthentication() },
      onRecovered: onConnectionRecovered
    )
    if recovered {
      if let api = connectionManager.api {
        launchConfiguration.configure(api: api)
      }
      await podStore.loadSessions()
      await launchConfiguration.load()
      await scheduledJobStore.load()
      return
    }

    authRecoveryFailureMessage =
      connectionManager.authenticationRecoveryError
      ?? fallbackMessage
      ?? "The daemon rejected the current authorization token. Run ap login and try again."
    showAuthRecoveryFailure = true
  }

  private func isUnauthorizedMessage(_ message: String?) -> Bool {
    guard let message else { return false }
    let lowercased = message.lowercased()
    return lowercased.contains("unauthorized")
      || lowercased.contains("invalid authorization token")
      || lowercased.contains("token expired")
      || lowercased.contains("sign in")
  }
}
