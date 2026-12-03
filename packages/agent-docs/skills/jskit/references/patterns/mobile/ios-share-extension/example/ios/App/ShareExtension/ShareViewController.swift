import UIKit
import UniformTypeIdentifiers

// The app's share extension: what another app shares (files, images, links, text) is copied into the App Group the app
// and this extension share, described under "share-target-data" in the group's UserDefaults, which
// @capgo/capacitor-share-target reads when the app opens, and the app is opened with its own URL scheme.
// Replace APP_GROUP_ID and APP_URL_SCHEME with the app's own values.
final class ShareViewController: UIViewController {
    private let APP_GROUP_ID = "group.com.example.app"
    private let APP_URL_SCHEME = "exampleapp"
    private let SHARE_KEY = "share-target-data"

    override func viewDidLoad() {
        super.viewDidLoad()
        Task { await self.receive() }
    }

    private func receive() async {
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: APP_GROUP_ID) else {
            finish()
            return
        }
        let folder = container.appendingPathComponent("shared-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

        var texts: [String] = []
        var files: [[String: String]] = []
        for item in items {
            for provider in item.attachments ?? [] {
                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL, !url.isFileURL {
                    texts.append(url.absoluteString)
                } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                          let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                    texts.append(text)
                } else if let type = provider.registeredTypeIdentifiers.compactMap(UTType.init).first(where: { $0.conforms(to: .data) }),
                          let file = await copy(provider, type: type, into: folder) {
                    files.append(file)
                }
            }
        }

        let defaults = UserDefaults(suiteName: APP_GROUP_ID)
        defaults?.set([
            "title": items.first?.attributedContentText?.string ?? "",
            "texts": texts,
            "files": files
        ], forKey: SHARE_KEY)
        defaults?.synchronize()
        open(URL(string: "\(APP_URL_SCHEME)://share")!)
        finish()
    }

    // Copies one shared file into the App Group, where the app can read it after this extension ends.
    private func copy(_ provider: NSItemProvider, type: UTType, into folder: URL) async -> [String: String]? {
        await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { source, _ in
                guard let source else {
                    continuation.resume(returning: nil)
                    return
                }
                let name = source.lastPathComponent
                let target = folder.appendingPathComponent(name)
                do {
                    try FileManager.default.copyItem(at: source, to: target)
                    continuation.resume(returning: [
                        "uri": target.path,
                        "name": name,
                        "mimeType": type.preferredMIMEType ?? "application/octet-stream"
                    ])
                } catch {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    // An extension cannot call UIApplication.shared; the responder chain reaches the app's openURL.
    private func open(_ url: URL) {
        var responder: UIResponder? = self
        while let current = responder {
            if let application = current as? UIApplication {
                application.open(url)
                return
            }
            responder = current.next
        }
    }

    private func finish() {
        extensionContext?.completeRequest(returningItems: nil)
    }
}
