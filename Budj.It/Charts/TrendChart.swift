//
//  TrendChart.swift
//  Budj.It
//

import Charts
import SwiftUI

/// Balances over time. Press and drag to read a day; every series shares one axis.
struct TrendChart: View {
    struct Series: Identifiable {
        let label: String
        let color: Color
        let cents: [Int]

        var id: String { label }
    }

    let title: String
    let series: [Series]
    var fromZero = false
    /// The words for a position on the x axis.
    let when: (Int) -> String

    @State private var selection: Int?

    private var last: Int { max((series.map(\.cents.count).max() ?? 1) - 1, 1) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            Chart {
                ForEach(series) { line in
                    ForEach(Array(line.cents.enumerated()), id: \.offset) { index, cents in
                        LineMark(x: .value("When", index), y: .value(line.label, Double(cents)), series: .value("Series", line.label))
                            .foregroundStyle(line.color)
                            .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                    }
                }
                if let position {
                    RuleMark(x: .value("When", position)).foregroundStyle(Color(hex: 0x9CA3AF)).lineStyle(StrokeStyle(lineWidth: 1))
                    ForEach(series) { line in
                        if let cents = value(of: line, at: position) {
                            PointMark(x: .value("When", position), y: .value(line.label, Double(cents)))
                                .foregroundStyle(line.color)
                        }
                    }
                }
            }
            .chartLegend(.hidden)
            .chartXScale(domain: 0...last)
            .chartYScale(domain: .automatic(includesZero: fromZero))
            .chartXSelection(value: $selection)
            .chartXAxis {
                AxisMarks(values: last > 1 ? [0, last / 2, last] : [0, last]) { mark in
                    if let index = mark.as(Int.self) {
                        AxisValueLabel(anchor: index == 0 ? .topLeading : index == last ? .topTrailing : .top) {
                            Text(when(index)).font(.caption2).foregroundStyle(Theme.textSecondary)
                        }
                    }
                }
            }
            .chartYAxis {
                AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { mark in
                    AxisGridLine().foregroundStyle(Theme.border)
                    AxisValueLabel {
                        if let cents = mark.as(Double.self) {
                            Text(Format.compactMoney(cents)).font(.caption2).foregroundStyle(Theme.textSecondary)
                        }
                    }
                }
            }
            .frame(height: 200)
            .accessibilityLabel(title)
        }
    }

    private var position: Int? { selection.map { min(max($0, 0), last) } }

    private func value(of line: Series, at index: Int) -> Int? {
        line.cents.indices.contains(index) ? line.cents[index] : line.cents.last
    }

    /// The title, or the values being read; a legend whenever there are two lines.
    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                Spacer()
                if let position { Text(when(position)).foregroundStyle(Theme.textSecondary) }
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { legend }
                VStack(alignment: .leading, spacing: 4) { legend }
            }
        }
        .font(.caption)
    }

    @ViewBuilder private var legend: some View {
        ForEach(series) { line in
            HStack(spacing: 6) {
                if series.count > 1 {
                    Capsule().fill(line.color).frame(width: 16, height: 2).accessibilityHidden(true)
                    Text(line.label)
                }
                Text(Format.money(value(of: line, at: position ?? (series.count > 1 ? 0 : last)))).amount()
            }
        }
    }
}
