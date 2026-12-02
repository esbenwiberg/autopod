import AutopodClient
import SwiftUI

struct IndependentRecoverySection: View {
  let podId: String
  let candidate: RecoverableWorkDiscovery.Candidate?
  let actions: IndependentRecoveryActions
  let isCurrent: @MainActor @Sendable () -> Bool

  @State private var scope = ""
  @State private var taskTokens = ""
  @State private var reviewerTokens = ""
  @State private var retries = ""
  @State private var preview: IndependentRecoveryReview?
  @State private var accepted = false
  @State private var decision: IndependentRecoveryDecision?
  @State private var receipt: IndependentRecoveryLaunchReceipt?
  @State private var held = false
  @State private var failure: String?
  @State private var work: Task<Void, Never>?

  init(podId: String, candidate: RecoverableWorkDiscovery.Candidate?, actions: IndependentRecoveryActions,
    isCurrent: @escaping @MainActor @Sendable () -> Bool, draft: IndependentRecoveryReviewRequest? = nil) {
    self.podId = podId
    self.candidate = candidate
    self.actions = actions
    self.isCurrent = isCurrent
    _scope = State(initialValue: draft?.scope ?? "")
    _taskTokens = State(initialValue: draft.map { String($0.taskTokens) } ?? "")
    _reviewerTokens = State(initialValue: draft.map { String($0.reviewerTokens) } ?? "")
    _retries = State(initialValue: draft.map { String($0.validationRetries) } ?? "")
  }

  private var draft: IndependentRecoveryReviewRequest? {
    guard let candidate, candidate.blocker == nil,
      let task = Int(taskTokens), (1...100_000_000).contains(task),
      let reviewer = Int(reviewerTokens), (1...task).contains(reviewer),
      let retries = Int(retries), (0...9).contains(retries),
      !scope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      scope.utf8.count <= 20_000
    else { return nil }
    return .init(candidate: candidate, scope: scope, taskTokens: task, reviewerTokens: reviewer,
      validationRetries: retries)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      RecoverySectionTitle(title: "Start a new task", subtitle: "Separate from export. The original task, holds and compute remain unchanged. A new task may incur concurrent charges or produce a conflicting pull request.")
      if let receipt {
        Text("New task admitted: \(receipt.podId)").font(.headline)
          .textSelection(.enabled).accessibilityIdentifier("recover-new-admitted")
        Text("Admission is not check completion or approval. Look for this exact task in the fleet.").font(.callout)
      } else if let decision {
        Text("Admission not yet confirmed. Observe this request; do not launch it again.").font(.callout)
        Text(decision.requestId).font(.caption.monospaced()).textSelection(.enabled)
        Button("Observe exact request") { observe(decision) }
          .disabled(work != nil).accessibilityIdentifier("recover-new-observe")
      } else if !held, let preview {
        reviewed(preview)
        Toggle("I approve this exact new task, source, destination and limits.", isOn: $accepted)
          .accessibilityIdentifier("recover-new-authorize")
        HStack {
          Button("Edit review") { self.preview = nil; accepted = false }
          Button("Confirm new task") { confirm(preview) }
            .buttonStyle(.borderedProminent).disabled(!accepted || work != nil)
            .accessibilityIdentifier("recover-new-confirm")
        }
      } else if !held, let candidate, candidate.blocker == nil {
        Text(candidate.isBrief ? "Restart from brief at a reviewed normal base; no saved changes will be used." : "Use this exact saved commit. Saved changes must pass the new task’s own checks and review.").font(.callout)
        Text("Explicit new scope").font(.caption.weight(.medium))
        TextEditor(text: $scope).frame(minHeight: 65).accessibilityLabel("Explicit new scope")
          .accessibilityIdentifier("recover-new-scope")
        TextField("Task token ceiling (hard)", text: $taskTokens).accessibilityIdentifier("recover-new-task-tokens")
        TextField("Reviewer token ceiling", text: $reviewerTokens).accessibilityIdentifier("recover-new-reviewer-tokens")
        TextField("Extra validation attempts (0–9)", text: $retries).accessibilityIdentifier("recover-new-retries")
        Button(candidate.isBrief ? "Review restart from brief" : "Review new task from saved copy", action: review)
          .disabled(draft == nil || work != nil).accessibilityIdentifier("recover-new-review")
      } else if !held {
        Text("Select an available exact saved copy or explicitly select Original brief only.").font(.callout)
      }
      if let failure {
        RecoveryNotice(title: decision == nil ? "New task unavailable" : "Exact request not confirmed",
          message: failure)
          .accessibilityIdentifier("recover-new-error")
      }
    }.frame(maxWidth: .infinity, alignment: .leading).recoverySurface()
      .onAppear(perform: loadJournal)
      .onDisappear { work?.cancel() }
      .onChange(of: candidate?.digest) { _, _ in
        work?.cancel(); preview = nil; accepted = false
        if decision == nil { failure = nil }
      }
  }

  private func reviewed(_ preview: IndependentRecoveryReview) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(preview.mode == "brief" ? "Pinned normal base, no recovered code" : "Exact saved code").font(.headline)
      Text(preview.scope).textSelection(.enabled)
      if let brief = preview.originalBrief {
        DisclosureGroup("Original frozen brief (reference only)") { Text(brief) }
      }
      Text("Repository: \(preview.repository)")
      Text("New branch: \(preview.branch)")
      Text("Checkout commit: \(preview.head)")
      Text("Checkout tree: \(preview.tree)")
      Text("Target: \(preview.baseBranch) @ \(preview.base)")
      Text("Runner: \(preview.platform) • \(preview.qualification)")
      Text("Profile: \(preview.profileName) • \(preview.runtime) / \(preview.model)")
      Text("Checks: \(preview.checks.joined(separator: ", ")); separate review and human PR approval.")
      if let contract = preview.contract {
        DisclosureGroup("Unchanged contract: \(contract.title)") {
          ForEach(contract.scenarios, id: \.id) { scenario in
            Text("\(scenario.id): Given \(scenario.given.joined(separator: "; ")); when \(scenario.when.joined(separator: "; ")); then \(scenario.then.joined(separator: "; "))")
          }
          ForEach(contract.humanReview, id: \.id) { item in Text("Human review: \(item.criterion)") }
        }
      }
      ForEach(preview.requiredFacts, id: \.id) { fact in
        Text("\(fact.id): \(fact.command) → \(fact.artifact.path) (\(fact.artifact.change))")
      }
      ForEach(preview.attachments, id: \.path) { input in
        Text("Required input: \(input.path) · \(input.sha256)")
      }
      Text("Hard task ceiling: \(preview.taskTokens) tokens • reviewer ceiling: \(preview.reviewerTokens) tokens • extra validation attempts: \(preview.validationRetries)")
      Text("No automatic budget extensions. Limits are not a price quote. Review expires \(preview.expiresAt).")
    }.font(.callout).textSelection(.enabled).accessibilityIdentifier("recover-new-preview")
  }

  private func requireCurrent() throws {
    try Task.checkCancellation()
    guard isCurrent() else { throw URLError(.userAuthenticationRequired) }
  }
  private func loadJournal() {
    do {
      try requireCurrent()
      decision = try actions.journal(for: podId).load()
    } catch {
      held = true
      failure = error.localizedDescription
    }
  }
  private func run(_ operation: @escaping @MainActor () async throws -> Void) {
    guard work == nil, isCurrent() else { return }
    failure = nil
    work = Task { @MainActor in
      defer { work = nil }
      do { try requireCurrent(); try await operation() }
      catch is CancellationError { }
      catch { if isCurrent() { failure = error.localizedDescription } }
    }
  }
  private func review() {
    guard let draft else { return }
    run {
      let result = try await actions.review(podId, draft)
      try requireCurrent()
      try result.validate(podId: podId, request: draft)
      guard self.draft == draft, result.mode == "brief" ||
        (result.head == candidate?.head && result.tree == candidate?.tree) else {
        throw URLError(.badServerResponse)
      }
      preview = result; accepted = false
    }
  }
  private func confirm(_ review: IndependentRecoveryReview) {
    guard accepted, decision == nil, let draft, preview?.digest == review.digest,
      (try? review.validate(podId: podId, request: draft)) != nil else { return }
    run {
      let exact = review.decision
      do {
        try actions.journal(for: podId).save(exact, requireNew: true)
      } catch {
        loadJournal()
        throw error
      }
      decision = exact; preview = nil; accepted = false
      try requireCurrent()
      let result = try await actions.confirm(podId, exact)
      try requireCurrent()
      try result.validate(original: podId, decision: exact)
      receipt = result
    }
  }
  private func observe(_ decision: IndependentRecoveryDecision) {
    run {
      let result = try await actions.observe(podId, decision)
      try requireCurrent()
      try result.validate(original: podId, decision: decision)
      receipt = result
    }
  }
}
