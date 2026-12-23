import UIKit

@MainActor
final class HapticEngine {
    static let shared = HapticEngine()

    private let selectionGenerator = UISelectionFeedbackGenerator()
    private let lightImpactGenerator = UIImpactFeedbackGenerator(style: .light)
    private let mediumImpactGenerator = UIImpactFeedbackGenerator(style: .medium)
    private let notificationGenerator = UINotificationFeedbackGenerator()

    private init() {}

    func selection(enabled: Bool) {
        guard enabled else { return }
        selectionGenerator.prepare()
        selectionGenerator.selectionChanged()
    }

    func impactLight(enabled: Bool) {
        guard enabled else { return }
        lightImpactGenerator.prepare()
        lightImpactGenerator.impactOccurred()
    }

    func impactMedium(enabled: Bool) {
        guard enabled else { return }
        mediumImpactGenerator.prepare()
        mediumImpactGenerator.impactOccurred()
    }

    func success(enabled: Bool) {
        guard enabled else { return }
        notificationGenerator.prepare()
        notificationGenerator.notificationOccurred(.success)
    }

    func warning(enabled: Bool) {
        guard enabled else { return }
        notificationGenerator.prepare()
        notificationGenerator.notificationOccurred(.warning)
    }

    func error(enabled: Bool) {
        guard enabled else { return }
        notificationGenerator.prepare()
        notificationGenerator.notificationOccurred(.error)
    }
}
