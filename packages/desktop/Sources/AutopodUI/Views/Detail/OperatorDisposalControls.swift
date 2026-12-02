import SwiftUI

/// Available independently of lifecycle, recovery eligibility and archive visibility.
struct OperatorDisposalControls: View {
    let pod: Pod
    let actions: PodActions
    @State private var confirmDelete = false
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if pod.operatorDisposal?.intent != "azure-sandbox-kill" {
                HStack {
                    Button(pod.executionTarget == "sandbox" ? "Kill…" : "Kill") { Task { await actions.kill(pod.id) } }
                        .help(pod.executionTarget == "sandbox"
                              ? "Preview Azure sandboxes and confirm permanent loss of sandbox-only files and reports."
                              : "Request stop and retain files. Completion requires independent confirmation.")
                    Button("Delete…", role: .destructive) { confirmDelete = true }
                }
            }
            OperatorDisposalReceiptView(pod: pod, actions: actions)
        }
        .confirmationDialog("Permanently discard unpublished resources for \(pod.id)?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Acknowledge data loss and request Delete", role: .destructive) {
                Task { await actions.delete(pod.id) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Delete requests stop and permanent discard of this exact pod’s unpublished files and resources. History remains. Acceptance clears attention immediately; unknown or partial cleanup remains pending. Already admitted external effects require reconciliation.")
        }
    }
}

struct OperatorDisposalReceiptView: View {
    let pod: Pod
    let actions: PodActions
    @State private var observing = false
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let receipt = pod.operatorDisposal {
                Text(receipt.intent == "azure-sandbox-kill"
                     ? (receipt.state == "sandbox_deleted" ? "Azure sandboxes deleted" : "Azure Kill · Needs attention")
                     : "History/Recovery · \(receipt.intent.capitalized) · \(receipt.state)")
                    .font(.caption).textSelection(.enabled)
                Text("Request \(receipt.requestKey) · generation \(receipt.generation)").font(.caption)
                ForEach(Array((receipt.resources ?? []).enumerated()), id: \.offset) { _, resource in
                    Text("\(resource.kind) \(resource.id) · \(resource.observedAbsent ? "confirmed absent" : resource.observedStopped ? "confirmed stopped" : "cleanup pending")")
                        .font(.caption).textSelection(.enabled)
                }
                ForEach(Array(receipt.diagnostics.enumerated()), id: \.offset) { _, diagnostic in
                    Text(diagnostic).font(.caption).textSelection(.enabled)
                }
                if pod.hasPendingAzureKill {
                    Button("Check Azure deletion") {
                        observing = true
                        Task {
                            await actions.observeDisposal(pod.id, receipt.requestKey)
                            observing = false
                        }
                    }
                    .disabled(observing)
                }
            }
        }
    }
}
