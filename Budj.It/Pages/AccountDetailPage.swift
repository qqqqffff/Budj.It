//
//  AccountDetailPage.swift
//  Budj.It
//

import SwiftUI

struct AccountDetailPage: View {
    let accountId: String
    @Environment(AppModel.self) private var model
    @State private var detail: AccountDetail?
    @State private var error: APIError?
    /// When Refresh may be used again, from what the server reported.
    @State private var refreshableAt = Date.distantPast

    var body: some View {
        Page {
            EnvironmentBadge()
            if let detail {
                if let error { ErrorNote(error: error) { await load() } }
                content(detail)
            } else if let error {
                ErrorNote(error: error) { await load() }
            } else {
                PageSkeleton()
            }
        }
        .navigationTitle("Account")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
    }

    private func load() async {
        do {
            show(try await model.request { try await $0.get("accounts/\(accountId)", query: ["today": Format.today()]) })
        } catch let failure as APIError {
            error = failure
        } catch {}
    }

    private func show(_ new: AccountDetail) {
        detail = new
        error = nil
        refreshableAt = .now + TimeInterval(new.refresh.cooldownSeconds)
    }

    @ViewBuilder private func content(_ detail: AccountDetail) -> some View {
        let account = detail.account
        let owed = account.category.isOwed
        let others = Dictionary((model.overview?.accounts ?? [account]).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

        AccountHeader(account: account)
        RefreshControl(accountId: accountId, refreshedAt: account.refreshedAt, refreshableAt: $refreshableAt, onRefresh: show)
        if !detail.refresh.notices.isEmpty {
            Notice(text: "\(account.institution) didn’t provide: \(detail.refresh.notices.joined(separator: ", ")).")
        }
        if account.connectionStatus == .loginRequired {
            Notice(text: "This is the last saved data. Sign in to \(account.institution) again from Banks to update it.")
        }
        DeltaCard(deltas: detail.deltas, owed: owed, currency: account.currency)
        if detail.history.count > 1 {
            TrendChart(
                title: owed ? "Amount owed, daily" : "Balance, daily",
                series: [.init(label: owed ? "Owed" : "Balance", color: Theme.series1, cents: detail.history.map(\.currentCents))],
                when: { detail.history.indices.contains($0) ? Format.day(detail.history[$0].day) : "" }
            )
            .padding(20)
            .card()
        }
        if let liability = detail.liability {
            LiabilityCard(liability: liability)
            if liability.interestRate != nil, let balance = account.currentCents, balance > 0 {
                PayoffCard(accountId: accountId, liability: liability, balance: balance)
            }
        }
        if !detail.upcoming.isEmpty {
            CardSection(title: "Next two weeks") {
                UpcomingList(items: detail.upcoming, accounts: others, current: accountId)
            }
        }
        if !detail.holdings.isEmpty { HoldingsCard(holdings: detail.holdings) }
        TransactionsCard(month: detail.month, isLoan: account.type == "loan")
    }
}

private struct AccountHeader: View {
    let account: Account

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(account.institution) · \(account.kindLabel)").foregroundStyle(Theme.textSecondary)
            Text(account.label)
                .font(.title2.bold())
                .foregroundStyle(Theme.textPrimary)
                .accessibilityAddTraits(.isHeader)
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(Format.money(account.currentCents, currency: account.currency))
                    .font(.title.bold())
                    .monospacedDigit()
                    .foregroundStyle(Theme.textPrimary)
                if account.category.isOwed { Text("owed").foregroundStyle(Theme.textSecondary) }
            }
            .padding(.top, 6)
            let limits = [
                account.availableCents.map { "\(Format.money($0, currency: account.currency)) available" },
                account.limitCents.map { "\(Format.money($0, currency: account.currency)) limit" },
            ].compactMap { $0 }
            if !limits.isEmpty { Text(limits.joined(separator: " · ")).foregroundStyle(Theme.textSecondary) }
        }
    }
}

/// The server enforces the 5 minutes; this only counts down what it reported.
private struct RefreshControl: View {
    let accountId: String
    let refreshedAt: String?
    @Binding var refreshableAt: Date
    let onRefresh: (AccountDetail) -> Void
    @Environment(AppModel.self) private var model
    @State private var isRefreshing = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let left = max(0, Int(refreshableAt.timeIntervalSince(context.date).rounded(.up)))
                    Button { Task { await refresh() } } label: {
                        Text(isRefreshing ? "Refreshing…" : left > 0 ? "Refresh in \(left / 60):\(left % 60 < 10 ? "0" : "")\(left % 60)" : "Refresh")
                            .monospacedDigit()
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(isRefreshing || left > 0)
                }
                Text("Updated \(Format.ago(refreshedAt))").font(.caption).foregroundStyle(Theme.textSecondary)
            }
            if let error { Text(error).font(.caption).foregroundStyle(Theme.bad) }
        }
    }

    private func refresh() async {
        isRefreshing = true
        error = nil
        defer { isRefreshing = false }
        do {
            onRefresh(try await model.request { try await $0.post("accounts/\(accountId)/refresh", query: ["today": Format.today()]) })
            await model.loadOverview(force: true)
        } catch let failure as APIError {
            if let wait = failure.retryAfter { refreshableAt = .now + TimeInterval(wait) }
            if failure.status != 429 { error = failure.message }
        } catch {}
    }
}

private struct DeltaCard: View {
    let deltas: AccountDetail.Deltas
    let owed: Bool
    let currency: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize >= .xxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 16))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
        layout {
            tile("Since yesterday", deltas.day)
            tile("Past 7 days", deltas.week)
            tile("This month", deltas.month)
        }
        .padding(16)
        .card()
    }

    private func tile(_ label: String, _ delta: Delta?) -> some View {
        let change = delta?.changeCents ?? 0
        let good = owed ? change < 0 : change > 0
        return VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption).foregroundStyle(Theme.textSecondary)
            Text(delta == nil ? "—" : (change == 0 ? "" : change > 0 ? "▲ " : "▼ ") + Format.signed(change, currency: currency))
                .fontWeight(.medium)
                .monospacedDigit()
                .foregroundStyle(change == 0 ? Theme.textPrimary : good ? Theme.good : Theme.bad)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .accessibilityLabel(delta == nil ? "Unknown" : Format.signed(change, currency: currency))
            if delta == nil || delta?.estimated == true {
                Text(delta == nil ? "Not enough history yet" : "From transactions")
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct HoldingsCard: View {
    let holdings: [Holding]

    var body: some View {
        CardSection(title: "Holdings") {
            VStack(spacing: 0) {
                ForEach(holdings) { holding in
                    if holding.id != holdings.first?.id { RowDivider() }
                    HStack(alignment: .top, spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(holding.ticker ?? holding.name).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                            if holding.ticker != nil { Text(holding.name).font(.caption).foregroundStyle(Theme.textSecondary) }
                            Text("\(Format.quantity(holding.quantity)) shares").font(.caption).foregroundStyle(Theme.textSecondary)
                        }
                        Spacer(minLength: 8)
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(Format.money(holding.valueCents)).amount()
                            if let cost = holding.costBasisCents {
                                Text("\(Format.signed(holding.valueCents - cost)) gain")
                                    .font(.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(Theme.textSecondary)
                            }
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }
}

private struct TransactionsCard: View {
    let month: AccountDetail.Month
    let isLoan: Bool

    var body: some View {
        CardSection(title: "This month’s transactions") {
            if !month.transactions.isEmpty {
                Text("\(Format.money(month.moneyInCents)) in · \(Format.money(month.moneyOutCents)) out").monospacedDigit()
            }
        } content: {
            if month.transactions.isEmpty {
                EmptyNote(text: isLoan
                    ? "This lender doesn’t share individual transactions, or there are none this month."
                    : "None so far this month.")
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(month.transactions) { transaction in
                        VStack(spacing: 0) {
                            if transaction.id != month.transactions.first?.id { RowDivider() }
                            row(transaction)
                        }
                    }
                }
            }
        }
    }

    private func row(_ transaction: Transaction) -> some View {
        let detail = [transaction.category.map(Format.words), transaction.pending ? "Pending" : nil].compactMap { $0 }
        return HStack(spacing: 16) {
            Text(Format.day(transaction.date)).font(.caption).foregroundStyle(Theme.textSecondary).fixedSize()
            VStack(alignment: .leading, spacing: 2) {
                Text(transaction.merchantName ?? transaction.name).foregroundStyle(Theme.textPrimary)
                if !detail.isEmpty { Text(detail.joined(separator: " · ")).font(.caption).foregroundStyle(Theme.textSecondary) }
            }
            Spacer(minLength: 0)
            Text(Format.signed(-transaction.amountCents, currency: transaction.currency))
                .fontWeight(.medium)
                .monospacedDigit()
                .foregroundStyle(transaction.amountCents < 0 ? Theme.good : Theme.textPrimary)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }
}
