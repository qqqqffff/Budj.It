//
//  OverviewPage.swift
//  Budj.It
//

import SwiftUI

struct OverviewPage: View {
    let showBanks: () -> Void
    @Environment(AppModel.self) private var model
    @State private var path: [String] = []

    var body: some View {
        NavigationStack(path: $path) {
            Page {
                EnvironmentBadge()
                TestingBanner()
                if let overview = model.overview {
                    if overview.connections.isEmpty {
                        Welcome(showBanks: showBanks)
                    } else {
                        OverviewContent(overview: overview, showBanks: showBanks) { path.append($0.id) }
                    }
                } else if let error = model.overviewError {
                    ErrorNote(error: error) { await model.loadOverview(force: true) }
                } else {
                    PageSkeleton()
                }
            }
            .refreshable { await model.loadOverview(force: true) }
            .navigationTitle("Overview")
            .appToolbar()
            .navigationDestination(for: String.self) { AccountDetailPage(accountId: $0) }
        }
        .task { await model.followOverview() }
    }
}

/// For accounts from the testing period, until someone subscribes.
private struct TestingBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let until = model.viewer?.testing?.until {
            Banner(tone: .warning) {
                Text("Your account was made while Budj.It was being tested. Subscribe by \(Format.day(String(until.prefix(10)), .full)) to keep using it.")
                Button { Task { await model.signOut() } } label: { Text("Sign in again to subscribe").fontWeight(.medium).underline() }
            }
        }
    }
}

private struct OverviewContent: View {
    let overview: Overview
    let showBanks: () -> Void
    let open: (Account) -> Void
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        let columns = sizeClass == .regular
            ? AnyLayout(HStackLayout(alignment: .top, spacing: 24))
            : AnyLayout(VStackLayout(spacing: 24))
        let accounts = Dictionary(overview.accounts.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let outlook = Outlook(overview)

        notices
        SummaryCard(overview: overview)
        columns {
            BreakdownCard(breakdown: .held(overview), empty: "No bank or brokerage accounts linked.", open: open)
            BreakdownCard(breakdown: .owed(overview), empty: "No cards or loans linked.", open: open)
        }

        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Next two weeks")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(Theme.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                Text("\(Format.day(overview.upcoming.from)) – \(Format.day(overview.upcoming.to))")
                    .foregroundStyle(Theme.textSecondary)
            }
            columns {
                CardSection(title: "Going out") {
                    Text(outlook.outgoingSummary).monospacedDigit()
                } content: {
                    UpcomingList(items: outlook.outgoing, accounts: accounts, empty: "No bills or payments expected.")
                }
                CardSection(title: "Coming in") {
                    Text(Format.money(outlook.incomeCents)).amount()
                } content: {
                    UpcomingList(items: outlook.income, accounts: accounts, empty: "No pay or interest expected.")
                }
            }
            Text("~ marks an estimate based on past activity. Card and loan amounts come from the lender.")
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
        }
    }

    @ViewBuilder private var notices: some View {
        let broken = overview.connections.filter { $0.status == .loginRequired || $0.status == .pendingDisconnect }
        let loading = overview.connections.filter(\.isLoading)
        if !broken.isEmpty {
            Banner(tone: .warning) {
                Text("\(broken.map(\.institutionName).joined(separator: ", ")) \(broken.count == 1 ? "needs" : "need") you to sign in again to stay up to date.")
                Button(action: showBanks) { Text("Fix it in Banks").fontWeight(.medium).underline() }
            }
        }
        if !loading.isEmpty {
            Notice(text: "Loading \(loading.map(\.institutionName).joined(separator: ", ")). This can take a minute or two.")
        }
    }
}

/// The next two weeks, split the way the website splits them.
struct Outlook {
    let income: [UpcomingItem]
    let outgoing: [UpcomingItem]
    let incomeCents: Int
    let fromBankCents: Int
    /// Nil when no bill is charged to a card.
    let onCardsCents: Int?

    init(_ overview: Overview) {
        let cards = Set(overview.accounts.filter { $0.category == .credit }.map(\.id))
        let sum = { (items: [UpcomingItem]) in items.reduce(0) { $0 + ($1.amountCents ?? 0) } }
        // A bill put on a card doesn't leave the bank until the card is paid.
        let isOnCard = { (item: UpcomingItem) in item.kind == .bill && item.accountId.map(cards.contains) == true }

        income = overview.upcoming.items.filter { $0.kind == .income }
        outgoing = overview.upcoming.items.filter { $0.kind != .income }
        let unpaid = outgoing.filter { !$0.paid }
        let onCards = unpaid.filter(isOnCard)
        incomeCents = sum(income)
        fromBankCents = sum(unpaid.filter { !isOnCard($0) })
        onCardsCents = onCards.isEmpty ? nil : sum(onCards)
    }

    var outgoingSummary: String {
        let bank = "\(Format.money(fromBankCents)) from your bank"
        return onCardsCents.map { "\(bank) · \(Format.money($0)) on cards" } ?? bank
    }
}

private struct SummaryCard: View {
    let overview: Overview

    var body: some View {
        let oldest = overview.connections.compactMap(\.refreshedAt).min()
        VStack(alignment: .leading, spacing: 16) {
            stat("Net worth", Format.money(overview.netWorthCents), font: .title.bold())
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 24) { parts }
                VStack(alignment: .leading, spacing: 12) { parts }
            }
            Text("Updated \(Format.ago(oldest))")
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    @ViewBuilder private var parts: some View {
        stat("You have", Format.money(overview.assetsCents), font: .headline)
        stat("You owe", Format.money(overview.debtsCents), font: .headline)
    }

    private func stat(_ label: String, _ value: String, font: Font) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption).foregroundStyle(Theme.textSecondary)
            Text(value).font(font).monospacedDigit().foregroundStyle(Theme.textPrimary)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct Welcome: View {
    let showBanks: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Text("Link your first bank").font(.title2.bold()).foregroundStyle(Theme.textPrimary)
            Text("Budj.It shows your balances, loans and cards in one place, with the bills and pay to expect over the next two weeks.")
                .multilineTextAlignment(.center)
            Button("Link a bank", action: showBanks).buttonStyle(PrimaryButtonStyle())
        }
        .padding(32)
        .frame(maxWidth: 512)
        .card()
        .frame(maxWidth: .infinity)
    }
}

#if DEBUG
#Preview {
    OverviewPage(showBanks: {})
        .environment(AppModel(overview: .sample))
        .environment(AppLock())
}
#endif
