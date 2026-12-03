import Foundation
import Testing
@testable import AutopodClient

@Test func runtimeInventoryUsesAuthenticatedUncachedGET() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [RuntimeInventoryProtocol.self]
    let api = DaemonAPI(baseURL: URL(string: "https://runtime-inventory.invalid")!, token: "synthetic",
                        session: URLSession(configuration: configuration))
    let report = try await api.getRuntimeInventory()
    #expect(report.version == 1)
    #expect(report.docker.resources == nil)
}

private final class RuntimeInventoryProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.host == "runtime-inventory.invalid"
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        #expect(request.url?.path == "/runtime-inventory")
        #expect(request.url?.query == nil)
        #expect(request.httpMethod == "GET")
        #expect(request.httpBody == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic")
        #expect(request.cachePolicy == .reloadIgnoringLocalCacheData)

        do {
            let root = (0..<5).reduce(URL(fileURLWithPath: #filePath)) { url, _ in
                url.deletingLastPathComponent()
            }
            let fixture = try Data(contentsOf: root.appendingPathComponent(
                "docs/fixtures/runtime-inventory/no-observer.synthetic.json"))
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                           headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: fixture)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
