import Capacitor
import Foundation

/// Bridges the TaroBird push service to the App's own page. The page never
/// supplies an address, and a code is returned only for its exact operation.
@objc(OfficialPushPlugin)
public final class OfficialPushPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OfficialPushPlugin"
    public let jsName = "TaroBirdOfficialPush"
    public let pluginMethods: [CAPPluginMethod] = ["verification", "revoke"]
        .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private static let revoker = OfficialPushRevoker()
    private var observer: NSObjectProtocol?

    override public func load() {
        observer = NotificationCenter.default.addObserver(forName: OfficialPushInbox.arrived, object: nil, queue: .main) { [weak self] _ in
            // A hint without data; the page then asks for its own operation.
            self?.notifyListeners("verification", data: [:])
        }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }

    private func inApp(_ call: CAPPluginCall, _ work: @escaping @MainActor () -> Void) {
        DispatchQueue.main.async {
            guard let url = self.bridge?.webView?.url, url.scheme == "capacitor", url.host == "localhost",
                  url.port == nil, url.user == nil, url.password == nil
            else { call.reject("official_push_unavailable"); return }
            work()
        }
    }

    @objc func verification(_ call: CAPPluginCall) {
        inApp(call) {
            guard let hostId = call.getString("hostId"), let grant = call.getString("grant"), let attempt = call.getString("attempt") else {
                call.reject("official_push_request_invalid")
                return
            }
            let value = OfficialPushInbox.shared.take(hostId: hostId, grant: grant, attempt: attempt)
            call.resolve(value.map { ["verification": $0.dictionary] } ?? [:])
        }
    }

    @objc func revoke(_ call: CAPPluginCall) {
        inApp(call) {
            guard let hostId = call.getString("hostId"), let grant = call.getString("grant"), let revoke = call.getString("revoke"),
                  let request = OfficialPushRevoker.request(hostId: hostId, grant: grant, revoke: revoke) else {
                call.reject("official_push_request_invalid")
                return
            }
            Self.revoker.withdraw(request) { call.resolve($0.dictionary) }
        }
    }
}
