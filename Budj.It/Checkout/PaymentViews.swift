//
//  PaymentViews.swift
//  Budj.It
//
//  The ways to pay, and what has to be said about them.
//

import AuthenticationServices
import PassKit
import SwiftUI

/// Opens PayPal's page in the system's sign-in sheet, which closes itself when
/// PayPal sends the person back to Apollo SFS. PayPal doesn't allow its pages inside
/// an app's own web view, where the app could read the password.
struct PayPalPage {
    let session: WebAuthenticationSession

    /// Whether PayPal's page ended by itself, rather than being closed.
    @MainActor
    func open(_ url: URL, returningTo path: String) async -> Bool {
        let site = ApolloSession.baseURL
        // A development server has no associated domain to return to.
        let callback: ASWebAuthenticationSession.Callback = site.scheme == "https"
            ? .https(host: site.host() ?? "", path: path) : .customScheme("budjit")
        // Closing it isn't an error: PayPal is asked for the outcome either way.
        return (try? await session.authenticate(using: url, callback: callback, additionalHeaderFields: [:])) != nil
    }
}

/// PayPal, Apple Pay and a card.
struct PaymentButtons: View {
    let isEnabled: Bool
    let pay: (PaymentSource) async -> Void

    var body: some View {
        VStack(spacing: 10) {
            Button { Task { await pay(.paypal) } } label: {
                Image(.payPalLogo).resizable().scaledToFit().frame(height: 22)
            }
            .buttonStyle(PayPalButtonStyle())
            .accessibilityLabel("Pay with PayPal")
            if ApplePaySheet.isAvailable {
                PayWithApplePayButton(.subscribe) { Task { await pay(.applePay) } }
                    .payWithApplePayButtonStyle(.black)
                    .frame(height: 44)
                    .clipShape(.rect(cornerRadius: 10, style: .continuous))
                    .opacity(isEnabled ? 1 : 0.5)
            }
            Button("Debit or credit card", systemImage: "creditcard") { Task { await pay(.card) } }
                .buttonStyle(CardButtonStyle())
        }
        .disabled(!isEnabled)
    }
}

/// PayPal's gold, as its brand rules ask for.
private struct PayPalButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(Color(hex: configuration.isPressed ? 0xF2BA36 : 0xFFC439), in: .rect(cornerRadius: 10, style: .continuous))
            .opacity(isEnabled ? 1 : 0.5)
    }
}

/// The secondary button, as wide as the others.
private struct CardButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(Theme.textBody)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(configuration.isPressed ? Theme.page : Theme.surface, in: .rect(cornerRadius: 10, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color(hex: 0xD1D5DB)) }
            .opacity(isEnabled ? 1 : 0.5)
    }
}

/// On every screen of a checkout that goes to PayPal's sandbox.
struct TestPaymentNotice: View {
    var body: some View {
        Banner(tone: .warning) {
            Text("Sandbox: this is a test payment").fontWeight(.semibold)
            Text("No real money is taken. Use a PayPal sandbox account or test card. Your own card won’t work.").font(.caption)
        }
        .accessibilityElement(children: .combine)
    }
}

/// What has to be agreed to before a testing account is made.
struct TestingAcknowledgement: View {
    /// False for accounts that existed before, which are never deleted.
    let isNewAccount: Bool
    @Binding var isOn: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                Text("After the testing period").fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                row("7.circle", "Budj.It keeps working for 7 days without a subscription.")
                row("creditcard", "After that it needs a real subscription.")
                if isNewAccount { row("trash", "If you don’t subscribe in the 90 days after that, this account is deleted.") }
                row("flask", "Test banks, budgets and goals don’t move to the real Budj.It.")
            }
            Toggle(isOn: $isOn) {
                Text(isNewAccount ? "I understand what happens to this account after testing." : "I understand what happens after testing.").font(.caption)
            }
            .tint(Theme.accent)
        }
        .padding(12)
        .background(Theme.page, in: .rect(cornerRadius: 10, style: .continuous))
    }

    private func row(_ icon: String, _ text: String) -> some View {
        Label { Text(text).font(.caption) } icon: { Image(systemName: icon).foregroundStyle(Theme.textSecondary) }
    }
}

/// Plan, terms and ways to pay, for signing up and for accounts that exist.
struct CheckoutForm: View {
    let isNewAccount: Bool
    let pay: (PaymentSource) async -> Void
    @Environment(SignInModel.self) private var flow

    var body: some View {
        @Bindable var flow = flow
        if let isTest = flow.isTestCheckout {
            if isTest { TestPaymentNotice() }
            PlanPicker(isTest: isTest, selection: $flow.plan)
            TermsAgreement()
            if isTest { TestingAcknowledgement(isNewAccount: isNewAccount, isOn: $flow.hasAcknowledgedTesting) }
            PaymentButtons(isEnabled: flow.canPay, pay: pay)
            if let plan = flow.plan {
                Text(isTest
                    ? "By continuing you agree to Apollo SFS’s [Terms of Service](https://apollo-sfs.com/terms) and [Privacy Policy](https://apollo-sfs.com/privacy). \(plan.price) is shown as in the real checkout, but not charged."
                    : "By continuing you agree to Apollo SFS’s [Terms of Service](https://apollo-sfs.com/terms) and [Privacy Policy](https://apollo-sfs.com/privacy), and to pay \(plan.price) until you cancel, which you can do at any time in Apollo SFS.")
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
            }
        } else {
            // Not knowing whether money is real, nothing can be paid.
            if flow.error == nil { ProgressView().frame(maxWidth: .infinity) } else {
                Button("Try again") { Task { await flow.prepareCheckout() } }.buttonStyle(SecondaryButtonStyle())
            }
        }
    }
}

/// For an account that is signed in but has no subscription.
struct SubscribeStep: View {
    @Environment(SignInModel.self) private var flow
    @Environment(\.webAuthenticationSession) private var browser

    private var isGrace: Bool { flow.testing?.state == .grace }

    var body: some View {
        AccountCard(title: title, subtitle: subtitle) {
            if let testing = flow.testing { status(testing) }
            CheckoutForm(isNewAccount: false) { source in
                await flow.subscribe(with: source) { await PayPalPage(session: browser).open($0, returningTo: "/premium") }
            }
            if flow.canSkipSubscribing {
                if !isGrace {
                    Text("Without a test subscription you can use the sandbox too, but there are no 7 days of grace: once testing ends, Budj.It needs a real subscription at once.")
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                }
                Button("Not now") { Task { await flow.skipSubscribing() } }.linkStyle().disabled(flow.isBusy)
            }
            Button("Sign out") { Task { await flow.startOver() } }.linkStyle().disabled(flow.isBusy)
        }
        .task { await flow.prepareCheckout() }
    }

    private var title: String {
        switch flow.testing?.state {
        case .grace: "Budj.It has left testing"
        case .expired: "Subscribe to continue"
        default: "Budj.It needs premium"
        }
    }

    private var subtitle: String {
        switch flow.testing?.state {
        case .grace, .expired: "Your account was made while Budj.It was being tested, without a real payment."
        default: "Your account is signed in, but has no premium subscription."
        }
    }

    @ViewBuilder private func status(_ testing: TestingStatus) -> some View {
        let until = testing.until.map { Format.day(String($0.prefix(10)), .full) }
        let deleted = testing.deletesAt.map { Format.day(String($0.prefix(10)), .full) }
        if testing.state == .grace, let until {
            Banner(tone: .info) {
                Text("You can use Budj.It without a subscription until \(until).")
                if let deleted { Text("Without one, this account is deleted on \(deleted).").font(.caption) }
            }
        } else if testing.state == .expired {
            Banner(tone: .warning) {
                Text("Your 7 days without a subscription are over.")
                if let deleted { Text("This account is deleted on \(deleted) unless you subscribe.") }
            }
        }
    }
}

#if DEBUG
#Preview("Signing up, sandbox") {
    SignupPaymentStep()
        .environment(SignInModel(apollo: ApolloSession(), plaidEnvironment: { .sandbox }) { _ in })
        .environment(AppModel(overview: .sample))
}

#Preview("Subscribing, production") {
    SubscribeStep()
        .environment(SignInModel(apollo: ApolloSession(), plaidEnvironment: { .production }) { _ in })
        .environment(AppModel(overview: .sample, plaidEnv: .production))
}
#endif
