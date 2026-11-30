import SwiftUI

struct NamedRunnerPlacementPicker: View {
    let fixtures: NamedRunnerFixtures
    @Binding var runnerID: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("Placement", selection: $runnerID) {
                Text("Use launch execution settings").tag(nil as String?)
                ForEach(fixtures.runners) { runner in
                    Text(fixtures.label(for: runner.id)).tag(Optional(runner.id))
                }
                Text(fixtures.label(for: fixtures.vectors.unknownRunnerId))
                    .tag(Optional(fixtures.vectors.unknownRunnerId))
            }
            .accessibilityIdentifier("sample-runner-placement")
            if let runnerID {
                if let reason = fixtures.blockedReason(for: runnerID) {
                    Text(reason).foregroundStyle(.orange)
                } else {
                    Text("Compatible · Offline attempts queue for this runner ID.")
                        .foregroundStyle(.secondary)
                }
            }
        }
    }
}

struct NamedRunnerResolvedView: View {
    let fixtures: NamedRunnerFixtures
    let preview: NamedRunnerFixtures.Preview

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Resolved staging check").font(.headline)
            Text("Placement: \(fixtures.label(for: preview.runnerID))")
            Text("Check: \(preview.check.id)")
            Text("Execution platform: \(preview.check.platform)")
            Text("Commit: \(preview.check.commit)")
            Text("Image config: \(preview.check.image)")
        }
        .textSelection(.enabled)
    }
}

struct NamedRunnerAttemptDetail: View {
    let fixtures: NamedRunnerFixtures
    let attempt: NamedRunnerFixtures.Attempt
    var onClose: (() -> Void)?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text("Staging check · Sample data").font(.title2.weight(.semibold))
                    Spacer()
                    if let onClose { Button("Close", systemImage: "xmark", action: onClose) }
                }
                Text("Attempt: \(attempt.id)").textSelection(.enabled)
                NamedRunnerResolvedView(fixtures: fixtures, preview: attempt.preview)
                Text("Runner availability: \(attempt.state.availability.rawValue.capitalized)")
                Text("Attempt status: \(attempt.state.status.rawValue.capitalized)")
                Text("Check outcome: \(attempt.state.outcome.rawValue.capitalized)")
                Text("Receipt: \(attempt.state.receipt ?? "None yet")").textSelection(.enabled)
                if attempt.state.disk == .retained {
                    Text("Disk: Retained · Unreleased")
                    Text("Disk release is unavailable in sample data.").foregroundStyle(.secondary)
                } else {
                    Text("Disk: \(attempt.state.disk.rawValue.capitalized)")
                }
                if let label = fixtures.nextEventLabel(for: attempt) {
                    Button(label) { fixtures.advance(attempt.id) }
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityIdentifier("sample-staging-detail")
    }
}
