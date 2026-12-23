import AuthenticationServices
import Foundation
import LinkshelfCore
import UIKit

enum MobileAuthError: Error, Equatable {
    case cancelled
    case startFailed
    case callbackInvalid
    case api(LinkshelfAPIError)

    var localizedMessage: String? {
        switch self {
        case .cancelled:
            return nil
        case .startFailed:
            return "ログイン画面を開けませんでした。もう一度お試しください。"
        case .callbackInvalid:
            return "アプリへの復帰情報を確認できませんでした。もう一度お試しください。"
        case let .api(apiError):
            return apiError.localizedMessage
        }
    }
}

@MainActor
final class MobileAuthCoordinator: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var activeSession: ASWebAuthenticationSession?

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let keyWindow = scenes.flatMap(\.windows).first(where: \.isKeyWindow) {
            return keyWindow
        }
        if let firstWindow = scenes.flatMap(\.windows).first {
            return firstWindow
        }
        return ASPresentationAnchor()
    }

    func signIn(baseURL: URL) async throws -> MobileTokenExchangeResponse {
        let pkce = PKCEAuthRequest.generate()
        let authorizeURL = pkce.authorizeURL(baseURL: baseURL)

        let callbackURL: URL = try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(
                url: authorizeURL,
                callbackURLScheme: LinkshelfConfig.callbackURLScheme
            ) { [weak self] url, error in
                Task { @MainActor in
                    self?.activeSession = nil
                    if let authError = error as? ASWebAuthenticationSessionError,
                       authError.code == .canceledLogin {
                        continuation.resume(throwing: MobileAuthError.cancelled)
                        return
                    }
                    if error != nil {
                        continuation.resume(throwing: MobileAuthError.callbackInvalid)
                        return
                    }
                    guard let url else {
                        continuation.resume(throwing: MobileAuthError.callbackInvalid)
                        return
                    }
                    continuation.resume(returning: url)
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            self.activeSession = session
            if !session.start() {
                self.activeSession = nil
                continuation.resume(throwing: MobileAuthError.startFailed)
            }
        }

        let code: String
        do {
            code = try pkce.extractCallbackCode(from: callbackURL)
        } catch {
            throw MobileAuthError.callbackInvalid
        }

        let client = LinkshelfAPIClient(baseURL: baseURL)
        do {
            return try await client.exchangeMobileCode(code: code, codeVerifier: pkce.codeVerifier)
        } catch let apiError as LinkshelfAPIError {
            throw MobileAuthError.api(apiError)
        } catch {
            throw MobileAuthError.callbackInvalid
        }
    }
}
