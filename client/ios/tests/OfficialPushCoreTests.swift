import Foundation

/// Answers the App's own URLSession so the real request, redirect and response
/// handling run without the network.
private final class ServiceStub: URLProtocol {
    static let lock = NSLock()
    static var seen: [(request: URLRequest, body: Data)] = []
    static var answer: (URLRequest) -> (status: Int, headers: [String: String], body: Data)? = { _ in nil }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 1024)
            while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 { body.append(contentsOf: buffer[0..<count]) }
            stream.close()
        }
        Self.lock.lock(); Self.seen.append((request, body)); Self.lock.unlock()
        guard let answer = Self.answer(request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: answer.headers)!
        if (300..<400).contains(answer.status), let location = answer.headers["Location"], let url = URL(string: location) {
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: url), redirectResponse: response)
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }
}

@main
enum OfficialPushCoreTests {
    static func main() {
        var checks = 0
        func check(_ condition: @autoclosure () -> Bool, _ message: String) {
            precondition(condition(), message)
            checks += 1
        }
        let hostId = "hub_" + String(repeating: "a1", count: 32)
        func id(_ character: Character) -> String { String(repeating: character, count: 43) }
        /// Decoded from JSON like a real push, so `v` has the type iOS delivers.
        func push(_ change: (inout [String: Any]) -> Void = { _ in }) -> [AnyHashable: Any] {
            var value: [String: Any] = ["v": 1, "hostId": hostId, "grant": id("G"), "attempt": id("A"), "code": id("C"), "revoke": id("R")]
            change(&value)
            let data = try! JSONSerialization.data(withJSONObject: ["aps": ["content-available": 1], "tbVerify": value])
            return try! JSONSerialization.jsonObject(with: data) as! [AnyHashable: Any]
        }

        // Parsing.
        let parsed = OfficialPushVerification(userInfo: push())
        check(parsed?.code == id("C") && parsed?.revoke == id("R") && parsed?.hostId == hostId, "a valid verification parses")
        for (name, change) in [
            ("version", { $0["v"] = 2 }), ("boolean version", { $0["v"] = true }), ("text version", { $0["v"] = "1" }),
            ("host", { $0["hostId"] = "hub_" + String(repeating: "A", count: 64) }), ("short grant", { $0["grant"] = String(repeating: "G", count: 42) }),
            ("padded code", { $0["code"] = String(repeating: "C", count: 42) + "=" }), ("missing revoke", { $0["revoke"] = nil }),
            ("extra field", { $0["url"] = "https://example.test" }),
        ] as [(String, (inout [String: Any]) -> Void)] {
            check(OfficialPushVerification(userInfo: push(change)) == nil, "rejects \(name)")
        }

        // Interception: only verification pushes, and even malformed ones never reach reminders.
        var time = Date(timeIntervalSince1970: 1_000)
        let inbox = OfficialPushInbox(lifetime: 120, capacity: 2, now: { time })
        var hints = 0
        let observer = NotificationCenter.default.addObserver(forName: OfficialPushInbox.arrived, object: nil, queue: nil) { note in
            hints += note.object == nil && note.userInfo == nil ? 1 : 100
        }
        check(!inbox.intercept(["aps": ["alert": "New message"], "hostId": hostId, "conversationId": "c1", "messageId": "m1"]), "a reminder keeps its route")
        check(!inbox.intercept(["aps": ["content-available": 1]]) && hints == 0, "another silent push is ignored")
        check(inbox.intercept(["tbVerify": "bad"]) && hints == 0, "a malformed verification is swallowed without a hint")
        check(inbox.intercept(push()) && hints == 1, "a verification is stored and announced without its contents")
        check(inbox.take(hostId: hostId, grant: id("G"), attempt: id("B")) == nil, "another attempt gets nothing")
        check(inbox.take(hostId: hostId, grant: id("H"), attempt: id("A")) == nil, "another grant gets nothing")
        check(inbox.take(hostId: "hub_" + String(repeating: "b", count: 64), grant: id("G"), attempt: id("A")) == nil, "another Host gets nothing")
        check(inbox.take(hostId: hostId, grant: id("G"), attempt: id("A"))?.code == id("C"), "the exact operation gets its code")
        check(inbox.take(hostId: hostId, grant: id("G"), attempt: id("A")) == nil, "a code is handed out once")
        _ = inbox.intercept(push()); time += 120
        check(inbox.take(hostId: hostId, grant: id("G"), attempt: id("A")) == nil, "a code expires after 120 s")
        _ = inbox.intercept(push()); time -= 1
        check(inbox.take(hostId: hostId, grant: id("G"), attempt: id("A")) == nil, "a clock set back does not extend a code")
        for attempt in ["1", "2", "3"] as [Character] { _ = inbox.intercept(push { $0["attempt"] = id(attempt) }) }
        check(inbox.take(hostId: hostId, grant: id("G"), attempt: id("1")) == nil, "only the newest codes are held")
        check(inbox.take(hostId: hostId, grant: id("G"), attempt: id("3")) != nil, "the newest code is kept")
        NotificationCenter.default.removeObserver(observer)

        // Withdrawal.
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ServiceStub.self]
        let revoker = OfficialPushRevoker(configuration: configuration)
        func withdraw() -> OfficialPushRevoker.Outcome {
            let done = DispatchSemaphore(value: 0)
            var outcome = OfficialPushRevoker.Outcome.unreachable
            revoker.withdraw(OfficialPushRevoker.request(hostId: hostId, grant: id("G"), revoke: id("R"))!) { outcome = $0; done.signal() }
            check(done.wait(timeout: .now() + 20) == .success, "the request finishes")
            return outcome
        }
        check(OfficialPushRevoker.request(hostId: "hub_x", grant: id("G"), revoke: id("R")) == nil, "a malformed Host is not sent")
        check(OfficialPushRevoker.request(hostId: hostId, grant: id("G"), revoke: "") == nil, "a malformed code is not sent")
        ServiceStub.answer = { _ in (200, ["Content-Type": "application/json"], Data(#"{"ok":true}"#.utf8)) }
        check(withdraw() == .withdrawn, "the service's receipt succeeds")
        let sent = ServiceStub.seen.last!
        check(sent.request.url == OfficialPushRevoker.endpoint && sent.request.httpMethod == "POST", "it posts to the fixed address")
        check(sent.request.value(forHTTPHeaderField: "Content-Type") == "application/json", "it uses the exact media type")
        check((try? JSONSerialization.jsonObject(with: sent.body) as? [String: String]) == ["hostId": hostId, "grant": id("G"), "revoke": id("R")], "it sends exactly the contract's fields")
        for body in ["", "{}", #"{"ok":false}"#, #"{"ok":"true"}"#, "<html>ok</html>"] {
            ServiceStub.answer = { _ in (200, [:], Data(body.utf8)) }
            check(withdraw() == .refused(status: 200), "another 200 page is not a receipt")
        }
        ServiceStub.answer = { _ in (200, [:], Data(#"{"ok":true,"pad":""#.utf8) + Data(repeating: 97, count: 5000) + Data(#""}"#.utf8)) }
        check(withdraw() == .refused(status: 200), "an oversized answer is not a receipt")
        for status in [403, 429, 503] {
            ServiceStub.answer = { _ in (status, [:], Data(#"{"ok":true}"#.utf8)) }
            check(withdraw() == .refused(status: status), "status \(status) is reported for a later retry")
        }
        let before = ServiceStub.seen.count
        ServiceStub.answer = { _ in (307, ["Location": "https://example.test/steal"], Data()) }
        check(withdraw() == .refused(status: 307), "a redirect is refused")
        check(ServiceStub.seen.count == before + 1 && !ServiceStub.seen.contains { $0.request.url?.host == "example.test" }, "nothing is sent to a redirect target")
        ServiceStub.answer = { _ in nil }
        check(withdraw() == .unreachable, "a network failure is kept for a later retry")
        print("OfficialPushCore: \(checks) checks passed")
    }
}
