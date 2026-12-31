//
//  LiabilityCards.swift
//  Budj.It
//
//  Loan and card terms, and what a different payment would do.
//

import SwiftUI

struct LiabilityCard: View {
    let liability: Liability

    private struct Fact: Identifiable {
        let label: String
        let value: String
        var note: String?

        var id: String { label }
    }

    var body: some View {
        CardSection(title: liability.isRevolving ? "Card details" : "Loan details") {
            if liability.isOverdue {
                Badge(text: "Payment overdue", icon: "exclamationmark.triangle", tone: .danger)
            } else if let status = liability.statusText {
                Text(Format.words(status))
            }
        } content: {
            VStack(alignment: .leading, spacing: 24) {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 130), spacing: 16, alignment: .topLeading)], alignment: .leading, spacing: 16) {
                    ForEach(facts) { fact in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(fact.label).font(.caption).foregroundStyle(Theme.textSecondary)
                            Text(fact.value).amount()
                            if let note = fact.note { Text(note).font(.caption).foregroundStyle(Theme.textSecondary) }
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
                if let split = liability.nextPaymentSplit {
                    SplitBar(
                        title: "Next payment of \(Format.money(split.paymentCents))",
                        interest: split.interestCents, principal: split.principalCents,
                        note: liability.kind == .mortgage
                            ? "Estimated; escrow, if any, is counted as principal."
                            : "Estimated from the rate and balance."
                    )
                }
                if let interest = liability.ytdInterestCents, let principal = liability.ytdPrincipalCents {
                    SplitBar(title: "Paid this year", interest: interest, principal: principal, note: "Reported by the lender.")
                }
                if !liability.aprs.isEmpty { aprs }
            }
            .padding(20)
        }
    }

    private var facts: [Fact] {
        let l = liability
        var facts: [Fact] = []
        if let due = l.nextPaymentDueDate {
            facts.append(Fact(label: l.isRevolving ? "Minimum due" : "Next payment", value: Format.money(l.nextPaymentCents), note: "Due \(Format.day(due, .long))"))
        }
        if let rate = l.interestRate {
            facts.append(Fact(label: "Interest rate", value: Format.percent(rate), note: l.interestRateType.map(Format.words)))
        }
        if let interest = l.monthlyInterestCents {
            facts.append(Fact(label: "Interest per month", value: "~\(Format.money(interest))", note: "At today’s balance"))
        }
        if l.isRevolving, let statement = l.lastStatementCents {
            facts.append(Fact(label: "Last statement", value: Format.money(statement), note: l.lastStatementDate.map { Format.day($0) }))
        }
        if let paid = l.lastPaymentCents {
            facts.append(Fact(label: "Last payment", value: Format.money(paid), note: l.lastPaymentDate.map { Format.day($0) }))
        }
        if let pastDue = l.pastDueCents, pastDue != 0 { facts.append(Fact(label: "Past due", value: Format.money(pastDue))) }
        if let unpaid = l.outstandingInterestCents { facts.append(Fact(label: "Unpaid interest", value: Format.money(unpaid))) }
        if let original = l.originationCents {
            facts.append(Fact(label: "Original amount", value: Format.money(original), note: l.originationDate.map { Format.day($0, .monthYear) }))
        }
        if let ends = l.payoffDate { facts.append(Fact(label: "Ends", value: Format.day(ends, .monthYear))) }
        if let plan = l.planText { facts.append(Fact(label: "Plan", value: Format.words(plan))) }
        return facts
    }

    private var aprs: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Rates").font(.caption.weight(.semibold)).foregroundStyle(Theme.textSecondary).padding(.bottom, 8)
            ForEach(Array(liability.aprs.enumerated()), id: \.offset) { _, apr in
                RowDivider()
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(Format.words(apr.type))
                        Text("\(Format.money(apr.balanceCents)) at this rate · \(Format.money(apr.interestCents)) interest charged")
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }
                    Spacer(minLength: 8)
                    Text(Format.percent(apr.rate)).amount()
                }
                .padding(.vertical, 8)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// Interest against principal, as one bar with both amounts written out.
private struct SplitBar: View {
    let title: String
    let interest: Int
    let principal: Int
    let note: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.caption).foregroundStyle(Theme.textSecondary)
            GeometryReader { geometry in
                let share = Double(interest) / Double(max(interest + principal, 1))
                HStack(spacing: 2) {
                    if interest > 0 { Theme.series2.frame(width: geometry.size.width * share) }
                    if principal > 0 { Theme.series1 }
                }
                .clipShape(.capsule)
            }
            .frame(height: 8)
            .accessibilityHidden(true)
            ViewThatFits(in: .horizontal) {
                HStack {
                    part(interest, "interest", Theme.series2)
                    Spacer(minLength: 8)
                    part(principal, "principal", Theme.series1)
                }
                VStack(alignment: .leading, spacing: 4) {
                    part(interest, "interest", Theme.series2)
                    part(principal, "principal", Theme.series1)
                }
            }
            Text(note).font(.caption).foregroundStyle(Theme.textSecondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func part(_ cents: Int, _ name: String, _ color: Color) -> some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
            Text(Format.money(cents)).amount()
            Text(name)
        }
        .fixedSize()
    }
}

struct PayoffCard: View {
    let accountId: String
    let liability: Liability
    let balance: Int
    @Environment(AppModel.self) private var model
    @State private var text: String
    @State private var comparison: PayoffComparison?
    @State private var error: APIError?
    @FocusState private var isEditing: Bool

    init(accountId: String, liability: Liability, balance: Int) {
        self.accountId = accountId
        self.liability = liability
        self.balance = balance
        _text = State(initialValue: String(Self.startingDollars(liability)))
    }

    /// Starts from a payment that makes progress even when the minimum doesn't.
    static func startingDollars(_ liability: Liability) -> Int {
        let base = max(Double(liability.nextPaymentCents ?? 0), Double(liability.monthlyInterestCents ?? 0) * 1.2, 2500)
        return Int((base * 1.5 / 1000).rounded(.up)) * 10
    }

    private struct Question: Equatable {
        let cents: Int?
        let balance: Int
    }

    private var question: Question {
        let dollars = Double(text.replacing(",", with: "")) ?? 0
        let cents = (dollars * 100).rounded()
        return Question(cents: cents > 0 && cents < 1e11 ? Int(cents) : nil, balance: balance)
    }

    private var required: String { liability.isRevolving ? "minimum" : "scheduled payment" }

    var body: some View {
        CardSection(title: "What a different payment does") {
            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 12) {
                    Text("If I pay")
                    HStack(spacing: 4) {
                        Text("$").foregroundStyle(Theme.textSecondary)
                        TextField("Amount", text: $text)
                            .keyboardType(.decimalPad)
                            .monospacedDigit()
                            .foregroundStyle(Theme.textPrimary)
                            .focused($isEditing)
                            .accessibilityLabel("Monthly payment in dollars")
                    }
                    .padding(.horizontal, 12)
                    .frame(maxWidth: 130, minHeight: 44)
                    .overlay {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(isEditing ? Theme.accent : Color(hex: 0xD1D5DB), lineWidth: isEditing ? 2 : 1)
                    }
                    Text("every month")
                }
                if let error { ErrorNote(error: error) }
                if let comparison { result(comparison) }
                Text("Assumes the rate stays the same, no new charges, and a fixed payment. An estimate, not financial advice.")
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
            }
            .padding(20)
        }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { isEditing = false }
            }
        }
        .task(id: question) { await compare() }
    }

    private func compare() async {
        guard let cents = question.cents else { return }
        do {
            // Wait for a pause in typing.
            if comparison != nil { try await Task.sleep(for: .milliseconds(300)) }
            comparison = try await model.request {
                try await $0.get("accounts/\(accountId)/payoff", query: ["payment_cents": String(cents)])
            }
            error = nil
        } catch let failure as APIError {
            error = failure
        } catch {}
    }

    @ViewBuilder private func result(_ comparison: PayoffComparison) -> some View {
        let plan = comparison.proposed
        let now = comparison.current
        if let months = plan.months {
            VStack(spacing: 0) {
                if let now {
                    planRow(now, name: Format.words(required))
                    RowDivider()
                }
                planRow(plan, name: "Your payment")
            }
            if let nowMonths = now?.months, let before = now?.totalInterestCents, let after = plan.totalInterestCents, before != after {
                Text(before > after
                    ? "Saves \(Format.money(before - after)) in interest and \(Format.months(nowMonths - months)) compared with the \(required)."
                    : "Costs \(Format.money(after - before)) more in interest than the \(required).")
                    .fontWeight(.medium)
                    .foregroundStyle(Theme.textPrimary)
            }
            TrendChart(
                title: "Amount owed",
                series: (now?.months != nil ? [.init(label: Format.words(required), color: Theme.series1, cents: now?.balances ?? [])] : [])
                    + [.init(label: "Your payment", color: Theme.series2, cents: plan.balances)],
                fromZero: true,
                when: { $0 == 0 ? "Today" : "In \(Format.months($0))" }
            )
        } else {
            Notice(text: "\(Format.money(plan.paymentCents)) a month doesn’t pay this off: about \(Format.money(plan.interestCents)) of it goes to interest.")
        }
    }

    private func planRow(_ plan: PayoffPlan, name: String) -> some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(Format.money(plan.paymentCents)) a month").amount()
                Text(name).font(.caption).foregroundStyle(Theme.textSecondary)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                Text(plan.months.map { "Paid off in \(Format.months($0))" } ?? "Never paid off").amount()
                Text("\(Format.money(plan.totalInterestCents)) total interest").font(.caption).foregroundStyle(Theme.textSecondary)
                Text("\(Format.money(plan.interestCents)) interest in the next payment").font(.caption).foregroundStyle(Theme.textSecondary)
            }
            .multilineTextAlignment(.trailing)
        }
        .padding(.vertical, 10)
        .accessibilityElement(children: .combine)
    }
}
