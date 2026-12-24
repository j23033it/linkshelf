import Foundation

public struct SharePayload: Equatable, Sendable {
    public let url: String?
    public let text: String?
    public let displayURL: String?

    public init(url: String?, text: String?, displayURL: String?) {
        self.url = url
        self.text = text
        self.displayURL = displayURL
    }

    public var hasShareableURL: Bool {
        displayURL != nil
    }

    public var bestInput: String? {
        url ?? displayURL ?? text
    }
}

public enum SharePayloadExtractor {
    public static func extract(urls: [URL], texts: [String]) -> SharePayload? {
        for url in urls {
            if let clean = normalizedHTTPURL(url) {
                return SharePayload(url: clean, text: nil, displayURL: clean)
            }
        }

        for raw in texts {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }

            if isStandaloneHTTPURL(trimmed), let parsed = URL(string: trimmed), let clean = normalizedHTTPURL(parsed) {
                return SharePayload(url: clean, text: nil, displayURL: clean)
            }

            if let extracted = firstHTTPURL(in: trimmed) {
                return SharePayload(url: nil, text: trimmed, displayURL: extracted)
            }
        }

        return nil
    }

    static func normalizedHTTPURL(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty else {
            return nil
        }
        return url.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func isStandaloneHTTPURL(_ text: String) -> Bool {
        let lower = text.lowercased()
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else {
            return false
        }
        return text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil
    }

    public static func firstHTTPURL(in text: String) -> String? {
        #if canImport(Darwin)
        if let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) {
            let range = NSRange(text.startIndex..<text.endIndex, in: text)
            let matches = detector.matches(in: text, options: [], range: range)
            for match in matches {
                if let url = match.url, let clean = normalizedHTTPURL(url) {
                    return trimTrailingProsePunctuation(clean)
                }
            }
        }
        #endif

        // Portable fallback scanner
        let tokens = text.components(separatedBy: .whitespacesAndNewlines)
        for token in tokens {
            let candidate = trimTrailingProsePunctuation(token)
            if let url = URL(string: candidate), let clean = normalizedHTTPURL(url) {
                return clean
            }
        }
        return nil
    }

    private static func trimTrailingProsePunctuation(_ raw: String) -> String {
        let trailing: Set<Character> = ["」", "』", "】", "、", "。", ",", ".", ";", ">"]
        var result = raw
        while let last = result.last, trailing.contains(last) {
            result.removeLast()
        }
        return result
    }
}
