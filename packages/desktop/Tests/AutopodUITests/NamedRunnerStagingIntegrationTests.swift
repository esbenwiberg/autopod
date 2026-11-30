import Foundation
import SwiftUI
import Testing
@testable import AutopodUI

@Suite(.enabled(if: ProcessInfo.processInfo.environment["AUTOPOD_STAGING_TEST_NODE"] != nil))
@MainActor struct NamedRunnerStagingIntegrationTests {
    @Test(arguments: [false, true])
    func reconcilesRealControllerEvidenceAfterStoreReopen(fail: Bool) async throws {
        let node = try #require(ProcessInfo.processInfo.environment["AUTOPOD_STAGING_TEST_NODE"])
        let harness = try Harness(node: node, fail: fail)
        defer { harness.close() }
        let path = try await harness.endpoint()

        let first = store(path)
        await first.refresh()
        let selected = try #require(first.target)
        #expect(UUID(uuidString: selected.id) != nil)
        #expect(UUID(uuidString: selected.generation) != nil)
        var draft = NamedRunnerStagingStore.Draft()
        await #expect(throws: NamedRunnerStagingAdapter.Failure.self) {
            try await first.resolve(draft)
        }
        draft.target = selected
        await #expect(throws: NamedRunnerStagingAdapter.Failure.self) {
            try await first.resolve(draft, check: "ordinary coding task")
        }
        await #expect(throws: NamedRunnerStagingAdapter.Failure.self) {
            try await first.resolve(draft, placement: "local")
        }
        let preview = try await first.resolve(draft)
        #expect(preview.target == selected)
        #expect(preview.job.command == "pr-test-report-v1")
        draft.setPreview(preview)
        var changed = draft
        changed.target = nil
        await #expect(throws: NamedRunnerStagingAdapter.Failure.self) {
            try await first.submit(changed)
        }
        let attempt = try await first.submit(draft)

        // Fresh store has no in-memory launch state. Reconcile by reading the controller.
        let reopened = store(path)
        let delivered = try await wait(in: reopened, for: attempt) { $0.checkResult != nil }
        #expect(reopened.attempts.count == 1)
        #expect(reopened.attempts.first?.key == draft.key)
        #expect(reopened.attempts.first?.target == selected)
        #expect(try await reopened.submit(draft) == attempt)
        let result = try #require(delivered.checkResult)
        let receipt = try #require(delivered.status.receipt)
        #expect(result.exit == (fail ? 1 : 0))
        #expect(result.stdout.text == (fail ? "" : "Synthetic check passed\n"))
        #expect(result.stderr.text == (fail ? "Synthetic check failed\n" : ""))
        #expect(delivered.status.outcome == (fail ? .failed : .passed))
        #expect(delivered.status.disk == .retained)
        #expect(delivered.canRelease)

        let reopenedAgain = store(path)
        let beforeRelease = try await wait(in: reopenedAgain, for: attempt) { $0.canRelease }
        #expect(beforeRelease.status.receipt == receipt)
        #expect(beforeRelease.result?.bytes == delivered.result?.bytes)
        try await reopenedAgain.release(beforeRelease)
        let deleted = try await wait(in: reopenedAgain, for: attempt) { $0.status.disk == .deleted }
        #expect(deleted.status.receipt == receipt)
        #expect(deleted.result?.bytes == delivered.result?.bytes)
        #expect(!deleted.canRelease)
        #expect(reopenedAgain.attempts.count == 1)

        harness.close()
        await reopenedAgain.refresh()
        #expect(reopenedAgain.details.isEmpty)
        #expect(reopenedAgain.errorMessage != nil)
        await #expect(throws: NamedRunnerStagingAdapter.Failure.self) {
            try await reopenedAgain.submit(draft)
        }
    }

    @Test
    func realModeRejectsReachableSyntheticSocket() async throws {
        let node = try #require(ProcessInfo.processInfo.environment["AUTOPOD_STAGING_TEST_NODE"])
        let harness = try Harness(node: node, fail: false)
        defer { harness.close() }
        let path = try await harness.endpoint()
        let control = store(path)
        await control.refresh()
        let target = try #require(control.target)
        let real = NamedRunnerStagingAdapter(socketPath: path, real: true)
        let local = NamedRunnerStagingStore(adapter: real)
        #expect(local.placementLabel == "This MacBook · Real Linux VM")
        #expect(control.placementLabel == "Private simulated check")
        await #expect(throws: NamedRunnerStagingAdapter.Failure.invalidEvidence) {
            try await real.preview(target: target, check: NamedRunnerStagingAdapter.check, placement: "named-runner")
        }
        await local.refresh()
        #expect(local.target == nil)
        #expect(local.errorMessage != nil)
        #expect(control.attempts.isEmpty)
    }

    @Test
    func realComposerPreviewsThenRunsAndPresentsVerifiedFailure() async throws {
        let node = try #require(ProcessInfo.processInfo.environment["AUTOPOD_STAGING_TEST_NODE"])
        let harness = try Harness(node: node, fail: false, real: true)
        defer { harness.close() }
        let path = try await harness.endpoint()
        let staging = NamedRunnerStagingStore(adapter: NamedRunnerStagingAdapter(socketPath: path, real: true))
        await staging.refresh()
        _ = try #require(staging.target)
        #expect(staging.attempts.isEmpty)

        let fixture = LaunchComposerFixture()
        var actions = fixture.actions
        actions.namedRunnerStaging = staging
        var created: String?
        let composer = LaunchComposerHost(
            ComposableCreatePodSheet(isPresented: fixture.presentation, actions: actions,
                onCreated: { created = $0 }),
            width: 1280)
        defer { composer.close() }
        try await composer.wait { composer.enabled("private-staging-preview") }
        #expect(composer.containsText("This MacBook · Real Linux VM"))
        #expect(!composer.enabled("private-staging-submit"))
        try composer.press("private-staging-preview")
        try await composer.wait { composer.has("private-staging-resolved") && composer.enabled("private-staging-submit") }
        #expect(composer.containsText(NamedRunnerStagingAdapter.baseline))
        #expect(composer.containsText(NamedRunnerStagingAdapter.config))
        await staging.refresh()
        #expect(staging.attempts.isEmpty)

        try composer.press("private-staging-submit")
        try await composer.wait { created != nil }
        let attempt = try #require(created)
        let delivered = try await wait(in: staging, for: attempt) { $0.canRelease }
        #expect(staging.attempts.count == 1)
        #expect(fixture.resolutions.isEmpty && fixture.launches.isEmpty)
        #expect(delivered.checkResult?.exit == 17)
        #expect(delivered.checkResult?.stderr.text == String(repeating: "b", count: 1024))
        let submission = try #require(staging.attempts.first)
        let receipt = try #require(delivered.status.receipt)
        let detail = LaunchComposerHost(NamedRunnerStagingDetail(staging: staging, submission: submission), width: 1280)
        defer { detail.close() }
        try await detail.wait { detail.has("private-staging-exit") && detail.has("private-staging-receipt") }
        #expect(detail.containsText("This MacBook · Real Linux VM"))
        #expect(detail.containsText("Exit: 17"))
        #expect(detail.containsText("Storage: Retained"))
        #expect(detail.containsText(receipt))
    }

    private func store(_ path: String) -> NamedRunnerStagingStore {
        NamedRunnerStagingStore(adapter: NamedRunnerStagingAdapter(socketPath: path))
    }

    private func wait(in store: NamedRunnerStagingStore, for attempt: String,
                      until matches: (NamedRunnerStagingAdapter.Detail) -> Bool) async throws
        -> NamedRunnerStagingAdapter.Detail {
        for _ in 0..<100 {
            await store.refresh()
            if let detail = store.details[attempt], matches(detail) { return detail }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw CocoaError(.fileReadUnknown)
    }

    @MainActor private final class Harness {
        private let process = Process()
        private let directory: URL
        private let output: URL

        init(node: String, fail: Bool, real: Bool = false) throws {
            let root = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            output = directory.appendingPathComponent("evidence.jsonl")
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                attributes: [.posixPermissions: 0o700])
            do {
                try Data().write(to: output)
                let writer = try FileHandle(forWritingTo: output)
                defer { try? writer.close() }
                process.executableURL = URL(fileURLWithPath: node)
                if real {
                    process.arguments = [root.appendingPathComponent(
                        "tests/named-runner-local/desktop-tart-fixture.mjs").path]
                } else {
                    process.arguments = [root.appendingPathComponent(
                        "experiments/named-runner-local/staging-desktop-harness.mjs").path,
                        fail ? "--fail" : "--pass"]
                }
                process.standardOutput = writer
                try process.run()
            } catch {
                try? FileManager.default.removeItem(at: directory)
                throw error
            }
        }

        func endpoint() async throws -> String {
            struct Ready: Decodable { let path: String }
            for _ in 0..<100 {
                guard process.isRunning else { break }
                let contents = try Data(contentsOf: output)
                if let newline = contents.firstIndex(of: 10) {
                    return try JSONDecoder().decode(Ready.self, from: contents.prefix(newline)).path
                }
                try await Task.sleep(for: .milliseconds(100))
            }
            throw CocoaError(.fileReadUnknown)
        }

        func close() {
            if process.isRunning {
                process.terminate()
                process.waitUntilExit()
            }
            try? FileManager.default.removeItem(at: directory)
        }
    }
}
