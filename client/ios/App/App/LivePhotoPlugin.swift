import AVFoundation
import Capacitor
import Photos
import PhotosUI
import UIKit

/// Only the explicit Live Photo action reads motion and audio. Use the chosen
/// asset identifier, never enumerate the library. Limited access is sufficient.
@objc(LivePhotoPlugin)
public final class LivePhotoPlugin: CAPPlugin, CAPBridgedPlugin, PHPickerViewControllerDelegate {
    public let identifier = "LivePhotoPlugin"
    public let jsName = "TaroBirdLivePhoto"
    public let pluginMethods: [CAPPluginMethod] = ["pick", "readChunk", "discard"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    private var pending: CAPPluginCall?
    private weak var picker: PHPickerViewController?
    private var export: URL?
    private var timeout: DispatchWorkItem?

    @objc func pick(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pending == nil, self.export == nil else { call.reject("live_photo_busy"); return }
            self.pending = call
            let access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            if access == .notDetermined {
                PHPhotoLibrary.requestAuthorization(for: .readWrite) { [weak self] status in
                    DispatchQueue.main.async { self?.present(call, access: status) }
                }
            } else {
                self.present(call, access: access)
            }
        }
    }

    private func present(_ call: CAPPluginCall, access: PHAuthorizationStatus) {
        guard pending === call else { return }
        guard access == .limited || access == .authorized else {
            pending = nil
            call.reject("live_photo_access", "live_photo_access")
            return
        }
        guard let presenter = bridge?.viewController, presenter.viewIfLoaded?.window != nil,
              presenter.presentedViewController == nil else {
            pending = nil
            call.reject("live_photo_busy")
            return
        }
        var config = PHPickerConfiguration(photoLibrary: .shared())
        config.filter = .livePhotos
        config.selectionLimit = 1
        config.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = self
        self.picker = picker
        presenter.present(picker, animated: true)
    }

    public func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        guard picker === self.picker, let call = pending else { return }
        self.picker = nil
        picker.dismiss(animated: true)
        guard let result = results.first else {
            pending = nil
            call.resolve(["cancelled": true])
            return
        }
        // A picker provider may vend only a JPEG for a Live Photo. Fetch the
        // selected, permitted resource rather than asking it for a PHLivePhoto.
        guard let id = result.assetIdentifier,
              let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else {
            pending = nil
            call.reject("live_photo_access", "live_photo_access")
            return
        }
        let resources = PHAssetResource.assetResources(for: asset)
        let edited = resources.contains { $0.type == .adjustmentData }
        guard asset.mediaSubtypes.contains(.photoLive),
              let movie = resources.first(where: { $0.type == .fullSizePairedVideo })
                ?? (edited ? nil : resources.first(where: { $0.type == .pairedVideo })) else {
            finish(call, url: nil)
            return
        }
        let raw = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mov")
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.pending === call else { return }
            try? FileManager.default.removeItem(at: raw)
            self.finish(call, url: nil)
        }
        timeout = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 120, execute: work)
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        PHAssetResourceManager.default().writeData(for: movie, toFile: raw, options: options) { [weak self] error in
            DispatchQueue.main.async {
                guard let plugin = self, plugin.pending === call, error == nil,
                      let session = AVAssetExportSession(asset: AVURLAsset(url: raw), presetName: AVAssetExportPresetPassthrough) else {
                    try? FileManager.default.removeItem(at: raw)
                    self?.finish(call, url: nil)
                    return
                }
                let url = FileManager.default.temporaryDirectory
                    .appendingPathComponent("TaroBird-Live-" + UUID().uuidString + ".mov")
                // Keep the original streams, filter private metadata for sharing.
                session.metadataItemFilter = .forSharing()
                session.outputURL = url
                session.outputFileType = .mov
                session.exportAsynchronously {
                    try? FileManager.default.removeItem(at: raw)
                    DispatchQueue.main.async {
                        guard plugin.pending === call, session.status == .completed else {
                            try? FileManager.default.removeItem(at: url)
                            plugin.finish(call, url: nil)
                            return
                        }
                        plugin.finish(call, url: url)
                    }
                }
            }
        }
    }

    private func finish(_ call: CAPPluginCall, url: URL?) {
        guard pending === call else { return }
        pending = nil
        timeout?.cancel()
        timeout = nil
        guard let url,
              let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 else {
            if let url { try? FileManager.default.removeItem(at: url) }
            call.reject("live_photo_unavailable")
            return
        }
        export = url
        call.resolve(["id": url.lastPathComponent, "size": size])
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) { [weak self] in
            try? FileManager.default.removeItem(at: url)
            if self?.export == url { self?.export = nil }
        }
    }

    // Only this picker’s active export is readable. Never accept a path from JS.
    @objc func readChunk(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let url = self?.export, call.getString("id") == url.lastPathComponent,
                  let offset = call.getInt("offset"), offset >= 0 else {
                call.reject("live_photo_invalid")
                return
            }
            do {
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                try handle.seek(toOffset: UInt64(offset))
                guard let data = try handle.read(upToCount: 256 * 1024), !data.isEmpty else {
                    call.reject("live_photo_incomplete")
                    return
                }
                call.resolve(["data": data.base64EncodedString()])
            } catch {
                call.reject("live_photo_unavailable")
            }
        }
    }

    @objc func discard(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            if let url = self?.export, call.getString("id") == url.lastPathComponent {
                try? FileManager.default.removeItem(at: url)
                self?.export = nil
            }
            call.resolve()
        }
    }
}
