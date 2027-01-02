//
//  Theme.swift
//  Budj.It
//
//  app_design_guidelines.md §2 tokens and §3 components, mapped to iOS by §9.
//

import SwiftUI

extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double(hex >> 16 & 0xFF) / 255,
            green: Double(hex >> 8 & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}

enum Theme {
    static let page = Color(hex: 0xF9FAFB)
    static let surface = Color.white
    static let border = Color(hex: 0xE5E7EB)
    static let divider = Color(hex: 0xF3F4F6)
    static let textPrimary = Color(hex: 0x111827)
    static let textBody = Color(hex: 0x374151)
    static let textSecondary = Color(hex: 0x6B7280)
    static let accent = Color(hex: 0x2563EB)
    static let good = Color(hex: 0x15803D)
    static let bad = Color(hex: 0xB91C1C)
    /// Chart series, in order (§2 Color).
    static let series1 = Color(hex: 0x2563EB)
    static let series2 = Color(hex: 0x0891B2)
}

// MARK: Buttons

struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.white)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(configuration.isPressed ? Color(hex: 0x1D4ED8) : Theme.accent, in: .rect(cornerRadius: 10, style: .continuous))
            .opacity(isEnabled ? 1 : 0.5)
    }
}

struct SecondaryButtonStyle: ButtonStyle {
    var tint = Theme.textBody
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .background(configuration.isPressed ? Theme.page : Theme.surface, in: .rect(cornerRadius: 10, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color(hex: 0xD1D5DB)) }
            .opacity(isEnabled ? 1 : 0.5)
    }
}

/// A list row that shades while pressed.
struct RowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(.rect)
            .background(configuration.isPressed ? Theme.page : .clear)
    }
}

// MARK: Surfaces

extension View {
    func card() -> some View {
        background(Theme.surface)
            .clipShape(.rect(cornerRadius: 12, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.border) }
    }

    /// `.link`: a tertiary action. Said outright, since text colors are inherited.
    func linkStyle() -> some View {
        foregroundStyle(Theme.accent)
    }

    /// `.amount`: money and other figures.
    func amount() -> some View {
        fontWeight(.medium).foregroundStyle(Theme.textPrimary).monospacedDigit()
    }
}

/// The scrolling page every screen sits on.
struct Page<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) { content }
                .frame(maxWidth: 1152, alignment: .leading)
                .padding(16)
                .frame(maxWidth: .infinity)
        }
        .background(Theme.page)
        .foregroundStyle(Theme.textBody)
        .font(.subheadline)
    }
}

/// A titled card, like the website's `Section`.
struct CardSection<Aside: View, Content: View>: View {
    let title: String
    @ViewBuilder let aside: Aside
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline) {
                    heading
                    Spacer(minLength: 8)
                    aside
                }
                VStack(alignment: .leading, spacing: 4) {
                    heading
                    aside
                }
            }
            .foregroundStyle(Theme.textSecondary)
            .padding(.horizontal, 20)
            .padding(.vertical, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
            Divider().overlay(Theme.divider)
            content
        }
        .card()
    }

    private var heading: some View {
        Text(title)
            .font(.body.weight(.semibold))
            .foregroundStyle(Theme.textPrimary)
            .accessibilityAddTraits(.isHeader)
    }
}

extension CardSection where Aside == EmptyView {
    init(title: String, @ViewBuilder content: () -> Content) {
        self.init(title: title, aside: { EmptyView() }, content: content)
    }
}

/// Rows with a hairline between them.
struct RowDivider: View {
    var body: some View {
        Rectangle().fill(Theme.divider).frame(height: 1)
    }
}

struct EmptyNote: View {
    let text: String

    var body: some View {
        Text(text)
            .foregroundStyle(Theme.textSecondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 20)
            .padding(.vertical, 28)
            .frame(maxWidth: .infinity)
    }
}

// MARK: Notices

struct Banner<Content: View>: View {
    enum Tone { case info, warning, danger }

    let tone: Tone
    @ViewBuilder let content: Content

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: icon).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 8) { content }
            Spacer(minLength: 0)
        }
        .font(.subheadline)
        .foregroundStyle(foreground)
        .tint(foreground)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(background, in: .rect(cornerRadius: 10, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(border) }
    }

    private var icon: String {
        switch tone {
        case .info: "info.circle"
        case .warning: "exclamationmark.triangle"
        case .danger: "exclamationmark.circle"
        }
    }
    private var foreground: Color {
        switch tone {
        case .info: Color(hex: 0x1D4ED8)
        case .warning: Color(hex: 0xB45309)
        case .danger: Color(hex: 0xB91C1C)
        }
    }
    private var background: Color {
        switch tone {
        case .info: Color(hex: 0xEFF6FF)
        case .warning: Color(hex: 0xFFFBEB)
        case .danger: Color(hex: 0xFEF2F2)
        }
    }
    private var border: Color {
        switch tone {
        case .info: Color(hex: 0xBFDBFE)
        case .warning: Color(hex: 0xFDE68A)
        case .danger: Color(hex: 0xFECACA)
        }
    }
}

struct Notice: View {
    let text: String

    var body: some View {
        Banner(tone: .warning) { Text(text) }
    }
}

struct ErrorNote: View {
    let error: APIError
    var retry: (() async -> Void)?

    var body: some View {
        Banner(tone: .danger) {
            Text(error.message)
            if let retry {
                Button { Task { await retry() } } label: { Text("Try again").fontWeight(.medium).underline() }
            }
        }
    }
}

struct Badge: View {
    enum Tone { case neutral, danger, warning, success }

    let text: String
    var icon: String?
    var tone = Tone.neutral

    var body: some View {
        HStack(spacing: 4) {
            if let icon { Image(systemName: icon).accessibilityHidden(true) }
            Text(text)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(colors.0)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(colors.1, in: .capsule)
    }

    private var colors: (Color, Color) {
        switch tone {
        case .neutral: (Theme.textBody, Theme.divider)
        case .danger: (Color(hex: 0xB91C1C), Color(hex: 0xFEF2F2))
        case .warning: (Color(hex: 0xB45309), Color(hex: 0xFFFBEB))
        case .success: (Color(hex: 0x15803D), Color(hex: 0xF0FDF4))
        }
    }
}

/// Shown while banks are Plaid's test ones, as in the website's navbar.
struct SandboxBadge: View {
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { parts }
            VStack(alignment: .leading, spacing: 4) { parts }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var parts: some View {
        Badge(text: "Sandbox", icon: "flask", tone: .warning)
        Text("Test banks only, no real accounts").font(.caption).foregroundStyle(Theme.textSecondary)
    }
}

/// Which environment the data on a page is from. Says nothing in production, except to
/// admins who can switch.
struct EnvironmentBadge: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.isSandbox {
            SandboxBadge()
        } else if model.viewer?.environments?.isEmpty == false {
            Badge(text: "Production", icon: "building.columns")
        }
    }
}

/// Placeholder blocks shaped like the page they stand in for.
struct PageSkeleton: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 24) {
            block(height: 96)
            block(height: 320)
            block(height: 200)
        }
        .phaseAnimator([1, 0.5]) { view, opacity in
            view.opacity(reduceMotion ? 1 : opacity)
        } animation: { _ in .easeInOut(duration: 1) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading")
    }

    private func block(height: CGFloat) -> some View {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(Theme.divider)
            .frame(maxWidth: .infinity)
            .frame(height: height)
    }
}

/// The favicon's glyph on its 32×32 grid.
struct BudjitIcon: View {
    var size: CGFloat = 26

    var body: some View {
        Canvas { context, canvas in
            context.scaleBy(x: canvas.width / 32, y: canvas.height / 32)
            context.fill(Path(roundedRect: CGRect(x: 0, y: 0, width: 32, height: 32), cornerRadius: 8), with: .color(Theme.accent))
            var pie = Path()
            pie.move(to: CGPoint(x: 16, y: 16))
            pie.addArc(center: CGPoint(x: 16, y: 16), radius: 9, startAngle: .degrees(0), endAngle: .degrees(270), clockwise: false)
            pie.closeSubpath()
            context.fill(pie, with: .color(.white))
            var slice = Path()
            slice.move(to: CGPoint(x: 19, y: 13))
            slice.addLine(to: CGPoint(x: 19, y: 5.5))
            slice.addQuadCurve(to: CGPoint(x: 26.5, y: 13), control: CGPoint(x: 25, y: 7))
            slice.closeSubpath()
            context.fill(slice, with: .color(Color(hex: 0x93C5FD)))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
