import AppKit
import AutopodClient
import SwiftUI

struct RecoverableWorkButton: View {
  let pod: Pod
  let actions: RecoverableWorkActions
  @State private var open = false

  var body: some View {
    Button("Recover work…") { open = true }
      .controlSize(.small).accessibilityIdentifier("recover-work-open")
      .sheet(isPresented: $open) { RecoverableWorkSheet(pod: pod, actions: actions) }
  }
}

/// This screen is intentionally not a continuation: it never calls the original's controls.
struct RecoverableWorkSheet: View {
  let pod: Pod
  let actions: RecoverableWorkActions
  @Environment(\.dismiss) private var dismiss
  @State private var discovery: RecoverableWorkDiscovery?
  @State private var selected: String?
  @State private var preparation: RecoverableWorkPreparation?
  @State private var receipt: RecoverableWorkReceipt?
  @State private var summary: RecoverableWorkWriter.Summary?
  @State private var error: String?
  @State private var saved: URL?
  @State private var work: Task<Void, Never>?

  private var choice: RecoverableWorkDiscovery.Candidate? { discovery?.candidates.first { $0.id == selected } }
  private var busy: Bool { work != nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text("Recover work").font(.headline)
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
      }.padding(16)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if actions.isCurrent() {
          RecoverySectionTitle(title: "Save an independent copy", subtitle: "This does not restart the worker, rerun checks, or release resources.")
          RecoveryStatusCard(title: "Original task: \(pod.status.label)", symbol: "lock.shield", detail: originalDetail)
          if pod.costUsd > 0 {
            Text("Original recorded cost: USD \(pod.costUsd, specifier: "%.2f"). Not a final bill or a budget for this new task.").font(.caption)
          }
          if let note = pod.executionRecoveryNote {
            Text(note).font(.callout)
          }
          if let discovery {
            DisclosureGroup("Delivery and resource cleanup") {
              VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(discovery.dispositionSummary.enumerated()), id: \.offset) { _, line in
                  Text(verbatim: line).font(.callout)
                }
              }.frame(maxWidth: .infinity, alignment: .leading)
            }
            Text("Saved choices").font(.headline)
            if discovery.externalReferenceCount > 0 {
              Text("\(discovery.externalReferenceCount) external repository reference(s) are not included.").font(.callout)
            }
            if let start = discovery.start { identity("Original starting commit", start) }
            ForEach(discovery.candidates) { candidate in
              VStack(alignment: .leading, spacing: 5) {
                Button {
                  selected = candidate.id
                  resetReview()
                } label: {
                  Label(candidate.title, systemImage: candidate.id == selected ? "largecircle.fill.circle" : "circle")
                }.buttonStyle(.plain).disabled(busy || candidate.blocker != nil)
                  .accessibilityAddTraits(candidate.id == selected ? .isSelected : [])
                  .accessibilityIdentifier("recover-work-choice-\(candidate.id)")
                if let head = candidate.head { identity("Saved commit", head) }
                if let base = candidate.comparisonBase { identity("Compared with", base) }
                if let base = candidate.pinnedBase, base != candidate.comparisonBase { identity("Pinned checks base", base) }
                if let time = candidate.savedAt { Text("Saved \(time) · generation \(candidate.generation)").font(.caption) }
                else if !candidate.isBrief { Text("Save time unknown · generation \(candidate.generation)").font(.caption) }
                if let blocker = candidate.blocker { Text(blocker).font(.callout).foregroundStyle(.secondary) }
                else if let count = candidate.changedCount {
                  Text(count == 0 ? "Verified zero saved changes against this base. Choose Original brief only to save inputs without code." : "\(count) saved path changes. Later or unsaved edits may be missing.")
                    .font(.callout)
                } else if candidate.isBrief {
                  Text("Restart from brief material, not recovered code. \(discovery.inputCount) frozen attachment(s) will be checked separately.").font(.callout)
                }
              }.frame(maxWidth: .infinity, alignment: .leading).recoverySurface()
            }
            if let summary {
              Text("Verified export").font(.headline)
              Text("The packet includes the frozen brief and contract, not Git history, validation results, or launch approval.").font(.callout)
              if let changes = summary.changes, !changes.isEmpty {
                DisclosureGroup("Changed paths (\(changes.count))") {
                  VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(changes.enumerated()), id: \.offset) { _, change in
                      Text("\(change.kind.capitalized): \(change.path)\(modeChange(change))").font(.caption)
                    }
                  }.textSelection(.enabled)
                }
              }
              if !summary.attachments.isEmpty {
                Text("Included attachments: \(summary.attachments.joined(separator: ", "))").font(.callout)
              }
              ForEach(Array(summary.omissions.enumerated()), id: \.offset) { _, item in
                Text("Attachment \(item.index + 1) omitted: \(item.reason)").font(.callout)
              }
            }
            if discovery.launchAvailable == true, let newTask = actions.newTask {
              IndependentRecoverySection(podId: pod.id, candidate: choice, actions: newTask,
                isCurrent: actions.isCurrent)
            } else {
              RecoveryNotice(title: "New task unavailable", message: discovery.launchBlocker.isEmpty
                ? "No current signed-in operator and connection scope is available." : discovery.launchBlocker)
                .accessibilityIdentifier("recover-work-launch-unavailable")
            }
          }
          if let error {
            RecoveryNotice(title: "Recovery unavailable", message: error)
              .accessibilityIdentifier("recover-work-unavailable")
          }
          if let saved {
            Label("Verified and saved to \(saved.path)", systemImage: "checkmark.circle")
              .textSelection(.enabled).accessibilityIdentifier("recover-work-saved")
          }
          } else {
            RecoveryNotice(title: "Recovery review invalidated", message: "The daemon connection or signed-in operator changed. Reopen recovery.")
              .accessibilityIdentifier("recover-work-invalidated")
          }
        }.frame(maxWidth: .infinity, alignment: .leading).padding(20)
      }
      Divider()
      HStack {
        Button("Refresh choices", action: load).disabled(busy || !actions.isCurrent())
        Spacer()
        if busy { ProgressView().controlSize(.small).accessibilityLabel("Checking saved work") }
        if actions.isCurrent(), let choice, choice.blocker == nil, saved == nil {
          if summary != nil {
            Button("Save to this Mac…", action: selectFolder).buttonStyle(.borderedProminent)
              .disabled(busy).accessibilityIdentifier("recover-work-save")
          } else {
            Button("Prepare export", action: prepare).buttonStyle(.borderedProminent)
              .disabled(busy).accessibilityIdentifier("recover-work-prepare")
          }
        }
      }.padding(16)
    }.frame(minWidth: 430, idealWidth: 640, minHeight: 450, idealHeight: 630)
      .tint(DesktopTheme.accent).background(DesktopTheme.canvas)
      .onAppear(perform: load).onDisappear { work?.cancel() }
      .onChange(of: actions.isCurrent()) { _, current in
        if !current { work?.cancel(); discovery = nil; selected = nil; resetReview() }
      }
  }

  private var originalDetail: String {
    guard let owner = discovery?.originalRecovery else {
      return "Existing recovery, approval and custody remain with this task. A saved copy does not prove that the original stopped or passed checks."
    }
    if owner.needsIntegration {
      return "Retained request \(owner.requestId) recorded a candidate that did not include the pinned base for checks. Inspect the existing recovery for its current operation and check status."
    }
    return "Latest retained request: \(owner.requestId). This record does not establish current worker or recovery ownership. Existing recovery and custody are unchanged."
  }
  private func identity(_ label: String, _ hash: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label).font(.caption.weight(.medium))
      Text(hash).font(.caption.monospaced()).textSelection(.enabled)
    }
  }
  private func modeChange(_ change: RecoverableWorkWriter.Change) -> String {
    if let before = change.before, let after = change.after, before != after { return " (mode \(before) → \(after))" }
    return ""
  }
  private func requireCurrent() throws {
    try Task.checkCancellation()
    guard actions.isCurrent() else { throw URLError(.userAuthenticationRequired) }
  }
  private func resetReview() { preparation = nil; receipt = nil; summary = nil; error = nil; saved = nil }
  private func run(_ operation: @escaping @MainActor () async throws -> Void) {
    guard !busy else { return }
    error = nil
    work = Task { @MainActor in
      defer { work = nil }
      do { try requireCurrent(); try await operation() }
      catch is CancellationError { }
      catch DaemonError.notFound { error = "This daemon does not support independent recovery. No linked continuation or live file read was substituted." }
      catch { self.error = actions.isCurrent() ? error.localizedDescription : "The daemon connection or signed-in operator changed. Reopen recovery." }
    }
  }
  private func load() {
    guard !busy else { return }
    discovery = nil; selected = nil; resetReview()
    run {
      let result = try await actions.discover(pod.id)
      try requireCurrent()
      discovery = result
    }
  }
  private func prepare() {
    guard let choice else { return }
    run {
      let request = preparation ?? RecoverableWorkPreparation(candidate: choice)
      preparation = request
      let result = try await actions.prepare(pod.id, request)
      try requireCurrent()
      let export = try await actions.download(pod.id, result)
      try requireCurrent()
      summary = try RecoverableWorkWriter.review(export, receipt: result, candidate: choice)
      receipt = result
    }
  }
  private func selectFolder() {
    guard !busy, actions.isCurrent(), let receipt, let choice, summary != nil else { return }
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true; panel.canChooseFiles = false
    panel.canCreateDirectories = true; panel.allowsMultipleSelection = false
    panel.prompt = "Save verified copy"
    panel.message = "A new private recovery folder will be created. Existing files will not be overwritten."
    guard panel.runModal() == .OK, let folder = panel.url else { return }
    run {
      let export = try await actions.download(pod.id, receipt)
      try requireCurrent()
      saved = try RecoverableWorkWriter.save(export, receipt: receipt, candidate: choice, in: folder, beforeCommit: requireCurrent)
    }
  }
}
