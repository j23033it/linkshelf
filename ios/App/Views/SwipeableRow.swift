import SwiftUI
import UIKit

@MainActor
struct SwipeableRow<Content: View>: View {
    let favorite: Bool
    let archived: Bool
    let removesRowOnArchive: Bool
    let disabled: Bool
    let haptics: Bool
    let onFavorite: () -> Void
    let onArchive: () async -> Void
    @ViewBuilder let content: () -> Content

    @State private var offset: CGFloat = 0
    @State private var triggered = false
    @State private var committing = false
    private let threshold: CGFloat = 72
    private var right: Bool { offset > 0 }
    private var ready: Bool { abs(offset) >= threshold }

    var body: some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(uiColor: .secondarySystemGroupedBackground))
            .offset(x: offset)
            .background {
                if offset != 0 {
                    let color: Color = right ? .orange : (archived ? .blue : .green)
                    color.overlay(alignment: right ? .leading : .trailing) {
                        VStack(spacing: 5) {
                            Image(systemName: right ? (favorite ? "star.slash" : "star.fill")
                                  : (archived ? "tray.and.arrow.up.fill" : "archivebox.fill"))
                                .scaleEffect(ready ? 1.18 : 1)
                                .animation(.spring(duration: 0.2), value: ready)
                            Text(right ? (favorite ? "解除" : "お気に入り") : (archived ? "戻す" : "アーカイブ"))
                                .font(.caption2.bold())
                        }
                        .foregroundStyle(.white)
                        .frame(width: threshold)
                        .accessibilityHidden(true)
                    }
                }
            }
            .clipped()
            .background {
                RowPan(disabled: disabled || committing) { distance, state, width in
                    switch state {
                    case .began, .changed:
                        offset = distance
                        if ready && !triggered {
                            HapticEngine.shared.impactMedium(enabled: haptics)
                        }
                        triggered = ready
                    case .ended:
                        triggered = false
                        guard abs(distance) >= threshold, !disabled else { reset(); return }
                        if distance > 0 {
                            reset()
                            onFavorite()
                        } else if removesRowOnArchive && !archived {
                            committing = true
                            withAnimation(.easeOut(duration: 0.18), completionCriteria: .logicallyComplete) {
                                offset = -width
                            } completion: {
                                Task { @MainActor in
                                    await onArchive()
                                    committing = false
                                    reset()
                                }
                            }
                        } else {
                            reset()
                            Task { await onArchive() }
                        }
                    default:
                        triggered = false
                        reset()
                    }
                }
            }
            .accessibilityAction(named: Text(favorite ? "お気に入りを解除" : "お気に入りに追加")) {
                guard !disabled, !committing else { return }
                onFavorite()
            }
            .accessibilityAction(named: Text(archived ? "ホームに戻す" : "アーカイブ")) {
                guard !disabled, !committing else { return }
                committing = true
                Task {
                    await onArchive()
                    committing = false
                }
            }
    }

    private func reset() {
        withAnimation(.spring(duration: 0.32, bounce: 0.12)) { offset = 0 }
    }
}

private struct RowPan: UIViewRepresentable {
    let disabled: Bool
    let action: (CGFloat, UIGestureRecognizer.State, CGFloat) -> Void

    func makeUIView(context: Context) -> Anchor {
        let view = Anchor()
        view.isUserInteractionEnabled = false
        view.settings = self
        return view
    }

    func updateUIView(_ view: Anchor, context: Context) {
        view.settings = self
        view.attach()
    }

    static func dismantleUIView(_ view: Anchor, coordinator: ()) {
        view.detach()
        view.settings = nil
    }

    // A non-interactive marker locates the cell without covering its SwiftUI controls.
    final class Anchor: UIView, UIGestureRecognizerDelegate {
        var settings: RowPan?
        private lazy var pan: UIPanGestureRecognizer = {
            let recognizer = UIPanGestureRecognizer(target: self, action: #selector(handle(_:)))
            recognizer.delegate = self
            recognizer.maximumNumberOfTouches = 1
            recognizer.delaysTouchesBegan = false
            recognizer.cancelsTouchesInView = true
            return recognizer
        }()
        private var startX: CGFloat = 0

        override func didMoveToWindow() {
            super.didMoveToWindow()
            attach()
        }

        func attach() {
            guard window != nil, settings != nil else { detach(); return }
            var ancestor = superview
            while let view = ancestor {
                if view is UICollectionViewCell || view is UITableViewCell {
                    if pan.view !== view {
                        detach()
                        view.addGestureRecognizer(pan)
                    }
                    return
                }
                ancestor = view.superview
            }
            detach()
        }

        func detach() {
            pan.view?.removeGestureRecognizer(pan)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            startX = touch.location(in: window).x
            return settings?.disabled == false && bounds.contains(touch.location(in: self))
        }

        #if compiler(>=6.2)
        private var nearestNavigationController: UINavigationController? {
            var responder = next
            while let current = responder {
                if let controller = current as? UINavigationController { return controller }
                responder = current.next
            }
            return nil
        }
        #endif

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            // 画面中央からの戻るパンに優先し、エッジと縦スクロールは待たせない。
            #if compiler(>=6.2)
            if #available(iOS 26.0, *),
               nearestNavigationController?.interactiveContentPopGestureRecognizer === other {
                return true
            }
            #endif
            guard !(other is UIScreenEdgePanGestureRecognizer), other is UIPanGestureRecognizer,
                  let view = other.view, !(view is UIScrollView) else { return false }
            return isDescendant(of: view)
        }

        override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard settings?.disabled == false else { return false }
            let velocity = pan.velocity(in: window)
            return abs(velocity.x) > abs(velocity.y) * 1.2 && !(startX < 28 && velocity.x > 0)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            false
        }

        @objc private func handle(_ sender: UIPanGestureRecognizer) {
            settings?.action(sender.translation(in: window).x, sender.state, bounds.width)
        }
    }
}
