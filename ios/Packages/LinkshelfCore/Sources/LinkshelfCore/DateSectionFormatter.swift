import Foundation

public struct DateSection: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let items: [ItemSummary]

    public init(id: String, title: String, items: [ItemSummary]) {
        self.id = id
        self.title = title
        self.items = items
    }
}

public enum DateSectionFormatter {
    private static let weekdays = ["日", "月", "火", "水", "木", "金", "土"]

    public static func heading(
        for date: Date,
        now: Date = Date(),
        timeZone: TimeZone = .current
    ) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone

        let targetDay = calendar.startOfDay(for: date)
        let today = calendar.startOfDay(for: now)

        if targetDay == today {
            return "今日"
        }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: today),
           targetDay == yesterday {
            return "昨日"
        }

        let targetComponents = calendar.dateComponents([.year, .month, .day, .weekday], from: targetDay)
        let nowComponents = calendar.dateComponents([.year], from: today)

        guard let year = targetComponents.year,
              let month = targetComponents.month,
              let day = targetComponents.day,
              let weekdayIndex = targetComponents.weekday,
              (1...7).contains(weekdayIndex) else {
            return ""
        }

        let weekday = weekdays[weekdayIndex - 1]
        if year == nowComponents.year {
            return "\(month)月\(day)日（\(weekday)）"
        }
        return "\(year)年\(month)月\(day)日（\(weekday)）"
    }

    public static func dayKey(for date: Date, timeZone: TimeZone = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    public static func groupByDay(
        _ items: [ItemSummary],
        now: Date = Date(),
        timeZone: TimeZone = .current
    ) -> [DateSection] {
        var sections: [DateSection] = []
        var currentKey: String?
        var currentTitle = ""
        var bucket: [ItemSummary] = []

        for item in items {
            let key = dayKey(for: item.createdAtDate, timeZone: timeZone)
            if key == currentKey {
                bucket.append(item)
            } else {
                if let existingKey = currentKey {
                    sections.append(DateSection(id: existingKey, title: currentTitle, items: bucket))
                }
                currentKey = key
                currentTitle = heading(for: item.createdAtDate, now: now, timeZone: timeZone)
                bucket = [item]
            }
        }

        if let existingKey = currentKey {
            sections.append(DateSection(id: existingKey, title: currentTitle, items: bucket))
        }
        return sections
    }

    public static func visibleTags(
        for tags: [ItemTagRef],
        counts: [String: Int],
        limit: Int = 2
    ) -> [ItemTagRef] {
        guard limit > 0 else { return [] }
        return Array(
            tags.sorted { lhs, rhs in
                let lc = counts[lhs.name] ?? Int.max
                let rc = counts[rhs.name] ?? Int.max
                if lc != rc {
                    return lc < rc
                }
                return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
            }
            .prefix(limit)
        )
    }
}
