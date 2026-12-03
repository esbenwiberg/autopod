import AutopodClient
import Observation
import SwiftUI

@MainActor @Observable
public final class ValidationRecoveryController {
  public private(set) var state: ValidationRecoveryState?
  public private(set) var isSubmitting = false
  public private(set) var loadError: String?
  public private(set) var requestError: String?
  private var acceptedRequest: ValidationRecoveryRequest?
  private let podId: String
  private let actions: PodActions
  private var revision = 0

  public init(podId: String, actions: PodActions) {
    self.podId = podId
    self.actions = actions
  }

  public var isPending: Bool { isSubmitting || state?.activeAction != nil }

  public var message: String? {
    guard loadError == nil, requestError == nil, let acceptedRequest, let state,
      state.lastError == nil, state.generation == acceptedRequest.expectedGeneration,
      state.validationTimestamp == acceptedRequest.expectedValidationTimestamp,
      state.activeAction == acceptedRequest.action else { return nil }
    return acceptedRequest.action == "fix-validation"
      ? "Repair request accepted. Follow pod activity to confirm admission and worker progress."
      : "Check retry request accepted. No coding worker, publication or merge was requested."
  }

  public var sourceRecoveryCommand: String? {
    guard state?.fixValidation.code == "DELIVERY_RECONCILIATION_REQUIRED"
      || state?.retryChecks.code == "DELIVERY_RECONCILIATION_REQUIRED" else { return nil }
    return "ap source-recovery \(podId) --json"
  }

  public var reconciliationCommand: String? {
    guard state?.fixValidation.code == "VALIDATION_EXECUTION_UNVERIFIED"
      || state?.retryChecks.code == "VALIDATION_EXECUTION_UNVERIFIED" else { return nil }
    return "ap reconcile-validation \(podId) --json"
  }

  public func canRequest(_ action: String) -> Bool {
    guard !isPending, loadError == nil, let state, state.validationTimestamp != nil else { return false }
    return action == "fix-validation" ? state.fixValidation.allowed
      : action == "retry-checks" && state.retryChecks.allowed
  }

  public func refresh() async {
    revision += 1
    let expected = revision
    do {
      let next = try await actions.loadValidationRecovery(podId)
      guard revision == expected, !Task.isCancelled else { return }
      state = next
      loadError = nil
    } catch {
      guard revision == expected, !Task.isCancelled else { return }
      loadError = "Cannot verify recovery eligibility: \(error.localizedDescription)"
    }
  }

  public func request(_ action: String) async {
    guard canRequest(action), let state else { return }
    isSubmitting = true
    revision += 1 // Discard an older poll that was started before this request.
    requestError = nil
    acceptedRequest = nil
    defer { isSubmitting = false }
    do {
      let input = try ValidationRecoveryRequest(action: action, state: state)
      try await actions.requestValidationRecovery(podId, input)
      acceptedRequest = input
    } catch {
      // A lost response is not a reason to repeat the POST. Observe the daemon first.
      requestError = error.localizedDescription
    }
    await refresh()
  }
}

struct ValidationManualActionsPresentation {
  let isCurrent: Bool
  let status: PodStatus
  let checkedDelivery: Bool
  let skipRequested: Bool
  let hasSavedWorktree: Bool
  let compromised: Bool
  let hasUnansweredDecision: Bool
  let hasOrphanedDecision: Bool
  var hasManualDecision = false

  var showSkip: Bool {
    guard isCurrent else { return false }
    if status == .running || status == .validating { return true }
    return checkedDelivery && skipRequested && [.failed, .reviewRequired, .validated].contains(status)
  }

  var showOverride: Bool {
    isCurrent && (status == .failed || status == .reviewRequired
      || (status == .validated && checkedDelivery && hasManualDecision)
      || (!checkedDelivery && hasOrphanedDecision))
  }

  var canOverride: Bool {
    showOverride && (!checkedDelivery || (hasSavedWorktree && !compromised && !hasUnansweredDecision))
  }
}

struct ValidationRecoveryControls: View {
  let podId: String
  let status: String
  let actions: PodActions
  let blocker: String?
  let hasPastEvidence: Bool
  @State private var controller: ValidationRecoveryController
  @State private var isShowingDetails = false

  init(podId: String, status: String, actions: PodActions, blocker: String? = nil, hasPastEvidence: Bool = false) {
    self.podId = podId
    self.status = status
    self.actions = actions
    self.blocker = blocker?.isEmpty == false ? blocker : nil
    self.hasPastEvidence = hasPastEvidence
    _controller = State(initialValue: ValidationRecoveryController(podId: podId, actions: actions))
  }

  private var recoveryError: String? {
    controller.requestError ?? controller.loadError ?? controller.state?.lastError?.message
  }

  private var shortStatus: String? {
    if recoveryError != nil { return "Open details to see what happened." }
    if controller.isPending { return "Waiting for the recovery request." }
    if controller.state == nil { return "Checking available actions…" }
    if controller.canRequest("retry-checks") || controller.canRequest("fix-validation") { return nil }
    return controller.state?.retryChecks.reason ?? controller.state?.fixValidation.reason
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Image(systemName: blocker != nil || recoveryError != nil ? "exclamationmark.triangle.fill" : "arrow.clockwise.circle")
          .foregroundStyle(blocker != nil || recoveryError != nil ? Color.orange : Color.secondary)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
          Text(recoveryError != nil ? "Recovery needs attention" : blocker != nil ? "Current blocker" : "Validation recovery")
            .font(.subheadline.weight(.semibold))
          if let shortStatus {
            Text(shortStatus).font(.caption).foregroundStyle(.secondary).lineLimit(1)
          }
        }
        Spacer(minLength: 4)
        Button { isShowingDetails = true } label: {
          Label("Details", systemImage: "info.circle")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .accessibilityIdentifier("validation.recoveryDetails")
      }
      HStack(spacing: 8) {
        Button {
          Task { await controller.request("fix-validation") }
        } label: {
          Label(controller.state?.activeAction == "fix-validation" ? "Fix requested…" : "Fix validation",
                systemImage: "wand.and.stars")
        }
        .buttonStyle(.bordered)
        .disabled(!controller.canRequest("fix-validation"))
        .help(controller.state?.fixValidation.reason ?? "Ask the worker to repair failed checks, then follow normal validation and delivery policy. Existing retry permissions and budgets apply.")
        .accessibilityIdentifier("validation.fix")

        Button {
          Task { await controller.request("retry-checks") }
        } label: {
          Label(controller.state?.activeAction == "retry-checks" ? "Retry requested…" : "Retry checks",
                systemImage: "arrow.clockwise")
        }
        .buttonStyle(.bordered)
        .disabled(!controller.canRequest("retry-checks"))
        .help(controller.state?.retryChecks.reason ?? "Run checks again without starting a coding worker or requesting delivery.")
        .accessibilityIdentifier("validation.retryChecks")

        if controller.isPending { ProgressView().controlSize(.small) }
        Spacer(minLength: 0)
        Button { Task { await controller.refresh() } } label: {
          Label("Refresh eligibility", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
        }
        .buttonStyle(.borderless)
        .disabled(controller.isSubmitting)
        .help("Refresh recovery eligibility")
        .accessibilityLabel("Refresh recovery eligibility")
      }
      .controlSize(.small)
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 10))
    .sheet(isPresented: $isShowingDetails) { detailsSheet }
    .task(id: "\(podId).\(status)") {
      while !Task.isCancelled {
        await controller.refresh()
        do { try await Task.sleep(for: .seconds(controller.isPending ? 2 : 10)) }
        catch { return }
      }
    }
  }

  private var detailsSheet: some View {
    ValidationDiagnosticSheet(title: "Validation recovery details") {
      if let blocker {
        detail("Current blocker", blocker)
          .accessibilityIdentifier("validation.blockerText")
        if hasPastEvidence {
          Text("Earlier check results are separate from this blocker.")
            .foregroundStyle(.secondary)
        }
      }
      if let error = recoveryError { detail("Recovery error", error) }
      if let message = controller.message { detail("Request status", message) }
      detail("Recovery actions", "Fix validation asks a worker to repair failed checks. Retry checks runs checks without a coding worker. Existing retry permissions and limits still apply.")
      if !controller.isPending, let state = controller.state {
        if let reason = state.fixValidation.reason { detail("Fix validation", reason) }
        if let reason = state.retryChecks.reason, reason != state.fixValidation.reason {
          detail("Retry checks", reason)
        }
        if let command = controller.sourceRecoveryCommand {
          detail("Inspect the recorded source", "An approval rewrite owns this source. Inspect its recorded candidate and checks first. Finalize retained work may stop work or verify an existing merge; it does not repair, push or merge the PR.")
          Text(command).font(.system(.caption, design: .monospaced))
            .accessibilityIdentifier("validation.rewriteInspection")
        }
        if let command = controller.reconciliationCommand {
          detail("Verify execution termination", "Inspect the exact validation evidence and retain the original resource and reports. Inspection does not resume or delete anything. Budget and retry permission do not settle an unknown execution.")
          Text(command).font(.system(.caption, design: .monospaced))
        }
        if state.fixValidation.code?.hasPrefix("TASK_RETRY") == true
          || state.retryChecks.code?.hasPrefix("TASK_RETRY") == true
          || state.lastError?.code == "RECOVERY_NOT_STARTED" {
          DisclosureGroup("Review retry authorization") {
            TaskRetryCard(podId: podId, status: status, actions: actions, stage: "worker")
            TaskRetryCard(podId: podId, status: status, actions: actions)
          }
        }
      }
    }
  }

  private func detail(_ title: String, _ text: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).fontWeight(.semibold)
      Text(text).foregroundStyle(.secondary)
    }
  }
}

struct ValidationDiagnosticSheet<Details: View>: View {
  @Environment(\.dismiss) private var dismiss
  let title: String
  @ViewBuilder let details: Details

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text(title).font(.headline).accessibilityAddTraits(.isHeader)
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
      }
      .padding(16)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 14) { details }
          .font(.callout)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(16)
      }
    }
    .frame(minWidth: 450, idealWidth: 600, minHeight: 250, idealHeight: 400)
  }
}
