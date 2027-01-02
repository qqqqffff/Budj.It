//
//  ConfirmFields.swift
//  Budj.It
//
//  Asks for the password or an emailed code before Face ID or Touch ID is added.
//

import SwiftUI

/// The pause between two emailed codes. Apollo SFS enforces it; this shows it.
enum CodeWait {
    static let interval: TimeInterval = 30

    /// Whole seconds left, or nil when a code can be sent.
    static func secondsLeft(until next: Date?, at now: Date) -> Int? {
        guard let next, next > now else { return nil }
        return Int(next.timeIntervalSince(now).rounded(.up))
    }

    /// How much of the pause has passed, from 0 to 1.
    static func progress(until next: Date, at now: Date, of interval: TimeInterval = interval) -> Double {
        min(max(1 - next.timeIntervalSince(now) / interval, 0), 1)
    }
}

struct ConfirmFields: View {
    let method: ConfirmMethod
    /// More than one after signing in with a passkey.
    let choices: [ConfirmMethod]
    let nextCodeAt: Date?
    let isBusy: Bool
    @Binding var secret: String
    let resend: () async -> Void
    let choose: (ConfirmMethod) async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            switch method {
            case .password:
                LabeledInput(label: "Your Apollo SFS password") {
                    PasswordField(label: "Your Apollo SFS password", text: $secret, contentType: .password)
                }
            case .code:
                LabeledInput(label: "Code we emailed you") {
                    TextField("", text: $secret)
                        .accessibilityLabel("Code we emailed you")
                        .textContentType(.oneTimeCode)
                        .keyboardType(.numberPad)
                }
                ResendCodeButton(nextCodeAt: nextCodeAt, isBusy: isBusy, action: resend)
            }
            if let other = choices.first(where: { $0 != method }) {
                Button(other == .password ? "Use your password instead" : "Email me a code instead") {
                    secret = ""
                    Task { await choose(other) }
                }
                .linkStyle()
                .disabled(isBusy)
            }
        }
    }
}

/// Counts down to the moment another code can be sent, with a ring that fills.
struct ResendCodeButton: View {
    let nextCodeAt: Date?
    let isBusy: Bool
    var interval = CodeWait.interval
    let action: () async -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            if let nextCodeAt, let seconds = CodeWait.secondsLeft(until: nextCodeAt, at: context.date) {
                HStack(spacing: 8) {
                    ZStack {
                        Circle().stroke(Theme.border, lineWidth: 2.5)
                        Circle()
                            .trim(from: 0, to: CodeWait.progress(until: nextCodeAt, at: context.date, of: interval))
                            .stroke(Theme.accent, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                            .animation(.linear(duration: 1), value: seconds)
                    }
                    .frame(width: 16, height: 16)
                    .accessibilityHidden(true)
                    Text("Send a new code in \(seconds) s").monospacedDigit().foregroundStyle(Theme.textSecondary)
                }
                .accessibilityElement(children: .combine)
            } else {
                Button("Send a new code") { Task { await action() } }.linkStyle().disabled(isBusy)
            }
        }
        .frame(minHeight: 24)
    }
}

#if DEBUG
#Preview {
    @Previewable @State var secret = ""
    ConfirmFields(method: .code, choices: [.code, .password], nextCodeAt: .now + 21, isBusy: false, secret: $secret) {} choose: { _ in }
        .font(.subheadline)
        .padding(24)
}
#endif
