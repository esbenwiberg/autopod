import AutopodClient
import SwiftUI

public struct ComposableCreatePodSheet: View {
  @Environment(\.desktopRedesign) private var redesign
  @State private var stage: LaunchComposerStage = .compose
  @State private var jsonDirty = false
  @State private var previewGeneration = 0
  @State private var dirty = false
  @State private var confirmClose = false
  @State private var confirmDifferent = false
  @Binding var isPresented: Bool
  public var actions: LaunchConfigurationActions
  private var onCreated: (@MainActor (String) -> Void)?
  @State private var request = ComposableLaunchRequest()
  @State private var namedDraft = NamedRunnerDraft()
  @State private var stagingDraft = NamedRunnerStagingStore.Draft()
  private var namedSelection: Binding<String?> {
    Binding(get: { namedDraft.runnerID }, set: { id in
      namedDraft.runnerID = id
      invalidatePreview()
      dirty = true
    })
  }
  @State private var referenceFiles: [InputAttachment] = []
  @State private var preview: EffectiveLaunchPreview?
  @State private var previewRequest: ComposableLaunchRequest?
  @State private var previewConnection: String?
  @State private var pendingRequest: ComposableLaunchRequest?
  @State private var busy = false
  @State private var error: String?
  @State private var showPim = false
  @State private var showSaveProfile = false
  @State private var advanced = ""
  @State private var showAdvanced = false
  @State private var delegationPolicies: [LaunchDelegationPolicy] = []
  @State private var loadedDelegationKey: String?
  @State private var delegationError: String?
  public init(isPresented: Binding<Bool>, actions: LaunchConfigurationActions,
    onCreated: (@MainActor (String) -> Void)? = nil) {
    self._isPresented = isPresented; self.actions = actions; self.onCreated = onCreated
  }
  internal init(isPresented: Binding<Bool>, actions: LaunchConfigurationActions, initialRequest: ComposableLaunchRequest,
    stage: LaunchComposerStage = .compose, preview: EffectiveLaunchPreview? = nil, pending: ComposableLaunchRequest? = nil,
    onCreated: (@MainActor (String) -> Void)? = nil) {
    self.init(isPresented: isPresented, actions: actions, onCreated: onCreated)
    self._request = State(initialValue: initialRequest); self._stage = State(initialValue: stage)
    self._preview = State(initialValue: preview); self._previewRequest = State(initialValue: preview == nil ? nil : initialRequest)
    self._pendingRequest = State(initialValue: pending)
    self._previewConnection = State(initialValue: preview == nil ? nil : actions.connectionID)
  }
  private var repository: ConfigurationDocument? { actions.list(.repository).first { $0.id == request.repositoryId } }
  private var profileID: String? { request.profileId ?? repository?.payload["usualProfileId"]?.string }
  private var profile: ConfigurationDocument? { actions.list(.profile).first { $0.id == profileID } }
  private var environment: ConfigurationDocument? { actions.list(.environment).first { $0.id == (request.selections?.environmentId ?? profile?.payload["environmentId"]?.string) } }
  private var sidecars: [ConfigurationJSON] { request.overrides?.environment?["sidecars"]?.array ?? environment?.payload["sidecars"]?.array ?? [] }
  private var selectedSidecars: [String] {
    if let selected = request.requiredSidecarIds { return selected }
    guard environment?.id == profile?.payload["environmentId"]?.string else { return [] }
    return profile?.payload["requiredSidecarIds"]?.array?.compactMap(\.string) ?? []
  }
  private var effectivePim: [[String: ConfigurationJSON]] { request.overrides?.pim ?? profile?.payload["pim"]?.array?.compactMap(\.object) ?? [] }
  private var launchAvailable: Bool { actions.capabilities["launchAvailable"]?.bool ?? false }
  private var executionTarget: String { request.overrides?.execution?["target"]?.string ?? profile?.payload["execution"]?["target"]?.string ?? "local" }
  private func placementError(_ candidate: ComposableLaunchRequest) -> String? {
    let repo = actions.list(.repository).first { $0.id == candidate.repositoryId }
    let id = candidate.profileId ?? repo?.payload["usualProfileId"]?.string
    let selectedProfile = actions.list(.profile).first { $0.id == id }
    return LiveExecutionTarget.blockingReason(forField: candidate.overrides?.execution?["target"]
      ?? selectedProfile?.payload["execution"]?["target"])
  }
  private var placementError: String? { placementError(pendingRequest ?? request) }
  private var backend: ConfigurationJSON? { actions.capabilities["execution"]?.array?.first { $0["target"]?.string == executionTarget } }
  private var nativeGoalAvailable: Bool {
    let main = LaunchComposerContext(request: request, actions: actions).details(.ai)["main"]
    return actions.capabilities["nativeGoals"]?.array?.contains { $0["available"]?.bool == true && $0["runtime"]?.string == main?["runtime"]?.string && $0["accountId"]?.string == main?["providerAccountId"]?.string && $0["backend"]?.string == executionTarget && ($0["scope"]?.string != "run-only" || $0["model"]?.string == main?["model"]?.string) } ?? false
  }
  private var delegationKey: String? {
    guard actions.capabilities["savedDelegation"]?["available"]?.bool == true,
      let connection = actions.connectionID, let repo = request.repositoryId,
      request.intent != "goal", !enrolled, request.source == nil else { return nil }
    return "\(connection):\(repo)"
  }
  private var currentDelegationPolicies: [LaunchDelegationPolicy] {
    delegationKey != nil && loadedDelegationKey == delegationKey ? delegationPolicies : []
  }
  private var delegationSelectionAvailable: Bool {
    guard let selection = request.delegation else { return true }
    return currentDelegationPolicies.contains { $0.selection == selection }
  }
  private var canPreview: Bool { !request.task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (request.repositoryId != nil || request.emptyWorkspace == true) && (profileID != nil) && delegationSelectionAvailable }
  private var enrolled: Bool { request.requireParentEnrollment == true }
  private var enrolledSubmission: Bool { pendingRequest?.requireParentEnrollment == true }
  private var previewMatches: Bool {
    preview != nil && previewRequest == request && previewConnection == actions.connectionID && !jsonDirty
  }
  public var body: some View {
    Group {
      if redesign || actions.namedRunnerFixtures != nil || actions.namedRunnerStaging != nil { composer }
      else { legacyBody }
    }
      .onChange(of: actions.connectionID) { _, _ in invalidatePreview() }
      .task(id: delegationKey) { await loadDelegationPolicies() }
  }
  private var enrollmentSummary: some View {
    VStack(alignment: .leading, spacing: 3) {
      Text("Enrolled Task · no ordinary fallback").font(.headline)
      Text("Request: \(request.requestId ?? "")")
      Text("Digest: \(request.expectedDigest ?? "")")
    }.font(.caption.monospaced()).textSelection(.enabled)
      .accessibilityIdentifier("launch-parent-enrollment")
  }
  private var composer: some View {
    LaunchComposerLayout(series: false, stage: $stage, locked: pendingRequest != nil, busy: busy,
      ready: stagingDraft.preview != nil || namedDraft.preview != nil || previewMatches, close: close,
      subtitle: actions.namedRunnerStaging.map {
        $0.isReal ? "Preview the fixed repository check, then choose Run." :
          "Select the enrolled device, preview the pinned check, then submit."
      }) {
      if let loadError = actions.loadError {
        Text(loadError).foregroundStyle(.red).textSelection(.enabled)
        Button("Reload configuration") { Task { await actions.reload() } }.disabled(busy)
      }
      if let staging = actions.namedRunnerStaging {
        stagingContent(staging).disabled(busy)
      } else if let pendingRequest {
        LaunchRetainedRequest(id: pendingRequest.requestId ?? "", payload: LaunchComposerJSON.value(pendingRequest))
      } else {
        Group {
          switch stage {
          case .compose:
            if let fixtures = actions.namedRunnerFixtures {
              NamedRunnerPlacementPicker(fixtures: fixtures, runnerID: namedSelection)
            }
            if namedDraft.runnerID == nil { taskComposer }
            else { Text("Simulate \(actions.namedRunnerFixtures?.vectors.check.id ?? "") using sample data.") }
          case .configure:
            LaunchConfigurationEditor(request: $request, actions: actions, jsonDirty: $jsonDirty,
              namedRunnerID: actions.namedRunnerFixtures == nil ? nil : namedSelection, advanced: $advanced)
          case .review:
            if let fixtures = actions.namedRunnerFixtures, namedDraft.runnerID != nil {
              if let resolved = namedDraft.preview {
                NamedRunnerResolvedView(fixtures: fixtures, preview: resolved)
                if let runner = fixtures.runners.first(where: { $0.id == resolved.runnerID }) {
                  Text("Runner availability: \(runner.availability.rawValue.capitalized)")
                  Text("Check compatibility: \(runner.compatibility.rawValue.capitalized)")
                }
                if fixtures.blockedReason(for: resolved.runnerID) == nil {
                  Text("Submitting queues a sample attempt for this runner ID.")
                }
              } else { Text("Preview the staging check to resolve its placement and check inputs.") }
            } else if let preview, previewRequest == request, !jsonDirty {
              LaunchResolvedReview(preview: preview)
              if let delegated = preview.delegation { delegationReview(delegated) }
              if enrolled { enrollmentSummary }
              Text(request.task).font(.body).textSelection(.enabled)
            } else {
              Text("Inspect before you launch.").font(.title2.weight(.semibold))
              Text("Preview resolves the effective configuration and its value sources. Any change needs a fresh preview.")
                .foregroundStyle(.secondary)
            }
          }
        }.disabled(busy)
      }
    } summary: {
      if let staging = actions.namedRunnerStaging {
        VStack(alignment: .leading, spacing: 8) {
          Text(staging.placementLabel).font(.headline)
          Text(NamedRunnerStagingAdapter.check)
          Text(stagingDraft.preview == nil ? "Needs preview" : "Preview ready")
        }
      } else if let fixtures = actions.namedRunnerFixtures, let id = namedDraft.runnerID {
        VStack(alignment: .leading, spacing: 8) {
          Text("Sample staging check").font(.headline)
          Text(fixtures.label(for: id)).textSelection(.enabled)
          Text(namedDraft.preview == nil ? "Needs preview" : "Preview ready")
        }
      } else {
        LaunchComposerSummary(context: .init(request: request, actions: actions, preview: previewRequest == request && !jsonDirty ? preview : nil),
          status: pendingRequest != nil ? "Result unconfirmed" : preview != nil && previewRequest == request && !jsonDirty ? "Preview ready" : "Needs preview")
      }
    } footer: {
      if let staging = actions.namedRunnerStaging {
        privateStagingFooter(staging)
      } else if let fixtures = actions.namedRunnerFixtures, let id = namedDraft.runnerID {
        stagingFooter(fixtures, runnerID: id)
      } else { composerFooter }
    }
    .onChange(of: request) { _, _ in if previewRequest != request { invalidatePreview() }; dirty = true }
    .onChange(of: referenceFiles) { _, _ in invalidatePreview(); dirty = true }
    .onChange(of: actions.documents) { _, _ in if pendingRequest == nil { invalidatePreview() } }
    .onChange(of: actions.capabilities) { _, _ in if pendingRequest == nil { invalidatePreview() } }
    .onChange(of: actions.namedRunnerStaging?.target) { _, target in
      if stagingDraft.target != target {
        stagingDraft.target = actions.namedRunnerStaging?.isReal == true ? target : nil
        if actions.namedRunnerStaging?.isReal == true { stage = .compose }
      }
    }
    .onAppear {
      if let staging = actions.namedRunnerStaging, staging.isReal { stagingDraft.target = staging.target }
    }
    .interactiveDismissDisabled(busy || dirty || jsonDirty || pendingRequest != nil)
    .confirmationDialog("Leave this launch draft?", isPresented: $confirmClose) {
      Button("Leave draft", role: .destructive) { isPresented = false }
      Button("Keep working", role: .cancel) {}
    } message: { Text(pendingRequest == nil ? "Unsaved choices will be discarded." : enrolledSubmission ? "The exact request is recorded. Check the original daemon; do not resend it." : "The request’s result is still unconfirmed. Keep this composer open to retry its exact identity.") }
    .confirmationDialog("Start a different launch?", isPresented: $confirmDifferent) {
      Button("Edit a different launch", role: .destructive) { pendingRequest = nil; preview = nil; previewRequest = nil; stage = .compose }
      Button("Keep saved request", role: .cancel) {}
    } message: { Text("The earlier request may already have created a pod. A different launch will use a new identity.") }
    .sheet(isPresented: $showSaveProfile) {
      if let preview {
        SaveLaunchProfileSheet(request: request, preview: preview, actions: actions) { id in
          request.profileId = id; request.selections = nil; request.overrides = nil; request.requiredSidecarIds = nil
        }
      }
    }
  }
  @ViewBuilder private func stagingContent(_ staging: NamedRunnerStagingStore) -> some View {
    if stage == .review, let preview = stagingDraft.preview {
      NamedRunnerStagingPreview(preview: preview)
    } else if staging.isReal {
      Text(staging.placementLabel).font(.headline)
      Text("Check: \(NamedRunnerStagingAdapter.check)")
      if staging.target != nil && staging.readiness == nil {
        Text("Ready to preview").foregroundStyle(.secondary)
      }
    } else {
      Picker("Placement", selection: $stagingDraft.target) {
        Text("Select enrolled device").tag(nil as NamedRunnerStagingAdapter.Target?)
        if let target = staging.target {
          Text("Enrolled device \(target.id)").tag(Optional(target))
        }
      }
      .accessibilityIdentifier("private-staging-placement")
      Text("Check: \(NamedRunnerStagingAdapter.check)")
      if let generation = stagingDraft.target?.generation {
        Text("Generation: \(generation)").textSelection(.enabled)
      }
    }
  }
  private func privateStagingFooter(_ staging: NamedRunnerStagingStore) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if let message = staging.errorMessage ?? staging.readiness ?? error {
        Text(message).foregroundStyle(.orange).accessibilityIdentifier("private-staging-error")
      }
      HStack {
        Spacer()
        Button(staging.isReal ? "Preview" : "Preview staging check") {
          busy = true; error = nil
          Task {
            defer { busy = false }
            do {
              let resolved = try await staging.resolve(stagingDraft)
              stagingDraft.setPreview(resolved)
              if stagingDraft.preview != nil { stage = .review }
            } catch { self.error = error.localizedDescription }
          }
        }
        .disabled(busy || staging.readiness != nil || stagingDraft.target == nil || stagingDraft.target != staging.target)
        .accessibilityIdentifier("private-staging-preview")
        Button(staging.isReal ? "Run" : "Submit staging check") {
          busy = true; error = nil
          Task {
            defer { busy = false }
            do {
              let id = try await staging.submit(stagingDraft)
              await staging.refresh()
              isPresented = false
              onCreated?(id)
            } catch {
              await staging.refresh()
              if let existing = staging.attempts.first(where: { $0.key == stagingDraft.key }) {
                isPresented = false
                onCreated?(existing.id)
              } else if staging.isReal, (error as? NamedRunnerStagingAdapter.Failure) == .disk {
                self.error = error.localizedDescription
              } else {
                self.error = "Submission unconfirmed. Retry this exact request or reopen to reconcile."
              }
            }
          }
        }
        .buttonStyle(.borderedProminent)
        .disabled(busy || staging.readiness != nil || stage != .review || stagingDraft.preview == nil || stagingDraft.target != staging.target)
        .accessibilityIdentifier("private-staging-submit")
      }
    }
  }
  private func stagingFooter(_ fixtures: NamedRunnerFixtures, runnerID: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if let reason = fixtures.blockedReason(for: runnerID) { Text(reason).foregroundStyle(.orange) }
      HStack {
        Spacer()
        Button("Preview staging check") {
          namedDraft.resolve(using: fixtures)
          stage = .review
        }.accessibilityIdentifier("sample-staging-preview")
        Button("Simulate submit") {
          guard let id = namedDraft.submit(using: fixtures) else { return }
          isPresented = false
          onCreated?(id)
        }
        .buttonStyle(.borderedProminent)
        .disabled(namedDraft.preview == nil || fixtures.blockedReason(for: runnerID) != nil)
        .accessibilityIdentifier("sample-staging-submit")
      }
    }
  }
  private func invalidatePreview() { preview = nil; previewRequest = nil; previewConnection = nil; previewGeneration += 1 }
  private func close() { if dirty || jsonDirty || pendingRequest != nil { confirmClose = true } else { isPresented = false } }
  private var composerFooter: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let error { Text(error).foregroundStyle(.red).font(.caption).textSelection(.enabled) }
      if let placementError { Text(placementError).font(.caption).foregroundStyle(.orange) }
      if jsonDirty { Text("Apply or reload unapplied JSON before previewing or launching.").font(.caption).foregroundStyle(.orange) }
      if !launchAvailable { Text(actions.capabilities["launchUnavailableReason"]?.string ?? "Launch is unavailable until daemon configuration and execution checks are complete.").font(.caption).foregroundStyle(.secondary) }
      ViewThatFits(in: .horizontal) {
        HStack { footerStatus; Spacer(); composerButtons }
        VStack(alignment: .leading, spacing: 10) { footerStatus; HStack { Spacer(); composerButtons } }
      }
    }
  }
  private var footerStatus: some View {
    HStack(spacing: 10) {
      if busy { ProgressView().controlSize(.small) }
      Text(pendingRequest != nil ? "Result unconfirmed · exact request retained" : preview != nil && previewRequest == request && !jsonDirty ? "Preview ready · edits need a fresh preview" : "Preview before launch").font(.caption).foregroundStyle(.secondary)
    }
  }
  @ViewBuilder private var composerButtons: some View {
    if pendingRequest != nil {
      if !enrolledSubmission {
        Button("Start a different launch") { confirmDifferent = true }.disabled(busy)
        Button("Retry saved launch") { Task { await submit() } }.buttonStyle(.borderedProminent).disabled(busy || placementError != nil)
          .accessibilityIdentifier("launch-retry")
      }
    } else {
      if stage == .compose { Button("Inspect configuration →") { stage = .configure }.disabled(busy) }
      if preview != nil && !enrolled && request.delegation == nil { Button("Save as profile…") { showSaveProfile = true }.disabled(busy || jsonDirty || previewRequest != request) }
      Button(preview == nil ? "Preview launch" : "Refresh preview") { Task { await resolve() } }
        .disabled(busy || !canPreview || jsonDirty || placementError != nil).accessibilityIdentifier("launch-preview")
      Button("Launch pod") { Task { await submit() } }.buttonStyle(.borderedProminent)
        .disabled(busy || !previewMatches || !launchAvailable || placementError != nil)
        .accessibilityIdentifier("launch-submit")
    }
  }
  private var taskComposer: some View {
    VStack(alignment: .leading, spacing: 18) {
      Text("What should this pod do?").font(.title2.weight(.semibold))
      Text("The repository’s usual profile gives you a starting point. Change the combination for this launch when needed.").font(.callout).foregroundStyle(.secondary)
      Picker("Repository", selection: Binding(get: { request.emptyWorkspace == true ? "__empty" : request.repositoryId ?? "" }, set: { id in
        if id == "__empty" { request.select(.repository, id: nil); request.emptyWorkspace = true }
        else { request.select(.repository, id: id.isEmpty ? nil : id) }
      })) {
        Text("Select repository").tag("")
        ForEach(actions.list(.repository)) { Text($0.name).tag($0.id) }
        Text("Empty workspace").tag("__empty")
      }.accessibilityIdentifier("launch-repository")
      if let setups = repository?.payload["setups"]?.array, !setups.isEmpty {
        Picker("Project setup", selection: Binding(get: { request.repositorySetupId ?? "" }, set: { request.repositorySetupId = $0.isEmpty ? nil : $0 })) {
          Text("Repository default").tag("")
          ForEach(Array(setups.enumerated()), id: \.offset) { _, setup in Text(setup["name"]?.string ?? "Setup").tag(setup["id"]?.string ?? "") }
        }
      }
      Picker("Profile", selection: Binding(get: { request.profileId ?? "" }, set: { request.select(.profile, id: $0.isEmpty ? nil : $0) })) {
        Text(repository == nil ? "Select profile" : "Repository usual profile · \(profile?.name ?? "not selected")").tag("")
        ForEach(actions.list(.profile)) { Text($0.name).tag($0.id) }
      }
      HStack(spacing: 6) {
        intentButton("Workflow default", value: "")
        intentButton("Task", value: "task")
        intentButton(nativeGoalAvailable ? "Native Goal" : "Native Goal · locked", value: "goal")
      }
      if !nativeGoalAvailable { Text("Native Goal is unavailable until verified for the selected AI account and execution backend.").font(.caption).foregroundStyle(.secondary) }
      delegationPicker
      Text(request.intent == "goal" ? "Objective" : "Task or objective").font(.headline)
      TextEditor(text: $request.task).font(.body).scrollContentBackground(.hidden).frame(minHeight: 180)
        .padding(12).background(DesktopTheme.surface, in: RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).stroke(DesktopTheme.line)).accessibilityIdentifier("launch-task")
      Text("Describe the outcome, boundaries and evidence you expect. The profile supplies tools, workflow and delivery rules.")
        .font(.callout).foregroundStyle(.secondary)
      LaunchAttachmentsEditor(files: $referenceFiles, work: $request.work, available: actions.capabilities["inputBundles"]?["available"]?.bool == true)
    }
  }
  private func intentButton(_ title: String, value: String) -> some View {
    Button { request.intent = value.isEmpty ? nil : value } label: {
      Text(title).font(.callout).padding(.horizontal, 12).padding(.vertical, 9)
        .background((request.intent ?? "") == value ? DesktopTheme.selection : DesktopTheme.surface, in: RoundedRectangle(cornerRadius: 5))
        .overlay(RoundedRectangle(cornerRadius: 5).stroke((request.intent ?? "") == value ? DesktopTheme.accent : DesktopTheme.line))
    }.buttonStyle(.plain).disabled(value == "goal" && !nativeGoalAvailable)
      .accessibilityIdentifier("launch-intent-\(value.isEmpty ? "default" : value)")
      .accessibilityAddTraits((request.intent ?? "") == value ? .isSelected : [])
  }
  private var legacyBody: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack { Text("New pod").font(.title2.bold()); Spacer(); Button("Close") { isPresented = false }.disabled(busy) }.padding()
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          if let loadError = actions.loadError { Text(loadError).foregroundStyle(.red); Button("Reload configuration") { Task { await actions.reload() } } }
          GroupBox {
            VStack(alignment: .leading, spacing: 12) {
              Picker("Repository", selection: Binding(get: { request.emptyWorkspace == true ? "__empty" : request.repositoryId ?? "" }, set: { id in
                if id == "__empty" { request.repositoryId = nil; request.repositorySetupId = nil; request.emptyWorkspace = true }
                else { request.select(.repository, id: id.isEmpty ? nil : id) }
              })) {
                Text("Select repository").tag("")
                ForEach(actions.list(.repository)) { Text($0.name).tag($0.id) }
                Text("Empty workspace").tag("__empty")
              }
              if let setups = repository?.payload["setups"]?.array, setups.count > 1 {
                Picker("Project setup", selection: Binding(get: { request.repositorySetupId ?? "" }, set: { request.repositorySetupId = $0.isEmpty ? nil : $0 })) {
                  Text("Repository default").tag("")
                  ForEach(Array(setups.enumerated()), id: \.offset) { _, setup in Text(setup["name"]?.string ?? "Setup").tag(setup["id"]?.string ?? "") }
                }
              }
              Picker("Profile", selection: Binding(get: { request.profileId ?? "" }, set: { request.select(.profile, id: $0.isEmpty ? nil : $0) })) {
                Text(repository == nil ? "Select profile" : "Repository default").tag("")
                ForEach(actions.list(.profile)) { Text($0.name).tag($0.id) }
              }
              Picker("Intent", selection: Binding(get: { request.intent ?? "" }, set: { request.intent = $0.isEmpty ? nil : $0 })) {
                Text("Workflow default").tag(""); Text("Task").tag("task"); Text("Goal").tag("goal").disabled(!nativeGoalAvailable)
              }.pickerStyle(.segmented)
              if !nativeGoalAvailable { Text("Native Goals are not yet verified for this AI account and execution backend. Task mode is available.").font(.caption).foregroundStyle(.secondary) }
              delegationPicker
              Text(request.intent == "goal" ? "Objective" : "Task or objective").font(.headline)
              TextEditor(text: $request.task).frame(minHeight: 90).font(.body).overlay(RoundedRectangle(cornerRadius: 5).stroke(.quaternary))
              LaunchAttachmentsEditor(files: $referenceFiles, work: $request.work, available: actions.capabilities["inputBundles"]?["available"]?.bool == true)
            }.padding(8)
          }
          VStack(spacing: 12) {
            presetRow(.environment, key: "environmentId", selected: request.selections?.environmentId, edited: request.overrides?.environment != nil)
            presetRow(.ai, key: "aiId", selected: request.selections?.aiId, edited: request.overrides?.ai != nil)
            presetRow(.workflow, key: "workflowId", selected: request.selections?.workflowId, edited: request.overrides?.workflow != nil)
            githubRow
            toolPacksRow
          }
          executionRow
          DisclosureGroup("PIM access · \(effectivePim.count) selected") {
            VStack(alignment: .leading, spacing: 8) {
              ForEach(Array(effectivePim.enumerated()), id: \.offset) { _, selection in
                Text("\(selection["displayName"]?.string ?? "Role") · \(selection["scope"]?.string ?? "")").font(.callout)
              }
              HStack {
                Button("Choose eligible access") { showPim = true }
                Button("Use profile default") { request.overrides?.pim = nil }.disabled(request.overrides?.pim == nil)
                Button("Clear") { if request.overrides == nil { request.overrides = LaunchOverrides() }; request.overrides?.pim = [] }
              }
              Text("Selections use the same account. Choosing access here does not activate it.").font(.caption).foregroundStyle(.secondary)
            }.padding(.top, 8)
          }
          DisclosureGroup("Full launch configuration", isExpanded: $showAdvanced) {
            VStack(alignment: .leading) {
              Text("Includes reference repositories, sidecar allocations, complete access rules and all preset overrides.").font(.caption).foregroundStyle(.secondary)
              TextEditor(text: Binding(get: { advanced }, set: { advanced = $0; jsonDirty = true }))
                .font(.system(.caption, design: .monospaced)).frame(minHeight: 200)
              HStack {
                Button("Load current values") { updateAdvanced(); jsonDirty = false }
                Button("Apply JSON") {
                  do {
                    let edited = try LaunchComposerJSON.decode(advanced, selectionOnly: false, task: request.task)
                    request = try LaunchComposerJSON.applyTaskEdit(edited, preserving: request)
                    jsonDirty = false; error = nil
                  } catch { self.error = error.localizedDescription }
                }
              }
            }
          }.onChange(of: showAdvanced) { _, expanded in if expanded { updateAdvanced() } }
        }.padding().disabled(busy || pendingRequest != nil)
      }
      Divider()
      VStack(alignment: .leading, spacing: 8) {
        if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
        if let placementError { Text(placementError).font(.caption).foregroundStyle(.orange) }
        if let preview {
          Text("\(preview.mainModel) · \(preview.executionTarget) · \(preview.memoryGb.map { ExecutionMemoryLabel.text(memoryGb: $0, backend: ExecutionMemoryLabel.backend(actions.capabilities, target: preview.executionTarget)) } ?? "default GB") · \(preview.intent.capitalized)")
          if preview.fields["ai"]?["mainFastMode"]?.bool == true {
            Label("Fast requested · higher provider usage or cost", systemImage: "bolt")
              .font(.caption).foregroundStyle(.secondary)
          }
          if preview.nativeGoalRunOnly {
            Text("Single-agent Native Goal. No delegation or resume.")
              .font(.caption).foregroundStyle(.secondary)
          }
          if enrolled { enrollmentSummary }
          if let delegated = preview.delegation { delegationReview(delegated) }
          DisclosureGroup("Resolved settings and value sources") { ScrollView { Text(ConfigurationJSON.object(preview.fields).formatted()).font(.system(.caption, design: .monospaced)).textSelection(.enabled) }.frame(maxHeight: 170) }
        }
        if !launchAvailable { Text(actions.capabilities["launchUnavailableReason"]?.string ?? "Launch is unavailable until daemon configuration migration and execution checks are complete.").font(.caption).foregroundStyle(.secondary) }
        HStack {
          if busy { ProgressView().controlSize(.small) }
          Spacer()
          if pendingRequest != nil {
            if !enrolledSubmission {
              Button("Edit a different launch") { pendingRequest = nil; invalidatePreview() }
              Button("Retry saved launch") { Task { await submit() } }.disabled(busy || placementError != nil)
            }
          } else {
            if !enrolled && request.delegation == nil { Button("Save as profile") { showSaveProfile = true }.disabled(busy || !previewMatches) }
            Button("Preview") { Task { await resolve() } }.disabled(busy || !canPreview || jsonDirty || placementError != nil)
              .accessibilityIdentifier("launch-preview")
            Button("Launch pod") { Task { await submit() } }.buttonStyle(.borderedProminent)
              .disabled(busy || !previewMatches || !launchAvailable || placementError != nil)
              .accessibilityIdentifier("launch-submit")
          }
        }
      }.padding()
    }
    .frame(minWidth: 680, idealWidth: 780, minHeight: 700, idealHeight: 850)
    .onChange(of: request) { _, _ in if previewRequest != request { invalidatePreview() } }
    .onChange(of: referenceFiles) { _, _ in invalidatePreview() }
    .sheet(isPresented: $showPim) {
      PimSelectionSheet(selected: effectivePim, cached: actions.cachedPim(), discover: actions.discoverPim) { selections in
        if request.overrides == nil { request.overrides = LaunchOverrides() }; request.overrides?.pim = selections
      }
    }
    .sheet(isPresented: $showSaveProfile) {
      if let preview {
        SaveLaunchProfileSheet(request: request, preview: preview, actions: actions) { id in
          request.profileId = id
          request.selections = nil
          request.overrides = nil
          request.requiredSidecarIds = nil
        }
      }
    }
  }
  private func presetRow(_ kind: ConfigurationKind, key: String, selected: String?, edited: Bool) -> some View {
    DisclosureGroup("\(kind.label)\(edited ? " · edited" : "")") {
      HStack {
        Picker("Preset", selection: Binding(get: { selected ?? "" }, set: { request.select(kind, id: $0.isEmpty ? nil : $0) })) {
          let defaultName = actions.list(kind).first { $0.id == profile?.payload[key]?.string }?.name ?? "not selected"
          Text("Profile default · \(defaultName)").tag("")
          ForEach(actions.list(kind)) { Text($0.name).tag($0.id) }
        }
        if edited { Button("Reset edits") { request.overrides?.reset(kind) } }
      }.padding(.top, 8)
    }
  }
  private var githubRow: some View {
    DisclosureGroup("GitHub access\(request.overrides?.githubAccess != nil ? " · edited" : "")") {
      VStack(alignment: .leading) {
        Picker("Access preset", selection: Binding(get: {
          switch request.selections?.githubAccess ?? .profileDefault { case .profileDefault: ""; case .noAccess: "__none"; case .preset(let id): id }
        }, set: { id in
          if request.selections == nil { request.selections = LaunchSelections() }
          request.selections?.githubAccess = id.isEmpty ? .profileDefault : id == "__none" ? .noAccess : .preset(id)
          request.overrides?.githubAccess = nil
        })) {
          Text("Profile default").tag(""); Text("No agent GitHub access").tag("__none")
          ForEach(actions.list(.githubAccess)) { Text($0.name).tag($0.id) }
        }
        Text("Push, PR creation and editing, and merge are performed by the daemon after its delivery checks.").font(.caption).foregroundStyle(.secondary)
      }.padding(.top, 8)
    }
  }
  private var toolPacksRow: some View {
    DisclosureGroup("Tool packs") {
      VStack(alignment: .leading) {
        ForEach(actions.list(.toolPack)) { pack in
          Toggle(pack.name, isOn: Binding(get: { selectedToolPacks.contains(pack.id) }, set: { enabled in
            var ids = selectedToolPacks; ids.removeAll { $0 == pack.id }; if enabled { ids.append(pack.id) }
            if request.selections == nil { request.selections = LaunchSelections() }; request.selections?.toolPackIds = ids; request.overrides?.toolPacks = nil
          }))
        }
        Button("Use profile defaults") { request.selections?.toolPackIds = nil; request.overrides?.toolPacks = nil }
      }.padding(.top, 8)
    }
  }
  private var selectedToolPacks: [String] { request.selections?.toolPackIds ?? profile?.payload["toolPackIds"]?.array?.compactMap(\.string) ?? [] }
  private var executionRow: some View {
    DisclosureGroup("Execution and size") {
      VStack(alignment: .leading) {
        Picker("Run in", selection: Binding(get: { request.overrides?.execution?["target"]?.string ?? "" }, set: { value in
          if request.overrides == nil { request.overrides = LaunchOverrides() }
          if value.isEmpty { request.overrides?.execution = nil }
          else {
            var execution = request.overrides?.execution ?? [:]; execution["target"] = .string(value)
            if value != executionTarget { execution["main"] = .object(["memoryGb": .null, "cpus": .null, "storageGb": .null]); execution["sidecars"] = .object([:]) }
            request.overrides?.execution = execution
          }
        })) {
          Text("Profile default").tag("")
          if let target = request.overrides?.execution?["target"]?.string,
             !target.isEmpty, !LiveExecutionTarget.supports(target) {
            Text("Unsupported (\(target))").tag(target)
          }
          ForEach(["local", "sandbox"], id: \.self) { target in
            Text(target == "local" ? "Docker" : "Hosted sandbox").tag(target).disabled(!(actions.capabilities["execution"]?.array?.first { $0["target"]?.string == target }?["available"]?.bool ?? false))
          }
        }
        if backend?["available"]?.bool != true { Text(backend?["unavailableReason"]?.string ?? "Backend capabilities are unavailable.").font(.caption).foregroundStyle(.orange) }
        if let tiers = backend?["memoryTiersGb"]?.array?.compactMap(\.number) {
          Picker("Memory", selection: allocationChoice("memoryGb")) {
            Text("Profile default").tag("profile")
            Text("Backend default").tag("backend")
            ForEach(tiers, id: \.self) { value in Text(ExecutionMemoryLabel.text(memoryGb: value, backend: backend)).tag(String(value)) }
            if let value = request.overrides?.execution?["main"]?["memoryGb"]?.number, !tiers.contains(value) { Text("\(value.formatted()) GB · unavailable").tag(String(value)) }
          }
        } else { HStack {
          Text("Memory (GB)")
          TextField("Backend default", text: Binding(get: { request.overrides?.execution?["main"]?["memoryGb"]?.number.map { String($0) } ?? "" }, set: { value in
            if request.overrides == nil { request.overrides = LaunchOverrides() }
            var execution = request.overrides?.execution ?? [:]; var main = execution["main"]?.object ?? [:]
            if value.isEmpty { main["memoryGb"] = .null } else if let amount = Double(value), amount > 0 { main["memoryGb"] = .number(amount) } else { return }
            execution["main"] = .object(main); request.overrides?.execution = execution
          })).frame(width: 130)
        } }
        if let maxCpus = backend?["maxCpus"]?.number {
          HStack {
            Text("CPUs")
            TextField("Backend default", text: allocationText("cpus")).frame(width: 130)
            Text("Up to \(maxCpus.formatted())").font(.caption).foregroundStyle(.secondary)
          }
        }
        Button("Use profile allocation") { request.overrides?.execution = nil }
        if let maximum = backend?["maxTotalMemoryGb"]?.number { Text("Main container and sidecars share a maximum of \(maximum.formatted()) GB per pod.").font(.caption).foregroundStyle(.secondary) }
        if !sidecars.isEmpty {
          Divider()
          Text("Sidecars").font(.headline)
          ForEach(Array(sidecars.enumerated()), id: \.offset) { _, sidecar in
            let id = sidecar["id"]?.string ?? ""
            let startup = sidecar["startup"]?.string ?? "on-demand"
            Toggle("\(id) · \(sidecar["type"]?.string ?? "service")\(startup == "always" ? " · always starts" : "")", isOn: Binding(get: {
              startup == "always" || selectedSidecars.contains(id)
            }, set: { enabled in
              var selected = selectedSidecars.filter { $0 != id }
              if enabled { selected.append(id) }
              request.requiredSidecarIds = selected
            })).disabled(startup == "always" || startup == "disabled" || backend?["sidecars"]?.bool != true)
            if backend?["sidecars"]?.bool == true && (startup == "always" || selectedSidecars.contains(id)) {
              HStack {
                Text("Memory (GB)"); TextField("Default", text: allocationText("memoryGb", sidecarId: id)).frame(width: 90)
                Text("CPUs"); TextField("Default", text: allocationText("cpus", sidecarId: id)).frame(width: 90)
              }.font(.callout).padding(.leading)
            }
          }
          Button("Use profile sidecars") { request.requiredSidecarIds = nil }
          Text("Hosted sandbox does not support sidecars. Selected sidecars are checked before launch.").font(.caption).foregroundStyle(.secondary)
        }
      }.padding(.top, 8)
    }
  }
  private func allocationChoice(_ key: String) -> Binding<String> {
    Binding(get: {
      guard let value = request.overrides?.execution?["main"]?[key] else { return "profile" }
      return value.number.map { String($0) } ?? "backend"
    }, set: { value in
      if request.overrides == nil { request.overrides = LaunchOverrides() }
      var execution = request.overrides?.execution ?? [:]
      var main = execution["main"]?.object ?? [:]
      if value == "profile" { main[key] = nil }
      else if value == "backend" { main[key] = .null }
      else if let amount = Double(value), amount.isFinite && amount > 0 { main[key] = .number(amount) }
      execution["main"] = .object(main); request.overrides?.execution = execution
    })
  }
  private func allocationText(_ key: String, sidecarId: String? = nil) -> Binding<String> {
    Binding(get: {
      let values: ConfigurationJSON?
      if let id = sidecarId { values = request.overrides?.execution?["sidecars"]?[id] }
      else { values = request.overrides?.execution?["main"] }
      return values?[key]?.number.map { String($0) } ?? ""
    }, set: { value in
      guard value.isEmpty || (Double(value).map { $0.isFinite && $0 > 0 } ?? false) else { return }
      if request.overrides == nil { request.overrides = LaunchOverrides() }
      var execution = request.overrides?.execution ?? [:]
      var values: [String: ConfigurationJSON]
      if let id = sidecarId { values = execution["sidecars"]?[id]?.object ?? [:] }
      else { values = execution["main"]?.object ?? [:] }
      values[key] = Double(value).map(ConfigurationJSON.number) ?? .null
      if let id = sidecarId { var sidecars = execution["sidecars"]?.object ?? [:]; sidecars[id] = .object(values); execution["sidecars"] = .object(sidecars) }
      else { execution["main"] = .object(values) }
      request.overrides?.execution = execution
    })
  }
  @ViewBuilder private var delegationPicker: some View {
    if delegationKey != nil || request.delegation != nil {
      Picker("Delegation", selection: Binding(get: { request.delegation }, set: { selection in
        request.delegation = selection
        request.requestId = selection == nil ? nil : UUID().uuidString
        request.expectedDigest = nil
        if selection != nil { request.intent = "task" }
        invalidatePreview()
      })) {
        Text("Off").tag(nil as LaunchDelegationSelection?)
        ForEach(currentDelegationPolicies) { item in
          Text(item.name).tag(Optional(item.selection))
        }
        if let selected = request.delegation, !delegationSelectionAvailable {
          Text("Selected policy unavailable").tag(Optional(selected))
        }
      }.accessibilityIdentifier("launch-delegation-policy")
      if !delegationSelectionAvailable {
        Text("Choose a current policy for this repo or explicitly turn delegation off.")
          .font(.caption).foregroundStyle(.orange)
      } else if let delegationError, delegationKey != nil {
        Text(delegationError).font(.caption).foregroundStyle(.secondary)
      }
    }
  }
  private func delegationReview(_ plan: LaunchDelegationPreview) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      Text("Delegation · \(plan.name) (rev \(plan.revision))").font(.headline)
      Text("Source: \(plan.source.ref) at \(plan.source.commit)").textSelection(.enabled)
      Text("Up to \(plan.maxConcurrentWorkers) workers at once · \(plan.workerModelRequests) total model requests")
      ForEach(plan.workers, id: \.role) { worker in
        Text("\(worker.role): \(worker.files.joined(separator: ", ")) · \(worker.modelRequests) requests · \(worker.observedTokenStop) observed-token stop · \(worker.wallSeconds)s · account \(worker.accountId)")
      }
      Text("Independent reviewer: \(plan.reviewer.accountId) · \(plan.reviewer.tokenBudget) tokens")
      Text("Nothing is published by approving this launch.")
    }.font(.caption).frame(maxWidth: .infinity, alignment: .leading)
      .accessibilityIdentifier("launch-delegation-review")
  }
  private func loadDelegationPolicies() async {
    guard let key = delegationKey, let repo = request.repositoryId else {
      loadedDelegationKey = nil; delegationPolicies = []; delegationError = nil; return
    }
    do {
      let policies = try await actions.listDelegationPolicies(repo)
      guard !Task.isCancelled, delegationKey == key else { return }
      delegationPolicies = policies; loadedDelegationKey = key; delegationError = nil
    } catch {
      guard !Task.isCancelled, delegationKey == key else { return }
      delegationPolicies = []; loadedDelegationKey = nil
      delegationError = "Saved delegation policies could not be loaded."
    }
  }
  private func updateAdvanced() { let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys]; advanced = (try? String(decoding: encoder.encode(request), as: UTF8.self)) ?? "{}" }
  private func resolve() async {
    guard !busy, !jsonDirty, canPreview, placementError == nil else { return }
    if request.intent == "goal" && !nativeGoalAvailable { error = "Native Goal is not verified for this account and execution backend."; return }
    if enrolled && !referenceFiles.isEmpty {
      error = "Use the enrolled input references as supplied. This draft cannot upload new attachments."
      return
    }
    if enrolled { invalidatePreview() }
    busy = true; error = nil; let source = request; let generation = previewGeneration; let files = referenceFiles
    let connection = actions.connectionID
    defer { busy = false }
    do {
      var candidate = source
      if candidate.delegation != nil {
        if candidate.requestId == nil { candidate.requestId = UUID().uuidString }
        candidate.expectedDigest = nil
      }
      if !files.isEmpty {
        let bundle = try await actions.uploadInputs(files)
        if candidate.work == nil { candidate.work = [:] }
        candidate.work?["inputBundle"] = bundle.configuration
      }
      guard request == source, referenceFiles == files, previewGeneration == generation, !jsonDirty else { return }
      let resolved = try await actions.resolve(candidate)
      guard request == source, referenceFiles == files, previewGeneration == generation, !jsonDirty else { return }
      if let reason = LiveExecutionTarget.blockingReason(for: resolved.executionTarget) {
        throw DaemonError.badRequest(reason)
      }
      if candidate.requireParentEnrollment == true || candidate.delegation != nil {
        _ = try LaunchComposerJSON.submission(candidate, preview: resolved)
      }
      request = candidate; preview = resolved; previewRequest = candidate; previewConnection = connection; stage = .review
    } catch {
      guard previewGeneration == generation else { return }
      self.error = error.localizedDescription
    }
  }
  private func submit() async {
    guard !busy, placementError == nil else { return }
    guard !enrolledSubmission else { return }
    if pendingRequest == nil {
      guard previewMatches, launchAvailable, let preview else { return }
      do { pendingRequest = try LaunchComposerJSON.submission(request, preview: preview) }
      catch { self.error = error.localizedDescription; return }
    }
    guard let candidate = pendingRequest else { return }
    busy = true; error = nil; defer { busy = false }
    do { let id = try await actions.launch(candidate); isPresented = false; onCreated?(id) }
    catch {
      let guidance = candidate.requireParentEnrollment == true
        ? "Check the original daemon for this request UUID. Do not resend it."
        : "The launch request is retained. Retry it to avoid creating a duplicate pod."
      self.error = "\(error.localizedDescription)\n\(guidance)"
    }
  }
}
