import SwiftUI

struct NamedRunnerStagingPreview: View {
    let preview: NamedRunnerStagingAdapter.Preview

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(preview.mode == "real" ? "This MacBook · Real Linux VM" : "Resolved private staging check").font(.headline)
            Text("Device ID: \(preview.target.id)")
            Text("Generation: \(preview.target.generation)")
            Text("Check: \(preview.job.command)")
            Text("Execution platform: \(preview.job.target)")
            Text("Commit: \(preview.job.sha)")
            Text("Source digest: \(preview.job.sourceDigest)")
            Text("Image config: \(preview.job.config)")
            if let recipe = preview.job.recipe { Text("Trusted recipe: \(recipe)") }
        }
        .textSelection(.enabled)
        .accessibilityIdentifier("private-staging-resolved")
    }
}

struct NamedRunnerStagingDetail: View {
    let staging: NamedRunnerStagingStore
    let submission: NamedRunnerStagingAdapter.Submission
    var onClose: (() -> Void)?
    @State private var releaseCandidate: NamedRunnerStagingAdapter.Detail?
    @State private var releasing = false
    @State private var errorMessage: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(staging.isReal ? staging.placementLabel : "Private staging check").font(.title2.weight(.semibold))
                    Spacer()
                    if let onClose { Button("Close", systemImage: "xmark", action: onClose) }
                }
                Group {
                    Text("Attempt: \(submission.id)").accessibilityIdentifier("private-staging-attempt")
                    Text("Request key: \(submission.key)")
                    Text("Device ID: \(submission.target.id)")
                    Text("Generation: \(submission.target.generation)")
                }.textSelection(.enabled)
                if let detail = staging.details[submission.id] {
                    evidence(detail)
                } else {
                    Text(staging.errorMessage ?? "Waiting for controller evidence.")
                }
                if let errorMessage { Text(errorMessage).foregroundStyle(.orange) }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityIdentifier("private-staging-detail")
        .confirmationDialog("Release retained storage?", isPresented: Binding(
            get: { releaseCandidate != nil },
            set: { if !$0 { releaseCandidate = nil } }
        ), titleVisibility: .visible, presenting: releaseCandidate) { detail in
            Button("Authorize deletion", role: .destructive) { release(detail) }
            Button("Cancel", role: .cancel) {}
        } message: { detail in
            Text("Attempt \(detail.attempt) · Receipt \(detail.status.receipt ?? "")")
        }
    }

    @ViewBuilder private func evidence(_ detail: NamedRunnerStagingAdapter.Detail) -> some View {
        let status = detail.status
        if let binding = status.binding, staging.isReal {
            Text("Allocation: \(binding.allocation)").textSelection(.enabled)
            Text("Launch: \(binding.launch)").textSelection(.enabled)
        }
        if staging.isReal {
            Text(status.availability == .revoked ? "Device revoked" : "Private controller connected")
        } else {
            Text("Runner availability: \(status.availability.rawValue.capitalized)")
        }
        Text("Attempt status: \(status.status.rawValue.capitalized) · Controller sequence \(status.sequence)")
        if let infrastructure = detail.infrastructure {
            Text("Infrastructure error · \(infrastructure)").foregroundStyle(.orange)
        } else {
            Text("Check outcome: \(status.outcome.rawValue.capitalized)")
        }
        if let result = detail.checkResult {
            if staging.isReal {
                Text("Commit: \(result.job.sha)").textSelection(.enabled)
                Text("Source digest: \(result.job.sourceDigest)").textSelection(.enabled)
            }
            Text("Exit: \(result.exit)").accessibilityIdentifier("private-staging-exit")
            transcript("Standard output", result.stdout)
            transcript("Standard error", result.stderr)
        }
        Text("Receipt: \(status.receipt ?? "Pending")")
            .textSelection(.enabled).accessibilityIdentifier("private-staging-receipt")
        if let digest = detail.digest { Text("Result digest: \(digest)").textSelection(.enabled) }
        switch status.disk {
        case .none: Text("Storage: No stopped allocation observed")
        case .unknown: Text("Storage: Stop unconfirmed · Allocation kept if created")
        case .retained:
            Text(status.releaseAuthorized ? "Storage: Retained · Awaiting deletion confirmation" : "Storage: Retained")
        case .deleted: Text("Storage: Deleted · Controller confirmed")
        }
        if detail.canRelease {
            Button("Release retained storage…") { releaseCandidate = detail }
                .disabled(releasing)
                .accessibilityIdentifier("private-staging-release")
        }
    }

    private func transcript(_ label: String, _ value: NamedRunnerStagingAdapter.Transcript) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(value.truncated ? "\(label) · Truncated" : label).font(.headline)
            Text(value.text.isEmpty ? "Empty" : value.text).font(.body.monospaced()).textSelection(.enabled)
        }
    }

    private func release(_ detail: NamedRunnerStagingAdapter.Detail) {
        releasing = true
        errorMessage = nil
        Task {
            defer { releasing = false }
            do { try await staging.release(detail) }
            catch { errorMessage = "Release unconfirmed. Check controller storage status." }
            await staging.refresh()
        }
    }
}
