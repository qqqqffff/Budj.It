//
//  AccountsPage.swift
//  Budj.It
//

import SwiftUI

/// Every account, grouped by the bank it comes from.
struct AccountsPage: View {
    let showBanks: () -> Void
    @Environment(AppModel.self) private var model

    private struct Bank: Identifiable {
        let id: String
        let name: String
        let accounts: [Account]
    }

    private func banks(_ overview: Overview) -> [Bank] {
        Dictionary(grouping: overview.accounts, by: \.connectionId)
            .map { id, accounts in Bank(id: id, name: accounts[0].institution, accounts: accounts.sorted { $0.name < $1.name }) }
            .sorted { ($0.name, $0.id) < ($1.name, $1.id) }
    }

    var body: some View {
        NavigationStack {
            Page {
                EnvironmentBadge()
                if let overview = model.overview {
                    let banks = banks(overview)
                    if banks.isEmpty {
                        VStack(spacing: 12) {
                            Text("No accounts yet.").foregroundStyle(Theme.textSecondary)
                            Button("Link a bank", action: showBanks).fontWeight(.medium).linkStyle()
                        }
                        .padding(.vertical, 64)
                        .frame(maxWidth: .infinity)
                    }
                    ForEach(banks) { bank in
                        CardSection(title: bank.name) {
                            VStack(spacing: 0) {
                                ForEach(bank.accounts) { account in
                                    if account.id != bank.accounts.first?.id { RowDivider() }
                                    NavigationLink(value: account.id) { AccountRow(account: account) }
                                        .buttonStyle(RowButtonStyle())
                                }
                            }
                        }
                    }
                } else if let error = model.overviewError {
                    ErrorNote(error: error) { await model.loadOverview(force: true) }
                } else {
                    PageSkeleton()
                }
            }
            .refreshable { await model.loadOverview(force: true) }
            .navigationTitle("Accounts")
            .appToolbar()
            .navigationDestination(for: String.self) { AccountDetailPage(accountId: $0) }
        }
        .task { await model.followOverview() }
    }
}

private struct AccountRow: View {
    let account: Account

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(account.name).foregroundStyle(Theme.textPrimary)
                Text(account.kindLabel + (account.mask.map { " ••\($0)" } ?? ""))
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
            }
            Spacer(minLength: 8)
            Text(Format.money(account.currentCents, currency: account.currency)).amount()
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color(hex: 0x9CA3AF))
                .accessibilityHidden(true)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }
}
