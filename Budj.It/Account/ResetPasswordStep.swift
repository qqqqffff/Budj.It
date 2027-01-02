//
//  ResetPasswordStep.swift
//  Budj.It
//

import SwiftUI

/// A forgotten password, from the emailed code to being signed in.
struct ResetPasswordStep: View {
    let email: String
    @Environment(SignInModel.self) private var flow
    @State private var code = ""
    @State private var password = ""
    @State private var confirmation = ""

    private var isReady: Bool {
        code.filter(\.isNumber).count == 8 && PasswordRule.allCases.allSatisfy { $0.isMet(by: password) } && password == confirmation
    }

    var body: some View {
        AccountCard(title: "Reset your password", subtitle: "If \(email) has an account, we emailed it a code.") {
            LabeledInput(label: "8-digit code") {
                TextField("", text: $code)
                    .accessibilityLabel("8-digit code")
                    .textContentType(.oneTimeCode)
                    .keyboardType(.numberPad)
            }
            ResendCodeButton(nextCodeAt: flow.nextCodeAt, isBusy: flow.isBusy, interval: PasswordReset.codeInterval) { await flow.forgotPassword() }
            VStack(alignment: .leading, spacing: 8) {
                LabeledInput(label: "New password") { PasswordField(label: "New password", text: $password, contentType: .newPassword) }
                PasswordChecklist(password: password)
            }
            LabeledInput(label: "Confirm new password", problem: password.hasPrefix(confirmation) ? nil : "The passwords don’t match.") {
                PasswordField(label: "Confirm new password", text: $confirmation, contentType: .newPassword)
            }
            Button(flow.isBusy ? "Saving…" : "Save and sign in") {
                Task { await flow.resetPassword(code: code.filter(\.isNumber), newPassword: password) }
            }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(flow.isBusy || !isReady)
            Text("It also changes the password of your Apollo SFS account.").font(.caption).foregroundStyle(Theme.textSecondary)
            Button("Back to sign in") { flow.leavePasswordReset() }.linkStyle().disabled(flow.isBusy)
        }
    }
}

#if DEBUG
#Preview {
    ResetPasswordStep(email: "zoe@example.com")
        .environment(SignInModel(apollo: ApolloSession(), plaidEnvironment: { .sandbox }) { _ in })
        .environment(AppModel(overview: .sample))
}
#endif
