import LinkshelfCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@objc(ShareViewController)
@MainActor
final class ShareViewController: UIViewController {
    private let viewModel = ShareExtensionViewModel()
    private var hostingController: UIHostingController<ShareExtensionView>?

    override func viewDidLoad() {
        super.viewDidLoad()

        let rootView = ShareExtensionView(
            viewModel: viewModel,
            onDismiss: { [weak self] in
                self?.finishExtension()
            }
        )
        let host = UIHostingController(rootView: rootView)
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
        hostingController = host

        Task { [weak self] in
            await self?.loadSharedContent()
        }
    }

    private func loadSharedContent() async {
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        let payload = await Self.extractPayload(from: items)
        await viewModel.start(with: payload)
    }

    private func finishExtension() {
        extensionContext?.completeRequest(returningItems: nil)
    }

    private static func extractPayload(from items: [NSExtensionItem]) async -> SharePayload? {
        var urls: [URL] = []
        var texts: [String] = []

        for item in items {
            if let contentText = item.attributedContentText?.string,
               !contentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                texts.append(contentText)
            }

            for provider in item.attachments ?? [] {
                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = await loadURL(from: provider) {
                    urls.append(url)
                } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                          let text = await loadText(from: provider) {
                    texts.append(text)
                }
            }
        }

        return SharePayloadExtractor.extract(urls: urls, texts: texts)
    }

    private static func loadURL(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                if let url = item as? URL {
                    continuation.resume(returning: url)
                } else if let data = item as? Data,
                          let raw = String(data: data, encoding: .utf8)?
                            .trimmingCharacters(in: .whitespacesAndNewlines),
                          let url = URL(string: raw) {
                    continuation.resume(returning: url)
                } else if let raw = (item as? String)?
                            .trimmingCharacters(in: .whitespacesAndNewlines),
                          let url = URL(string: raw) {
                    continuation.resume(returning: url)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private static func loadText(from provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                if let text = item as? String {
                    continuation.resume(returning: text)
                } else if let data = item as? Data,
                          let text = String(data: data, encoding: .utf8) {
                    continuation.resume(returning: text)
                } else if let url = item as? URL {
                    continuation.resume(returning: url.absoluteString)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }
}
