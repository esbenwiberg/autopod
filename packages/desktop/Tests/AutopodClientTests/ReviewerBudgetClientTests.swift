import Foundation
import Testing

@testable import AutopodClient

@Test func reviewerBudgetClientUsesAuditedReviewerEndpointAndExactSnapshot() async throws {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [ReviewerBudgetFixtureProtocol.self]
  let session = URLSession(configuration: configuration)
  defer { session.invalidateAndCancel() }
  let api = DaemonAPI(baseURL: URL(string: "https://reviewer-budget-fixture.invalid")!,
                      token: "synthetic", session: session)
  let current = try await api.getReviewerBudget("demo")
  #expect(current.frozenLimit == 80_000)
  #expect(current.effectiveLimit == 90_000)
  #expect(current.recordedTokens == 94_000)
  let decision = try #require(ReviewerBudgetIncrease(
    snapshot: current, limit: 180_000, reason: "  Authorize more reviewer tokens  ",
    retainsUsage: true, requestId: "reviewer-increase-test"))
  let receipt = try await api.increaseReviewerBudget("demo", decision: decision)
  #expect(receipt.matches(podId: "demo", decision: decision))
  #expect(!receipt.matches(podId: "other-pod", decision: decision))
}

private final class ReviewerBudgetFixtureProtocol: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool {
    request.url?.host == "reviewer-budget-fixture.invalid"
  }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    #expect(request.url?.path == "/pods/demo/reviewer-budget")
    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic")
    let hash = String(repeating: "b", count: 64)
    let reply: String
    if request.httpMethod == "GET" {
      reply = """
        {"podId":"demo","generation":3,"frozenLimit":80000,"effectiveLimit":90000,"recordedTokens":94000,
         "pendingRunCount":0,"unknownUsageRunCount":0,"operatorReportedUsageRunCount":0,
         "evidenceHash":"\(hash)","revision":null}
        """
    } else {
      #expect(request.httpMethod == "POST")
      let data: Data
      if let body = request.httpBody {
        data = body
      } else if let stream = request.httpBodyStream {
        stream.open()
        defer { stream.close() }
        var body = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
          let count = stream.read(&buffer, maxLength: buffer.count)
          if count <= 0 { break }
          body.append(contentsOf: buffer.prefix(count))
        }
        data = body
      } else {
        data = Data()
      }
      let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      #expect(input?.count == 7)
      #expect(input?["requestId"] as? String == "reviewer-increase-test")
      #expect(input?["expectedGeneration"] as? Int == 3)
      #expect(input?["expectedLimit"] as? Int == 90_000)
      #expect(input?["expectedEvidenceHash"] as? String == hash)
      #expect(input?["limit"] as? Int == 180_000)
      #expect(input?["reason"] as? String == "Authorize more reviewer tokens")
      #expect(input?["acknowledgement"] as? String == "increase-only-usage-retained")
      reply = """
        {"podId":"demo","requestId":"reviewer-increase-test","generation":3,
         "previousLimit":90000,"limit":180000,"evidenceHash":"\(hash)"}
        """
    }
    client?.urlProtocol(
      self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!,
      cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(reply.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}
