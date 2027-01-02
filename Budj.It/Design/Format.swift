//
//  Format.swift
//  Budj.It
//
//  The same wording as web/src/format.ts, so both apps print a value alike.
//

import Foundation

enum Format {
    private static let locale = Locale(identifier: "en_US")

    static func money(_ cents: Int?, currency: String = "USD") -> String {
        guard let cents else { return "—" }
        return (Decimal(cents) / 100)
            .formatted(.currency(code: currency).locale(locale).precision(.fractionLength(2)))
            .replacing("-", with: "−")
    }

    static func signed(_ cents: Int, currency: String = "USD") -> String {
        (cents > 0 ? "+" : "") + money(cents, currency: currency)
    }

    /// "$12.5K", for chart axes.
    static func compactMoney(_ cents: Double) -> String {
        (cents / 100)
            .formatted(.currency(code: "USD").notation(.compactName).locale(locale).precision(.fractionLength(0...2)))
            .replacing("-", with: "−")
    }

    static func percent(_ rate: Double) -> String {
        rate.formatted(.number.locale(locale).precision(.fractionLength(0...2))) + "%"
    }

    /// A part of a whole, never rounded down to nothing.
    static func share(_ fraction: Double) -> String {
        fraction > 0 && fraction < 0.01 ? "<1%" : "\(Int((fraction * 100).rounded()))%"
    }

    static func quantity(_ value: Double) -> String {
        value.formatted(.number.locale(locale).precision(.fractionLength(0...4)))
    }

    /// The viewer's calendar day, so "due today" means today where they are.
    static func today(_ now: Date = .now, timeZone: TimeZone = .current) -> String {
        now.formatted(Date.ISO8601FormatStyle(timeZone: timeZone).year().month().day())
    }

    enum DayStyle { case short, long, full, weekday, monthYear }

    /// 'YYYY-MM-DD' without shifting it through a time zone.
    static func day(_ day: String, _ style: DayStyle = .short) -> String {
        guard let date = try? Date(day, strategy: Date.ISO8601FormatStyle(timeZone: .gmt).year().month().day()) else { return day }
        let base = Date.FormatStyle(locale: locale, timeZone: .gmt)
        switch style {
        case .short: return date.formatted(base.month(.abbreviated).day())
        case .long: return date.formatted(base.month(.wide).day())
        case .full: return date.formatted(base.month(.wide).day().year())
        case .weekday: return date.formatted(base.weekday(.abbreviated))
        case .monthYear: return date.formatted(base.month(.abbreviated).year())
        }
    }

    static func ago(_ timestamp: String?, now: Date = .now) -> String {
        guard let timestamp else { return "not yet" }
        guard let date = (try? Date(timestamp, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(timestamp, strategy: .iso8601)) else { return "—" }
        let minutes = Int((now.timeIntervalSince(date) / 60).rounded())
        if minutes < 1 { return "just now" }
        if minutes < 60 { return "\(minutes) min ago" }
        if minutes < 24 * 60 { return "\(Int((Double(minutes) / 60).rounded())) hr ago" }
        let days = minutes / (24 * 60)
        if days < 7 { return days == 1 ? "yesterday" : "\(days) days ago" }
        return date.formatted(Date.FormatStyle(locale: locale).month(.abbreviated).day().year())
    }

    /// 'FOOD_AND_DRINK' or 'purchase_apr' as words.
    static func words(_ code: String) -> String {
        let text = code.lowercased().split(whereSeparator: { $0 == "_" || $0 == " " })
            .map { $0 == "apr" ? "APR" : String($0) }
            .joined(separator: " ")
        return text.prefix(1).uppercased() + text.dropFirst()
    }

    static func months(_ count: Int) -> String {
        let (years, rest) = count.quotientAndRemainder(dividingBy: 12)
        var parts: [String] = []
        if years > 0 { parts.append("\(years) yr") }
        if rest > 0 || years == 0 { parts.append("\(rest) mo") }
        return parts.joined(separator: " ")
    }
}
