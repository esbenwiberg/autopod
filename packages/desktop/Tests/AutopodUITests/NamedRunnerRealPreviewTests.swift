import CryptoKit
import Foundation
import Testing
@testable import AutopodUI

struct NamedRunnerRealPreviewTests {
    private typealias Adapter = NamedRunnerStagingAdapter
    private let device = "934353a3-03ac-44bf-b26c-d1aea8dce001"
    private let generation = "934353a3-03ac-44bf-b26c-d1aea8dce002"
    private let attempt = "934353a3-03ac-44bf-b26c-d1aea8dce003"
    private let allocation = "934353a3-03ac-44bf-b26c-d1aea8dce004"
    private let hash = String(repeating: "a", count: 64)

    @Test
    func realFailureIsReleasableOnlyForTheExactStoppedDisk() throws {
        let retained = try detail()
        #expect(retained.checkResult?.exit == 17)
        #expect(retained.checkResult?.stderr.text == "actual failure\n")
        #expect(retained.canRelease)
        let deleted = try detail(disk: "deleted", authorized: true)
        #expect(!deleted.canRelease)
        #expect(try detail(wrongDevice: true).checkResult == nil)
        #expect(try detail(realJob: false).checkResult == nil)
    }

    @Test
    func infrastructureFailureHasNoVerdictOrRelease() throws {
        let interrupted = try detail(disk: "unknown", infrastructure: "Tart stop unconfirmed")
        #expect(interrupted.status.disk == .unknown)
        #expect(interrupted.status.outcome == .pending)
        #expect(interrupted.checkResult == nil)
        #expect(!interrupted.canRelease)
    }

    private func detail(disk: String = "retained", authorized: Bool = false,
                        wrongDevice: Bool = false, realJob: Bool = true,
                        infrastructure: String? = nil) throws -> Adapter.Detail {
        let binding = ["attempt": attempt, "allocation": allocation, "runner": "macbook",
                       "generation": generation, "input": hash, "launch": "local-check:\(hash)",
                       "deviceId": wrongDevice ? attempt : device]
        var status: [String: Any] = [
            "sequence": 1, "status": "running", "disk": disk, "outcome": "pending", "availability": "offline",
            "target": ["id": device, "generation": generation], "binding": binding,
            "startUnresolved": disk == "unknown", "releaseAuthorized": authorized
        ]
        var response: [String: Any] = ["mode": "real", "attempt": attempt]
        if let infrastructure {
            response["infrastructure"] = infrastructure
        } else {
            var job = ["runner": "macbook", "sha": Adapter.baseline, "config": Adapter.config,
                       "sourceDigest": hash, "command": Adapter.check, "target": "linux/arm64"]
            if realJob { job["recipe"] = hash }
            let bytes = try JSONSerialization.data(withJSONObject: [
                "job": job, "binding": binding, "exit": 17,
                "stdout": ["base64": "", "truncated": false],
                "stderr": ["base64": Data("actual failure\n".utf8).base64EncodedString(), "truncated": false]
            ])
            response["result"] = ["receipt": allocation, "bytes": String(decoding: bytes, as: UTF8.self),
                                  "digest": SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()]
            status["receipt"] = allocation
            status["status"] = "finished"
            status["outcome"] = "failed"
        }
        response["status"] = status
        return try JSONDecoder().decode(Adapter.Detail.self, from: JSONSerialization.data(withJSONObject: response))
    }
}
