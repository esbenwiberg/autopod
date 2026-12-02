import AutopodClient
import SwiftUI

public struct ReviewerBudgetActions: Sendable {
  let scope: UUID
  let load: @MainActor @Sendable (String) async throws -> ReviewerBudgetSnapshot
  let increase: @MainActor @Sendable (String, ReviewerBudgetIncrease) async throws -> ReviewerBudgetReceipt

  public init(
    scope: UUID,
    load: @escaping @MainActor @Sendable (String) async throws -> ReviewerBudgetSnapshot,
    increase: @escaping @MainActor @Sendable (String, ReviewerBudgetIncrease) async throws -> ReviewerBudgetReceipt
  ) {
    self.scope = scope
    self.load = load
    self.increase = increase
  }
}

@MainActor @Observable
final class ReviewerBudgetModel {
  private(set) var snapshot: ReviewerBudgetSnapshot?
  private(set) var loadError: String?
  private(set) var message: String?
  private(set) var busy = false
  private var unconfirmed: ReviewerBudgetIncrease?
  let podId: String

  init(podId: String) { self.podId = podId }

  func refresh(_ actions: ReviewerBudgetActions) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    await load(actions)
  }

  func submit(_ decision: ReviewerBudgetIncrease, actions: ReviewerBudgetActions) async {
    guard !busy, unconfirmed == nil, let snapshot, snapshot.canIncrease,
          decision.expectedGeneration == snapshot.generation,
          decision.expectedLimit == snapshot.effectiveLimit,
          decision.expectedEvidenceHash == snapshot.evidenceHash else {
      message = "Reviewer budget changed. Refresh it before confirming an increase."
      return
    }
    busy = true
    defer { busy = false }
    self.snapshot = nil
    message = nil
    do {
      let receipt = try await actions.increase(podId, decision)
      guard receipt.matches(podId: podId, decision: decision) else {
        throw DaemonError.decodingError("Reviewer budget receipt does not match the confirmed increase")
      }
      message = "Reviewer limit increased. Validation has not been restarted."
    } catch DaemonError.serverError(let status, let reason) where (400...499).contains(status) {
      message = "Increase not accepted: \(reason)"
    } catch DaemonError.badRequest(let reason) {
      message = "Increase not accepted: \(reason)"
    } catch {
      unconfirmed = decision
      message = "Increase not confirmed. Refresh the reviewer budget before another request."
    }
    // Observe the server after any result. Never replay a POST in response to a lost receipt.
    await load(actions)
  }

  private func load(_ actions: ReviewerBudgetActions) async {
    do {
      let latest = try await actions.load(podId)
      try Task.checkCancellation()
      guard latest.podId == podId else {
        throw DaemonError.decodingError("Reviewer budget belongs to a different pod")
      }
      snapshot = latest
      loadError = nil
      if let decision = unconfirmed {
        message = latest.revision?.matches(podId: podId, decision: decision) == true
          ? "Reviewer limit increased. Validation has not been restarted."
          : "Previous increase not confirmed. Check the current limit before submitting again."
        unconfirmed = nil
      }
    } catch {
      snapshot = nil
      if Task.isCancelled { return }
      if case DaemonError.notFound = error {
        loadError = "Reviewer budget is unavailable on this daemon or pod."
      } else {
        loadError = "Couldn’t load reviewer budget: \(error.localizedDescription)"
      }
    }
  }
}

struct ReviewerBudgetPresentation {
  let limit: Int
  let exhausted: Bool
  let usageLabel: String
  let usageHold: String?

  init?(_ snapshot: ReviewerBudgetSnapshot) {
    guard let limit = snapshot.effectiveLimit else { return nil }
    self.limit = limit
    self.exhausted = snapshot.recordedTokens >= limit
    self.usageLabel = "\(snapshot.recordedTokens.formatted()) of \(limit.formatted()) reviewer tokens recorded"
    if !snapshot.usageIsComplete {
      usageHold = "Reviewer usage is not fully settled. An increase is unavailable until it is reconciled."
    } else if !snapshot.canIncrease {
      usageHold = "This reviewer allowance cannot be increased with the recorded usage evidence."
    } else {
      usageHold = nil
    }
  }
}

struct ReviewerBudgetPanel: View {
  let pod: Pod
  let actions: ReviewerBudgetActions
  @State private var model: ReviewerBudgetModel
  @State private var draft: Draft?

  private struct Draft: Identifiable {
    let id = UUID()
    let snapshot: ReviewerBudgetSnapshot
  }

  init(pod: Pod, actions: ReviewerBudgetActions) {
    self.pod = pod
    self.actions = actions
    _model = State(initialValue: ReviewerBudgetModel(podId: pod.id))
  }

  private var canRequestIncrease: Bool {
    pod.fleetArchivedAt == nil && [.paused, .failed, .validated, .reviewRequired].contains(pod.status)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let snapshot = model.snapshot, let presentation = ReviewerBudgetPresentation(snapshot) {
        VStack(alignment: .leading, spacing: 6) {
          HStack {
            Label("Reviewer token limit", systemImage: "gauge.with.dots.needle.67percent")
              .font(.callout.weight(.semibold))
            Spacer()
            if snapshot.canIncrease && canRequestIncrease {
              Button("Increase reviewer limit…") { draft = Draft(snapshot: snapshot) }
                .disabled(model.busy)
                .accessibilityIdentifier("reviewer-budget-increase")
            }
            refreshButton
          }
          Text(presentation.usageLabel).font(.caption.monospacedDigit())
          if presentation.exhausted {
            Text("Limit reached. Another reviewer can’t start under this allowance.")
              .font(.caption.weight(.semibold)).foregroundStyle(.orange)
          }
          if let hold = presentation.usageHold {
            Text(hold).font(.caption).foregroundStyle(.secondary)
          } else if presentation.exhausted && !canRequestIncrease && pod.fleetArchivedAt == nil {
            Text("Increases are available only for eligible settled pods.")
              .font(.caption).foregroundStyle(.secondary)
          }
          feedback
        }
        .padding(12)
        .background((presentation.exhausted ? Color.orange : Color.secondary).opacity(0.08),
                    in: RoundedRectangle(cornerRadius: 8))
        .accessibilityIdentifier("reviewer-budget-panel")
      } else if model.snapshot == nil || model.message != nil {
        HStack {
          if model.busy || (model.snapshot == nil && model.loadError == nil) {
            ProgressView().controlSize(.small).accessibilityLabel("Loading reviewer budget")
          }
          feedback
          Spacer(minLength: 0)
          if model.loadError != nil && !model.busy { refreshButton }
        }
      }
    }
    .task { await model.refresh(actions) }
    .onChange(of: pod.status) { _, _ in
      draft = nil
      Task { await model.refresh(actions) }
    }
    .sheet(item: $draft) { draft in
      ReviewerBudgetIncreaseSheet(snapshot: draft.snapshot, requestId: draft.id.uuidString) { decision in
        self.draft = nil
        guard canRequestIncrease else { return }
        Task { await model.submit(decision, actions: actions) }
      }
    }
  }

  private var refreshButton: some View {
    Button { Task { await model.refresh(actions) } } label: {
      Image(systemName: "arrow.clockwise")
    }
    .buttonStyle(.borderless)
    .accessibilityLabel("Refresh reviewer budget")
    .disabled(model.busy)
  }

  @ViewBuilder private var feedback: some View {
    if let message = model.message { Text(message).font(.caption).foregroundStyle(.secondary) }
    if let error = model.loadError { Text(error).font(.caption).foregroundStyle(.secondary) }
  }
}

private struct ReviewerBudgetIncreaseSheet: View {
  let snapshot: ReviewerBudgetSnapshot
  let requestId: String
  let onConfirm: (ReviewerBudgetIncrease) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var limit = ""
  @State private var reason = ""
  @State private var retainsUsage = false

  private var decision: ReviewerBudgetIncrease? {
    guard let value = Int(limit.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
    return ReviewerBudgetIncrease(snapshot: snapshot, limit: value, reason: reason,
                                  retainsUsage: retainsUsage, requestId: requestId)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Increase reviewer limit").font(.headline)
      if let presentation = ReviewerBudgetPresentation(snapshot) {
        Text(presentation.usageLabel)
        let minimum = max(presentation.limit, snapshot.recordedTokens)
        Text("Enter a whole number above \(minimum.formatted()). This does not change the task token limit or restart validation.")
          .font(.callout).foregroundStyle(.secondary)
      }
      TextField("New reviewer limit", text: $limit)
      TextField("Reason (at least 10 characters)", text: $reason, axis: .vertical)
        .lineLimit(2...4)
      Toggle("Keep all recorded reviewer usage", isOn: $retainsUsage)
      HStack {
        Spacer()
        Button("Cancel", role: .cancel) { dismiss() }
        Button("Confirm increase") {
          if let decision { onConfirm(decision) }
        }
        .keyboardShortcut(.defaultAction)
        .disabled(decision == nil)
      }
    }
    .padding(20)
    .frame(width: 440)
  }
}
