//
//  UpcomingList.swift
//  Budj.It
//

import SwiftUI

/// Expected bills, payments and pay. A row opens the account it concerns.
struct UpcomingList: View {
    let items: [UpcomingItem]
    let accounts: [String: Account]
    var empty = ""
    /// The account whose page this is on: its own rows lead nowhere new.
    var current: String?

    var body: some View {
        if items.isEmpty {
            EmptyNote(text: empty)
        } else {
            VStack(spacing: 0) {
                // The items carry no id, and are replaced as a whole.
                ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                    if index > 0 { RowDivider() }
                    if let target = target(of: item) {
                        NavigationLink(value: target) { UpcomingRow(item: item, place: place(of: item)) }
                            .buttonStyle(RowButtonStyle())
                    } else {
                        UpcomingRow(item: item, place: place(of: item))
                    }
                }
            }
        }
    }

    private func target(of item: UpcomingItem) -> String? {
        [item.owedAccountId, item.accountId].compactMap { $0 }.first { $0 != current && accounts[$0] != nil }
    }

    private func place(of item: UpcomingItem) -> String {
        let account = item.accountId.flatMap { accounts[$0] }
        switch item.kind {
        case .income: return account.map { "Into \($0.label)" } ?? ""
        case .bill: return account.map { "Charged to \($0.label)" } ?? ""
        case .cardPayment, .loanPayment:
            let owed = item.owedAccountId.flatMap { accounts[$0] }
            return [
                owed.map { owed in owed.mask.map { "\(owed.institution) ••\($0)" } ?? owed.institution },
                account.map { "paid from \($0.label)" },
            ].compactMap { $0 }.joined(separator: " · ")
        }
    }
}

private struct UpcomingRow: View {
    let item: UpcomingItem
    let place: String

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            VStack(spacing: 2) {
                Text(Format.day(item.date, .weekday)).font(.caption).foregroundStyle(Theme.textSecondary)
                Text(Format.day(item.date)).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
            }
            .fixedSize()
            VStack(alignment: .leading, spacing: 4) {
                Text(item.name).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                if !place.isEmpty { Text(place).font(.caption).foregroundStyle(Theme.textSecondary) }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) { badges }
                    VStack(alignment: .leading, spacing: 6) { badges }
                }
                .padding(.top, 2)
            }
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: 2) {
                Text((item.estimated && item.amountCents != nil ? "~" : "") + Format.money(item.amountCents)).amount()
                if let statement = item.statementCents {
                    Text("of \(Format.money(statement)) statement").font(.caption).foregroundStyle(Theme.textSecondary)
                }
            }
            .multilineTextAlignment(.trailing)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var badges: some View {
        Badge(text: kind)
        if item.overdue { Badge(text: "Overdue", icon: "exclamationmark.triangle", tone: .danger) }
        if item.paid { Badge(text: "Minimum paid", icon: "checkmark", tone: .success) }
    }

    private var kind: String {
        switch item.kind {
        case .income: "Income"
        case .bill: "Bill"
        case .cardPayment: "Card minimum"
        case .loanPayment: "Loan payment"
        }
    }
}
