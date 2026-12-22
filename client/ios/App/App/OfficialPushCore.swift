import Foundation

/// The TaroBird push service lets a self-managed Host notify this phone only
/// after the phone itself received a silent push naming that Host, a grant and
/// one attempt. This file has no UIKit dependency so it runs in macOS tests.
struct OfficialPushVerification: Equatable {
    static let key = "tbVerify"

    let hostId: String
    let grant: String
    let attempt: String
    let code: String
    let revoke: String

    /// Whether a push belongs to verification at all, even a malformed one.
    /// Such a push is never shown and never reaches the reminder handlers.
    static func isMarked(_ userInfo: [AnyHashable: Any]) -> Bool { userInfo[key] != nil }

    init?(userInfo: [AnyHashable: Any]) {
        guard let value = userInfo[Self.key] as? [String: Any],
              Set(value.keys) == ["v", "hostId", "grant", "attempt", "code", "revoke"],
              let version = value["v"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version == 1,
              let hostId = value["hostId"] as? String, Self.isHostId(hostId),
              let grant = value["grant"] as? String, Self.isOpaque(grant),
              let attempt = value["attempt"] as? String, Self.isOpaque(attempt),
              let code = value["code"] as? String, Self.isOpaque(code),
              let revoke = value["revoke"] as? String, Self.isOpaque(revoke)
        else { return nil }
        self.hostId = hostId
        self.grant = grant
        self.attempt = attempt
        self.code = code
        self.revoke = revoke
    }

    var dictionary: [String: Any] {
        ["v": 1, "hostId": hostId, "grant": grant, "attempt": attempt, "code": code, "revoke": revoke]
    }

    static func isHostId(_ value: String) -> Bool {
        value.hasPrefix("hub_") && value.utf8.count == 68
            && value.utf8.dropFirst(4).allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    /// 32 random bytes as unpadded base64url.
    static func isOpaque(_ value: String) -> Bool {
        value.utf8.count == 43 && value.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }
    }
}

/// Holds arrived codes in memory for the page that is waiting for them, which
/// may be paused while the App is in the background. Never stored or logged.
final class OfficialPushInbox {
    static let shared = OfficialPushInbox()
    static let arrived = Notification.Name("TaroBirdOfficialPushVerificationArrived")

    private let lock = NSLock()
    private let lifetime: TimeInterval
    private let capacity: Int
    private let now: () -> Date
    private var items: [(value: OfficialPushVerification, at: Date)] = []

    init(lifetime: TimeInterval = 120, capacity: Int = 8, now: @escaping () -> Date = Date.init) {
        self.lifetime = lifetime
        self.capacity = max(1, capacity)
        self.now = now
    }

    /// Takes over a verification push. False for every other push, which the
    /// caller must handle exactly as before.
    func intercept(_ userInfo: [AnyHashable: Any]) -> Bool {
        guard OfficialPushVerification.isMarked(userInfo) else { return false }
        guard let value = OfficialPushVerification(userInfo: userInfo) else { return true }
        lock.lock()
        prune()
        items.removeAll { $0.value.attempt == value.attempt }
        if items.count >= capacity { items.removeFirst(items.count - capacity + 1) }
        items.append((value: value, at: now()))
        lock.unlock()
        NotificationCenter.default.post(name: Self.arrived, object: nil)
        return true
    }

    /// Hands a code out once, and only to a caller naming its exact operation.
    func take(hostId: String, grant: String, attempt: String) -> OfficialPushVerification? {
        lock.lock()
        defer { lock.unlock() }
        prune()
        guard let index = items.firstIndex(where: {
            $0.value.hostId == hostId && $0.value.grant == grant && $0.value.attempt == attempt
        }) else { return nil }
        return items.remove(at: index).value
    }

    private func prune() {
        let time = now()
        items.removeAll { time < $0.at || time.timeIntervalSince($0.at) >= lifetime }
    }
}

/// Withdraws a grant at the push service without the Host, so it also works for
/// a Host that is offline or already removed. The address is compiled in.
final class OfficialPushRevoker {
    enum Outcome: Equatable {
        case withdrawn
        case refused(status: Int)
        case unreachable

        var dictionary: [String: Any] {
            switch self {
            case .withdrawn: return ["ok": true]
            case .refused(let status): return ["ok": false, "status": status]
            case .unreachable: return ["ok": false]
            }
        }
    }

    static let endpoint = URL(string: "https://tarobird-push-sgbxslmypa-an.a.run.app/v1/revoke")!
    private static let maxResponseBytes = 4096

    private final class NoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private let session: URLSession

    init(configuration: URLSessionConfiguration = .ephemeral) {
        configuration.urlCache = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 12
        session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
    }

    static func request(hostId: String, grant: String, revoke: String) -> URLRequest? {
        guard OfficialPushVerification.isHostId(hostId), OfficialPushVerification.isOpaque(grant),
              OfficialPushVerification.isOpaque(revoke),
              let body = try? JSONSerialization.data(withJSONObject: ["hostId": hostId, "grant": grant, "revoke": revoke], options: [.sortedKeys])
        else { return nil }
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "POST"
        request.httpBody = body
        // The service accepts exactly this media type, without parameters.
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return request
    }

    /// Only the service's own receipt counts; any other 200 page does not.
    static func outcome(status: Int, body: Data) -> Outcome {
        guard status == 200, body.count <= maxResponseBytes,
              let receipt = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              receipt["ok"] as? Bool == true
        else { return .refused(status: status) }
        return .withdrawn
    }

    func withdraw(_ request: URLRequest, completion: @escaping (Outcome) -> Void) {
        session.dataTask(with: request) { data, response, _ in
            guard let response = response as? HTTPURLResponse else { completion(.unreachable); return }
            completion(Self.outcome(status: response.statusCode, body: data ?? Data()))
        }.resume()
    }
}
