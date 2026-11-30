import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

@MainActor struct NamedRunnerFixtureTests {
    @Test func bundledContractDecodesAndRejectsUnknownVersions() throws {
        let vectors = try NamedRunnerVectors.load()
        #expect(vectors.version == 1)
        #expect(vectors.check.id == "pr-test-report-v1")
        #expect(vectors.check.platform == "linux/arm64")
        #expect(vectors.check.commit == "73928abd3900d2cbd8ae1777246d16e926de4876")
        #expect(vectors.check.image == "sha256:54600abfa346b54cc533e5b61b0aaf6fa9c992ec26bc2ef0a1e7204c2f53c7c2")
        let url = try #require(Bundle.module.url(forResource: "NamedRunnerDesktop-v1", withExtension: "json"))
        var json = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        json["version"] = 2
        let newer = try JSONSerialization.data(withJSONObject: json)
        #expect(throws: CocoaError.self) { try NamedRunnerVectors.decode(newer) }
    }

    @Test func changedSelectionRequiresPreviewAndBlockedPlacementsCannotSubmit() throws {
        let vectors = try NamedRunnerVectors.load()
        let fixtures = NamedRunnerFixtures(vectors: vectors)
        var draft = NamedRunnerDraft(key: vectors.submission.key)
        draft.runnerID = vectors.submission.runnerId
        #expect(draft.submit(using: fixtures) == nil)
        draft.resolve(using: fixtures)
        let blocked = [
            ("mini", "Runner is incompatible"),
            ("retired", "Runner access was revoked"),
            ("unverified", "Runner compatibility is unknown"),
            (vectors.unknownRunnerId, "Unknown runner ID"),
        ]
        for (id, reason) in blocked {
            draft.runnerID = id
            #expect(draft.preview == nil)
            draft.resolve(using: fixtures)
            #expect(draft.preview?.runnerID == id)
            #expect(fixtures.blockedReason(for: id)?.hasPrefix(reason) == true)
            #expect(draft.submit(using: fixtures) == nil)
        }
        #expect(fixtures.attempts.isEmpty)
    }

    @Test func offlinePlacementQueuesByIDSurvivesRenameAndDeduplicates() throws {
        let vectors = try NamedRunnerVectors.load()
        let fixtures = NamedRunnerFixtures(vectors: vectors)
        var draft = NamedRunnerDraft(key: vectors.submission.key)
        draft.runnerID = vectors.submission.runnerId
        draft.resolve(using: fixtures)
        let originalLabel = fixtures.label(for: vectors.submission.runnerId)
        fixtures.renameSampleRunner()
        #expect(fixtures.label(for: vectors.submission.runnerId) != originalLabel)
        let id = try #require(draft.submit(using: fixtures))
        #expect(draft.submit(using: fixtures) == id)
        #expect(fixtures.attempts.count == 1)
        #expect(fixtures.attempts[0].preview.runnerID == vectors.rename.id)
        #expect(fixtures.attempts[0].state.status == .queued)
        #expect(fixtures.attempts[0].state.availability == .offline)

        fixtures.advance(id)
        #expect(fixtures.attempts[0].state.status == .running)
        #expect(fixtures.attempts[0].state.availability == .online)
        fixtures.advance(id)
        let result = fixtures.attempts[0].state
        #expect(result.status == .finished)
        #expect(result.outcome == .failed)
        #expect(result.receipt == "sample-check-receipt-1")
        #expect(result.disk == .retained)
        fixtures.advance(id)
        #expect(fixtures.attempts[0].state == result)
    }

    @Test(arguments: ["macbook", "future-target"])
    func ordinaryPreviewCannotAuthorizeNamedOrUnknownPlacement(target: String) throws {
        let preview = try JSONDecoder().decode(EffectiveLaunchPreview.self, from: Data("""
        {"digest":"sample","resolvedExecution":{"target":"\(target)"}}
        """.utf8))
        #expect(throws: (any Error).self) {
            try LaunchComposerJSON.submission(ComposableLaunchRequest(task: "sample"), preview: preview)
        }
    }
}
