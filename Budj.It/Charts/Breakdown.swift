//
//  Breakdown.swift
//  Budj.It
//
//  Sorts accounts into the slices of the "Money held" and "Money owed" donuts.
//

import SwiftUI

/// The kinds of account a donut tells apart. Debts are split further than the
/// server's two categories, using the account type each bank reports.
enum AccountGroup: Int, CaseIterable, Identifiable {
    case checking, savings, brokerage, otherHeld
    case creditCards, studentLoans, mortgages, autoLoans, otherOwed

    var id: Int { rawValue }

    init(_ account: Account) {
        switch account.category {
        case .checking: self = .checking
        case .savings: self = .savings
        case .brokerage: self = .brokerage
        case .other: self = .otherHeld
        case .credit: self = account.type == "loan" ? .otherOwed : .creditCards // lines of credit are loans
        case .installment:
            switch account.subtype {
            case "student": self = .studentLoans
            case "mortgage": self = .mortgages
            case "auto": self = .autoLoans
            default: self = .otherOwed
            }
        }
    }

    var label: String {
        switch self {
        case .checking: "Checking"
        case .savings: "Savings"
        case .brokerage: "Brokerage"
        case .otherHeld: "Other"
        case .creditCards: "Credit cards"
        case .studentLoans: "Student loans"
        case .mortgages: "Mortgages"
        case .autoLoans: "Auto loans"
        case .otherOwed: "Other loans and credit lines"
        }
    }

    /// One hue per group from the §2 categorical list, darkening for each further
    /// account. The order keeps neighboring hues apart for color-blind readers.
    private var shades: [UInt32] {
        switch self {
        case .checking, .studentLoans: [0x2563EB, 0x1D4ED8, 0x1E40AF, 0x1E3A8A]
        case .savings: [0x0891B2, 0x0E7490, 0x155E75, 0x164E63]
        case .brokerage, .autoLoans: [0x7C3AED, 0x6D28D9, 0x5B21B6, 0x4C1D95]
        case .creditCards: [0xDB2777, 0xBE185D, 0x9D174D, 0x831843]
        case .mortgages: [0xD97706, 0xB45309, 0x92400E, 0x78350F]
        case .otherHeld, .otherOwed: [0x64748B, 0x475569, 0x334155, 0x1E293B]
        }
    }

    func color(_ index: Int) -> Color { Color(hex: shades[min(index, shades.count - 1)]) }
}

struct Breakdown {
    struct Entry: Identifiable {
        let account: Account
        let color: Color
        /// The size of the slice; 0 for an account that can't have one.
        let sliceCents: Int

        var id: String { account.id }
    }

    struct Section: Identifiable {
        let group: AccountGroup
        let entries: [Entry]
        let totalCents: Int

        var id: Int { group.id }
    }

    let title: String
    /// The server's total, the same figure as in the summary.
    let totalCents: Int
    let sections: [Section]
    let note: String?

    var slices: [Entry] { sections.flatMap(\.entries).filter { $0.sliceCents > 0 } }

    static func held(_ overview: Overview) -> Breakdown {
        Breakdown(title: "Money held", totalCents: overview.assetsCents, accounts: overview.accounts.filter { !$0.category.isOwed })
    }

    static func owed(_ overview: Overview) -> Breakdown {
        Breakdown(title: "Money owed", totalCents: overview.debtsCents, accounts: overview.accounts.filter(\.category.isOwed))
    }

    init(title: String, totalCents: Int, accounts: [Account]) {
        self.title = title
        self.totalCents = totalCents
        let grouped = Dictionary(grouping: accounts, by: AccountGroup.init)
        sections = AccountGroup.allCases.compactMap { group in
            guard let members = grouped[group] else { return nil }
            let sorted = members.sorted {
                let (a, b) = (Self.dollars($0) ?? .min, Self.dollars($1) ?? .min)
                return a == b ? $0.label < $1.label : a > b
            }
            return Section(
                group: group,
                entries: sorted.enumerated().map { index, account in
                    Entry(account: account, color: group.color(index), sliceCents: max(Self.dollars(account) ?? 0, 0))
                },
                totalCents: sorted.reduce(0) { $0 + (Self.dollars($1) ?? 0) }
            )
        }
        var notes: [String] = []
        if accounts.contains(where: { (Self.dollars($0) ?? 0) < 0 }) {
            notes.append("Balances below zero count in the total but have no slice.")
        }
        if accounts.contains(where: { $0.currency != "USD" }) {
            notes.append("Balances in other currencies are listed but not added up.")
        }
        note = notes.isEmpty ? nil : notes.joined(separator: " ")
    }

    /// Only dollars can be added together.
    private static func dollars(_ account: Account) -> Int? {
        account.currency == "USD" ? account.currentCents : nil
    }

    func share(of entry: Entry) -> Double {
        let whole = slices.reduce(0) { $0 + $1.sliceCents }
        return whole > 0 ? Double(entry.sliceCents) / Double(whole) : 0
    }

    /// The slice under a point, or nil in the hole and outside the ring. Slices
    /// run clockwise from 12 o'clock, as Swift Charts draws them.
    func slice(at point: CGPoint, in frame: CGRect, innerRatio: CGFloat) -> Entry? {
        let (dx, dy) = (point.x - frame.midX, point.y - frame.midY)
        let radius = min(frame.width, frame.height) / 2
        let distance = hypot(dx, dy)
        // A little slack outside the ring, for fingers.
        guard distance >= radius * innerRatio, distance <= radius + 12 else { return nil }
        var turn = atan2(dx, -dy) / (2 * .pi)
        if turn < 0 { turn += 1 }
        let slices = slices
        var left = Double(turn) * Double(slices.reduce(0) { $0 + $1.sliceCents })
        for entry in slices {
            left -= Double(entry.sliceCents)
            if left < 0 { return entry }
        }
        return slices.last
    }
}
