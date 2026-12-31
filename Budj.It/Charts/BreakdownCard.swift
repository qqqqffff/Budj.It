//
//  BreakdownCard.swift
//  Budj.It
//

import Charts
import SwiftUI

/// A donut with one slice per account, and the same accounts listed under it by
/// category. Pressing a slice or a row opens the account.
struct BreakdownCard: View {
    let breakdown: Breakdown
    /// What the empty state says, e.g. "No accounts linked."
    let empty: String
    let open: (Account) -> Void

    var body: some View {
        CardSection(title: breakdown.title) {
            if breakdown.sections.isEmpty {
                EmptyNote(text: empty)
            } else {
                if !breakdown.slices.isEmpty {
                    DonutChart(breakdown: breakdown, open: open)
                        .frame(maxWidth: 260)
                        .frame(maxWidth: .infinity)
                        .padding(20)
                }
                ForEach(breakdown.sections) { section in
                    BreakdownSection(section: section, breakdown: breakdown, open: open)
                }
                if let note = breakdown.note {
                    RowDivider()
                    Text(note)
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 12)
                }
            }
        }
    }
}

struct DonutChart: View {
    let breakdown: Breakdown
    let open: (Account) -> Void

    private static let innerRatio: CGFloat = 0.64

    var body: some View {
        Chart(breakdown.slices) { entry in
            SectorMark(
                angle: .value("Balance", entry.sliceCents),
                innerRadius: .ratio(Self.innerRatio),
                angularInset: breakdown.slices.count > 1 ? 1 : 0
            )
            .cornerRadius(3)
            .foregroundStyle(entry.color)
        }
        .chartLegend(.hidden)
        .chartOverlay { proxy in
            GeometryReader { geometry in
                if let anchor = proxy.plotFrame {
                    let frame = geometry[anchor]
                    Color.clear
                        .contentShape(.rect)
                        .gesture(SpatialTapGesture().onEnded { tap in
                            if let entry = breakdown.slice(at: tap.location, in: frame, innerRatio: Self.innerRatio) {
                                open(entry.account)
                            }
                        })
                    total(width: frame.width * Self.innerRatio * 0.85)
                        .position(x: frame.midX, y: frame.midY)
                        .allowsHitTesting(false)
                }
            }
        }
        .aspectRatio(1, contentMode: .fit)
        // The rows below are the accessible version, each opening its account.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(breakdown.title), \(Format.money(breakdown.totalCents)). Donut chart; each account is listed below.")
        .accessibilityAddTraits(.isImage)
        .accessibilityIdentifier("donut-\(breakdown.title)")
    }

    private func total(width: CGFloat) -> some View {
        VStack(spacing: 4) {
            Text("Total")
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
            Text(Format.money(breakdown.totalCents))
                .font(.title3.bold())
                .monospacedDigit()
                .foregroundStyle(Theme.textPrimary)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.4)
        .frame(width: width)
    }
}

private struct BreakdownSection: View {
    let section: Breakdown.Section
    let breakdown: Breakdown
    let open: (Account) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text(section.group.label)
                Spacer(minLength: 8)
                Text(Format.money(section.totalCents)).monospacedDigit()
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.textSecondary)
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
            .background(Theme.page)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ForEach(section.entries) { entry in
                if entry.id != section.entries.first?.id { RowDivider() }
                Button { open(entry.account) } label: {
                    BreakdownRow(entry: entry, share: breakdown.share(of: entry))
                }
                .buttonStyle(RowButtonStyle())
            }
        }
    }
}

private struct BreakdownRow: View {
    let entry: Breakdown.Entry
    let share: Double

    var body: some View {
        HStack(spacing: 12) {
            Circle()
                .fill(entry.sliceCents > 0 ? entry.color : .clear)
                .strokeBorder(entry.color, lineWidth: 2)
                .frame(width: 10, height: 10)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.account.label)
                    .fontWeight(.medium)
                    .foregroundStyle(Theme.textPrimary)
                Text(entry.account.institution)
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                Text(Format.money(entry.account.currentCents, currency: entry.account.currency)).amount()
                if share > 0 {
                    Text(Format.share(share))
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(Theme.textSecondary)
                }
            }
            .layoutPriority(1)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }
}
