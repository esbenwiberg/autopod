import AutopodClient
import SwiftUI

/// One entry replaces subsystem banners. Availability is discovery, not permission.
struct RecoveryHubCard: View {
  let requestedRecovery: UUID?
  let pod: Pod
  let actions: PodActions
  var onOpenValidation: () -> Void = {}
  var onOpenEvidence: (() -> Void)?
  @State private var model: RecoveryHubModel
  @Environment(\.desktopRedesign) private var redesign
  @State private var destinationRoute: RecoveryRoute?

  init(pod: Pod, actions: PodActions, requestedRecovery: UUID? = nil, onOpenValidation: @escaping () -> Void = {},
       onOpenEvidence: (() -> Void)? = nil, model: RecoveryHubModel? = nil) {
    self.pod = pod; self.actions = actions; self.onOpenValidation = onOpenValidation; self.onOpenEvidence = onOpenEvidence
    self.requestedRecovery = requestedRecovery
    _model = State(initialValue: model ?? RecoveryHubModel(podId: pod.id, actions: actions))
  }

  private var needsAttention: Bool {
    [.failed, .reviewRequired].contains(pod.status) || model.pendingRoute != nil || model.hasRetention || model.fork.inspection?.lineage != nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if redesign {
        Button { destinationRoute = .overview } label: {
          Image(systemName: "lifepreserver")
            .foregroundStyle(needsAttention ? DesktopTheme.accent : DesktopTheme.choice.adaptive(\.secondary))
        }.buttonStyle(.borderless)
          .accessibilityLabel(model.pendingRoute != nil ? "View earlier recovery decision" : "Recovery options")
          .help(model.pendingRoute != nil ? "View earlier recovery decision" : "Recovery options")
          .accessibilityIdentifier("recovery-hub-open")
      } else if needsAttention {
        HStack(alignment: .center, spacing: 12) {
          RecoveryIcon(symbol: "lifepreserver")
          VStack(alignment: .leading, spacing: 4) {
            Text(model.pendingRoute == nil ? "Recovery options" : "Check an earlier recovery decision")
              .font(.callout.weight(.semibold))
            Text(model.explanation(for: pod)).font(.callout).foregroundStyle(RecoveryPalette.secondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 8)
          Button("Review recovery…") { destinationRoute = .overview }
            .controlSize(.small).accessibilityIdentifier("recovery-hub-open")
        }.padding(14).recoverySurface(inset: 0).padding(.horizontal, 16).padding(.vertical, 10)
      } else {
        HStack {
          if !model.errors.isEmpty { Text("Some recovery status could not be checked.").font(.caption).foregroundStyle(RecoveryPalette.secondary) }
          Spacer()
          Button("Recovery options…") { destinationRoute = .overview }
            .controlSize(.small).accessibilityIdentifier("recovery-hub-open")
        }.padding(.horizontal, 16).padding(.vertical, 6)
      }
      if !redesign && (pod.usesRetainedDockerControls || pod.usesValidationHeldDockerControls) {
        HStack {
          if pod.status != .killed {
            Button("Stop and retain…") { destinationRoute = .finalization }
              .accessibilityIdentifier("recovery-stop-retain")
          }
          Button(model.cleanup.needsObservation ? "Check cleanup request…" : "Delete & free resources…") {
            destinationRoute = .freeStorage
          }.accessibilityIdentifier("recovery-delete-retained")
        }.controlSize(.small).padding(.horizontal, 16).padding(.bottom, 8)
      }
    }.tint(DesktopTheme.accent)
    .task(id: pod.status) {
      model.invalidateObservation()
      if pod.status != .running || pod.needsExecutionInspection || model.fork.needsObservation { await model.refresh(pod: pod, actions: actions) }
    }
    .onChange(of: requestedRecovery) { _, _ in destinationRoute = .overview }
    .sheet(item: $destinationRoute, onDismiss: { Task { await model.refresh(pod: pod, actions: actions) } }) { route in
      RecoveryHubSheet(pod: pod, actions: actions, model: model, onOpenValidation: onOpenValidation,
        onOpenEvidence: onOpenEvidence, initialRoute: route)
    }
  }
}

struct RecoveryHubSheet: View {
  let pod: Pod
  let actions: PodActions
  @State var model: RecoveryHubModel
  var onOpenValidation: () -> Void = {}
  var onOpenEvidence: (() -> Void)?
  @State private var finalizationChoice: RetainedFinalizationMode?
  @State private var showDiagnostics = false
  @State private var route: RecoveryRoute
  @Environment(\.dismiss) private var dismiss

  init(pod: Pod, actions: PodActions, model: RecoveryHubModel, onOpenValidation: @escaping () -> Void = {},
       onOpenEvidence: (() -> Void)? = nil, initialRoute: RecoveryRoute = .overview) {
    self.pod = pod; self.actions = actions; self.model = model
    self.onOpenValidation = onOpenValidation; self.onOpenEvidence = onOpenEvidence
    _route = State(initialValue: model.cleanup.needsObservation && initialRoute != .overview ? .freeStorage : initialRoute)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      toolbar
      DesktopTheme.line.frame(height: 1)
      destination.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      if route == .overview {
        DesktopTheme.line.frame(height: 1)
        HStack(alignment: .top, spacing: 8) {
          Image(systemName: "lock.shield").accessibilityHidden(true)
          Text("You review the consequences before taking action. Existing permissions and checks still apply.")
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 0)
        }.font(.caption).foregroundStyle(RecoveryPalette.secondary).padding(.horizontal, 24).padding(.vertical, 14)
          .background(DesktopTheme.surface)
      }
    }
    .frame(minWidth: 660, idealWidth: 820, maxWidth: 1000, minHeight: 640, idealHeight: 780, maxHeight: 1000)
    .background(DesktopTheme.canvas).tint(DesktopTheme.accent)
    .interactiveDismissDisabled(model.busy)
    .task(id: route == .overview) {
      if route == .overview && !model.inspected { await model.refresh(pod: pod, actions: actions) }
    }
  }

  private var toolbar: some View {
    HStack(spacing: 12) {
      if route == .overview { RecoveryIcon(symbol: "lifepreserver") }
      VStack(alignment: .leading, spacing: 4) {
        if route != .overview {
          Button { route = .overview } label: { Label("Recovery", systemImage: "chevron.left") }
            .buttonStyle(.plain).foregroundStyle(DesktopTheme.accent).font(.callout.weight(.medium))
            .disabled(model.busy).accessibilityIdentifier("recovery-hub-back")
        } else { Text("Recovery").font(.headline) }
        Text("\(pod.profileLabel) / \(pod.branch)").font(.caption).foregroundStyle(RecoveryPalette.secondary)
          .lineLimit(1).truncationMode(.middle).help("\(pod.profileLabel) / \(pod.branch)")
      }
      Spacer(minLength: 12)
      if route == .overview && (model.observationsDisagree || !model.errors.isEmpty) {
        Button { Task { await model.refresh(pod: pod, actions: actions) } } label: {
          Label("Try again", systemImage: "arrow.clockwise")
        }.disabled(model.busy)
      }
      Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).disabled(model.busy)
    }.controlSize(.small).padding(.horizontal, 24).padding(.vertical, 16)
      .background(DesktopTheme.surface)
  }

  @ViewBuilder private var destination: some View {
    switch route {
    case .memoryChecks:
      MemoryChecksRecoveryView(model: model.memoryChecks, actions: actions.memoryChecks)
    case .retainedChecks:
      RetainedChecksRecoveryView(pod: pod, actions: actions, model: model.retainedChecks, openValidation: openValidation)
    case .overview: overview
    case .continueWork: continueWork
    case .recoverFiles:
      FileRecoveryView(actions: actions, model: model.files, sandbox: model.sandbox, onOpenEvidence: evidenceAction)
    case .freeStorage:
      if pod.usesValidationHeldDockerControls && model.heldDocker.snapshot?.state != "stopped" && !model.cleanup.needsObservation {
        ValidationHeldDockerControlView(actions: actions.validationHeldDocker, model: model.heldDocker,
          discard: { route = .freeStorage })
      } else if pod.usesRetainedDockerControls || pod.usesValidationHeldDockerControls || model.cleanup.needsObservation {
        RetainedCleanupView(actions: actions.retainedCleanup, model: model.cleanup)
          .id("\(actions.retainedCleanup.scope):\(pod.id)")
      } else if actions.sandboxRecovery.available && RecoveryHubModel.canInspectSandbox(pod) {
        SandboxRecoverySheet(podId: pod.id, actions: actions.sandboxRecovery, purpose: .storage,
          embedded: true, model: model.sandbox)
      } else {
        VStack(alignment: .leading, spacing: 18) {
          RecoverySectionTitle(title: "Free retained storage", subtitle: "Retention and task completion are separate.")
          RecoveryNotice(title: "Deletion unavailable", message: "No supported sandbox deletion control is available for this task. Stop-and-retain keeps resources; it is not cleanup.")
          Text("Verified archive-and-release is not available. Keep the original until its owning recovery can safely release it.")
            .font(.callout).foregroundStyle(RecoveryPalette.secondary)
        }
      }
    case .freshPod:
      RecoveryForkView(actions: actions.recoveryFork, model: model.fork, onNavigate: { dismiss() })
    case .repair:
      RepairContinuationSheet(podId: pod.id, actions: actions.repairContinuation, model: model.repair, embedded: true)
    case .stalled:
      StalledWorkerRecoverySheet(podId: pod.id, actions: actions.stalledWorkerRecovery, embedded: true,
        model: model.stalled, onOpenValidation: openValidation)
    case .finalization:
      if pod.usesValidationHeldDockerControls {
        ValidationHeldDockerControlView(actions: actions.validationHeldDocker, model: model.heldDocker,
          discard: { route = .freeStorage })
      } else if actions.retainedFinalization.available {
        RetainedFinalizationSheet(podId: pod.id, actions: actions.retainedFinalization, model: model.finalization, embedded: true, initialMode: finalizationChoice)
      } else {
        RecoveryNotice(title: "Stop and retain unavailable", message: "Use a compatible daemon to inspect Stop and retain. Do not substitute Kill; stopping does not reclaim storage.")
      }
    case .checks:
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          RecoverySectionTitle(title: "Retry checks or repair failed checks", subtitle: "Choose whether checks alone or coding repair is needed.")
          Text("Retry checks does not start coding. Fix validation asks a worker to repair failures. Neither is a delivery approval or a way around retry limits.")
            .font(.callout).foregroundStyle(RecoveryPalette.secondary)
          ValidationRecoveryControls(podId: pod.id, status: pod.status.rawValue, actions: actions)
            .recoverySurface()
          Button("Open full validation and reports", action: openValidation)
        }.frame(maxWidth: .infinity, alignment: .leading)
      }
    }
  }

  private var overview: some View {
    Group {
      if (pod.validationChecks?.infrastructureFailure?.code == "PROCESS_MEMORY_EXHAUSTED" && pod.validationChecks?.infrastructureFailure?.phase == "test") || model.memoryChecks.needsObservation {
        ScrollView {
          VStack(alignment: .leading, spacing: 20) {
            RecoverySectionTitle(title: "The test process ran out of memory.", subtitle: "Inspect the saved checks before selecting a compatible environment.")
            RecoveryStatusCard(title: "Saved source and failed checks", symbol: "doc.text", detail: model.memoryChecks.savedWork)
            Text(model.memoryChecks.nextStep).font(.callout).textSelection(.enabled)
            Button(model.memoryChecks.needsObservation ? "Observe saved checks request" : "Review checks-only recovery…") { route = .memoryChecks }
              .buttonStyle(.borderedProminent).disabled(!model.canOpen(.memoryChecks))
              .accessibilityIdentifier("memory-checks-review")
            DisclosureGroup("Technical details and handoff") {
              VStack(alignment: .leading, spacing: 12) {
                Text("Pod: \(pod.id). A larger configured container alone does not prove a higher effective test heap. No complete passing report is implied.")
                Text(InfrastructureRecoveryHandoff.inspectionCommand(podId: pod.id)).textSelection(.enabled)
                if let failure = model.failureSummary(for: pod) { Text(failure).textSelection(.enabled) }
                if actions.recoveryFork.available {
                  Button("Inspect supported saved-work handoff…") { route = .freshPod }
                    .disabled(!model.canOpen(.freshPod))
                }
              }.font(.caption).padding(.top, 8)
            }
          }.frame(maxWidth: .infinity, alignment: .leading)
        }
      } else {
        ScrollView { overviewContents }
      }
    }
  }

  private var overviewContents: some View {
    VStack(alignment: .leading, spacing: 18) {
        VStack(alignment: .leading, spacing: 6) {
          Text(pod.failureWarningTitle ?? pod.status.label.capitalized).font(.headline)
          if let reason = model.failureSummary(for: pod) ?? pod.executionRecoveryNote {
            Text(reason).textSelection(.enabled).accessibilityIdentifier("recovery-hub-failure")
            if let note = pod.executionRecoveryNote, note != reason {
              Text(note).font(.callout).textSelection(.enabled)
            }
          } else { Text(model.explanation(for: pod)).foregroundStyle(.secondary) }
        }
        if model.refreshing { ProgressView("Checking recovery records…").controlSize(.small) }
        if model.observationsDisagree {
          RecoveryNotice(title: "The task changed during inspection", message: "Check status again before choosing a new action.")
            .accessibilityIdentifier("recovery-hub-stale")
        }
        if let pending = model.pendingRoute {
          VStack(alignment: .leading, spacing: 12) {
            RecoveryNotice(title: "First, check the saved decision", message: "A missing response does not prove failure. Opening its recorded outcome does not submit another request.", symbol: "clock")
            Button("Review the recorded outcome") { route = pending }.buttonStyle(.borderedProminent)
              .disabled(model.busy).accessibilityIdentifier("recovery-hub-pending")
          }
        }
        VStack(alignment: .leading, spacing: 7) {
          Text("Recovery options").font(.headline)
          option("Continue work", detail: "Review ways to continue this task.", icon: "arrow.right.circle", destination: .continueWork)
          option("Recover files", detail: "Save selected files to this Mac.", icon: "doc.on.doc", destination: .recoverFiles)
          option("Free storage", detail: "Review retained resources before deletion.", icon: "externaldrive.badge.minus", destination: .freeStorage)
        }
        Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 7) {
          GridRow { Text("Saved work"); Text(model.savedWork) }
          GridRow { Text("Execution"); Text(model.execution) }
          GridRow { Text("Storage"); Text(model.storage) }
        }.font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
        if !model.errors.isEmpty {
          RecoveryNotice(title: "Some observations are unavailable", message: "Unknown does not mean safe to resume or delete.")
        }
        Button("View inspection details…") { showDiagnostics = true }
          .sheet(isPresented: $showDiagnostics) {
            ScrollView {
          VStack(alignment: .leading, spacing: 8) {
            Text("Pod: \(pod.id) · recorded status: \(pod.status.rawValue)")
            if let checkedAt = model.checkedAt { Text("Last inspection: \(checkedAt.formatted())") }
            if let failure = model.failureSummary(for: pod) { Text(failure) }
            if let failure = pod.errorSummary, !failure.isEmpty, failure != model.failureSummary(for: pod) { Text(failure) }
            ForEach(Array(model.errors.enumerated()), id: \.offset) { _, error in Text(error) }
            Text("Each action refreshes its owning policy. This overview does not grant permission or settle unknown execution.")
          }.font(.caption).textSelection(.enabled).padding()
            }
            Button("Done") { showDiagnostics = false }.padding()
          }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }

  private var continueWork: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        RecoverySectionTitle(title: "Continue work", subtitle: "Choose how to continue. Opening a choice does not start it.")
        if !pod.isWorkspace {
          if actions.recoveryFork.available {
            option("Continue in a fresh pod", detail: "Prepare a handoff or review a fresh start.", icon: "arrow.triangle.branch", destination: .freshPod)
          }
          option("Retry checks or fix validation", detail: "Review the failed checks and current retry permission first.", icon: "checkmark.circle", destination: .checks)
          if actions.retainedChecks.available && ([.failed, .reviewRequired].contains(pod.status) || model.retainedChecks.pending != nil) {
            option("Run fresh checks on saved work", detail: "Check an exact saved Git commit in a separate container. No coding or delivery.", icon: "checkmark.seal", destination: .retainedChecks)
          }
          if actions.repairContinuation.available && [.failed, .reviewRequired, .validated].contains(pod.status) {
            option("Use a replacement environment", detail: "Review saved source and software changes. Coding starts only if the actual replacement qualifies.", icon: "wrench.and.screwdriver", destination: .repair)
          }
          if actions.stalledWorkerRecovery.available && [.running, .failed, .reviewRequired].contains(pod.status) {
            option("Inspect and stop a stalled run", detail: "Supported Docker runs only. Retain work and verify the stop before deciding what to do next.", icon: "pause.circle", destination: .stalled)
          }
          if actions.retainedFinalization.available && (RecoveryHubModel.canInspectSandbox(pod) || pod.usesRetainedDockerControls) {
            option("Stop and retain work", detail: "Keep the original environment.", icon: "lock.doc", destination: .finalization, mode: .stopRetain)
            if !pod.usesValidationHeldDockerControls && (pod.prUrl != nil || model.finalization.snapshot?.canCompleteMerged == true) {
              option("Verify an existing merge", detail: "Verify delivery without merging anything.", icon: "checkmark.seal", destination: .finalization, mode: .completeMerged)
            }
          }
        } else { Text("This is an interactive workspace. Agent repair controls do not apply.") }
        Button("Open validation and reports", action: openValidation).controlSize(.small)
      }.frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func option(_ title: String, detail: String, icon: String, destination: RecoveryRoute, mode: RetainedFinalizationMode? = nil) -> some View {
    Button { finalizationChoice = mode; route = destination } label: {
      HStack(alignment: .center, spacing: 12) {
        RecoveryIcon(symbol: icon, tone: destination == .freeStorage ? .destructive : .standard)
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.callout.weight(.semibold))
          Text(detail).font(.callout).foregroundStyle(RecoveryPalette.secondary).fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
        Image(systemName: "chevron.right").font(.caption).foregroundStyle(RecoveryPalette.secondary)
      }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
    }.buttonStyle(RecoveryNavigationStyle()).disabled(!model.canOpen(destination))
      .accessibilityIdentifier("recovery-route-\(destination.rawValue)")
  }

  @ViewBuilder private var evidenceButton: some View {
    if let evidenceAction { Button("Open saved files and evidence", action: evidenceAction) }
  }
  private var evidenceAction: (() -> Void)? {
    guard let onOpenEvidence else { return nil }
    return { dismiss(); onOpenEvidence() }
  }
  private func openValidation() { dismiss(); onOpenValidation() }
}
