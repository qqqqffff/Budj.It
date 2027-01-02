//
//  SignupSteps.swift
//  Budj.It
//
//  Signing up, one step per screen: account, plan and payment, Face ID.
//

import SwiftUI

/// Where someone is in signing up. Circles of steps that can be opened are buttons.
struct SignupStepBar: View {
    @Environment(SignInModel.self) private var flow
    @Environment(AppModel.self) private var model

    private struct Item: Identifiable {
        let id: Int
        let title: String
        let step: SignInModel.Step
    }

    private let items = [
        Item(id: 1, title: "Account", step: .account),
        Item(id: 2, title: "Plan", step: .payment),
        Item(id: 3, title: AppLock.biometryName, step: .addPasskey),
    ]

    private var current: Int {
        switch flow.step {
        case .account: 1
        case .payment: 2
        default: 3
        }
    }

    var body: some View {
        VStack(spacing: 12) {
            HStack(spacing: 8) {
                BudjitIcon(size: 22)
                Text("Create your account").fontWeight(.semibold).foregroundStyle(Theme.textPrimary)
                Spacer()
                if !flow.isPaid {
                    Button("Cancel") { Task { await flow.cancelSignup() } }.linkStyle().disabled(flow.isBusy)
                }
            }
            .frame(minHeight: 32) // the same with and without Cancel
            if model.isSandbox { SandboxBadge().frame(maxWidth: .infinity, alignment: .leading) }
            HStack(alignment: .top, spacing: 0) {
                ForEach(items) { item in
                    if item.id > 1 {
                        Rectangle()
                            .fill(item.id <= current ? Theme.accent : Theme.border)
                            .frame(height: 2)
                            .padding(.top, 15) // the circles' middle
                            .accessibilityHidden(true)
                    }
                    circle(item)
                }
            }
        }
        .font(.subheadline)
        .padding(.horizontal, 20)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .frame(maxWidth: 480)
        .frame(maxWidth: .infinity)
        .background(Theme.surface)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.border).frame(height: 1) }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge) // three labels have to fit side by side
        .animation(.easeOut(duration: 0.2), value: current)
    }

    private func circle(_ item: Item) -> some View {
        let isCurrent = item.id == current
        let isDone = item.id < current
        let canOpen = flow.canOpen(item.step)
        return Button { Task { await flow.open(item.step) } } label: {
            VStack(spacing: 4) {
                ZStack {
                    Circle().fill(isDone || isCurrent ? Theme.accent : Theme.surface)
                    Circle().strokeBorder(isDone || isCurrent || canOpen ? Theme.accent : Color(hex: 0xD1D5DB), lineWidth: 2)
                    if isDone {
                        Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    } else {
                        Text("\(item.id)")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(isCurrent ? .white : canOpen ? Theme.accent : Theme.textSecondary)
                    }
                }
                .frame(width: 32, height: 32)
                Text(item.title)
                    .font(.caption.weight(isCurrent ? .semibold : .regular))
                    .foregroundStyle(isCurrent ? Theme.accent : Theme.textSecondary)
                    .lineLimit(1)
            }
            .frame(minWidth: 72, minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .allowsHitTesting(canOpen && !isCurrent)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Step \(item.id) of \(items.count), \(item.title)")
        .accessibilityValue(isCurrent ? "Current step" : isDone ? "Done" : canOpen ? "" : "Not available yet")
        .accessibilityAddTraits(isCurrent ? [.isButton, .isSelected] : .isButton)
    }
}

/// Replaces a step while sign-up is locked.
private struct LockedNotice<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(SignInModel.self) private var flow

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            if let until = flow.signupLockedUntil, until > context.date {
                Text("For security, sign-up from here is locked until \(until.formatted(date: .abbreviated, time: .shortened)).")
            } else {
                VStack(alignment: .leading, spacing: 18) { content }
            }
        }
    }
}

// MARK: 1. Account

struct SignupAccountStep: View {
    private enum Field { case username, email, password, confirmation }

    @Environment(SignInModel.self) private var flow
    @FocusState private var focus: Field?

    var body: some View {
        @Bindable var flow = flow
        AccountCard(title: "Your account", subtitle: "It works for Apollo SFS and Budj.It.") {
            LockedNotice {
                if let social = flow.social {
                    ChosenAccountRow(title: "Signing up with \(social.provider.name)", email: social.email) {
                        SocialLogo(provider: social.provider)
                    } change: {
                        await flow.forgetSocial()
                    }
                } else if let passkey = flow.passkeySignup {
                    ChosenAccountRow(title: "Signing up with a passkey", email: passkey.email) {
                        Image(systemName: "person.badge.key").accessibilityHidden(true)
                    } change: {
                        flow.forgetPasskeySignup()
                    }
                }
                LabeledInput(label: "Username", problem: flow.error?.code == "username_taken" ? "That username is taken. Try another one." : flow.form.usernameProblem) {
                    TextField("", text: $flow.form.username)
                        .accessibilityLabel("Username")
                        .textContentType(.nickname) // .username would save it as the sign-in name, which is the email
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .username)
                        .submitLabel(hasForm ? .next : .continue)
                        .onSubmit { if hasForm { focus = .email } else { next() } }
                }
                if hasForm {
                    LabeledInput(label: "Email", problem: flow.error?.code == "email_taken" ? "Use another email, or sign in instead." : nil) {
                        TextField("", text: $flow.form.email)
                            .accessibilityLabel("Email")
                            .textContentType(.username)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($focus, equals: .email)
                            .submitLabel(.next)
                            .onSubmit { focus = .password }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        LabeledInput(label: "Password") {
                            PasswordField(label: "Password", text: $flow.form.password, contentType: .newPassword)
                                .focused($focus, equals: .password)
                                .submitLabel(.next)
                                .onSubmit { focus = .confirmation }
                        }
                        PasswordChecklist(password: flow.form.password)
                    }
                    LabeledInput(label: "Confirm password", problem: flow.form.confirmationProblem) {
                        PasswordField(label: "Confirm password", text: $flow.form.passwordConfirmation, contentType: .newPassword)
                            .focused($focus, equals: .confirmation)
                            .submitLabel(.continue)
                            .onSubmit(next)
                    }
                }
                Button(flow.isBusy ? "Checking…" : "Continue", action: next)
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(!flow.canOpen(.payment))
                if hasForm {
                    OrDivider()
                    Button("Continue with a passkey", systemImage: "person.badge.key") {
                        focus = nil
                        Task { await flow.signUpWithPasskey() }
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(flow.isBusy || isLocked || !flow.form.isPasskeyReady)
                    Text("No password needed: \(AppLock.biometryName) signs you in. Enter your username and email first.")
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                    SocialButtons(verb: "Continue") { await flow.signUp(with: $0, in: $1) }
                }
            }
        }
        .onChange(of: flow.form) { flow.formChanged() }
    }

    /// Whether an email and password are still to be typed.
    private var hasForm: Bool { flow.social == nil && flow.passkeySignup == nil }
    private var isLocked: Bool { flow.signupLockedUntil.map { $0 > .now } ?? false }

    private func next() {
        guard flow.canOpen(.payment) else { return }
        focus = nil
        Task { await flow.open(.payment) }
    }
}

/// What stands in for an email and password: Apple, Google or a passkey.
private struct ChosenAccountRow<Icon: View>: View {
    let title: String
    let email: String
    @ViewBuilder let icon: Icon
    let change: () async -> Void
    @Environment(SignInModel.self) private var flow

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                icon
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                    Text(email).font(.caption).foregroundStyle(Theme.textSecondary)
                }
                Spacer(minLength: 0)
            }
            .padding(12)
            .background(Theme.page, in: .rect(cornerRadius: 10, style: .continuous))
            .accessibilityElement(children: .combine)
            Button("Sign up another way") { Task { await change() } }.linkStyle().disabled(flow.isBusy)
        }
    }
}

/// The rules, ticked off while typing.
struct PasswordChecklist: View {
    let password: String

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 8, alignment: .leading)], alignment: .leading, spacing: 6) {
            ForEach(PasswordRule.allCases) { rule in
                let isMet = rule.isMet(by: password)
                HStack(spacing: 6) {
                    Image(systemName: isMet ? "checkmark.circle.fill" : "circle").accessibilityHidden(true)
                    Text(rule.label)
                }
                .foregroundStyle(isMet ? Theme.good : Theme.textSecondary)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(rule.label)
                .accessibilityValue(isMet ? "Met" : "Not met yet")
            }
        }
        .font(.caption)
        .animation(.easeOut(duration: 0.15), value: password)
    }
}

// MARK: 2. Plan and payment

struct SignupPaymentStep: View {
    @Environment(SignInModel.self) private var flow
    @Environment(\.webAuthenticationSession) private var browser

    var body: some View {
        AccountCard(title: "Plan and payment", subtitle: "Your account is created when the payment arrives.") {
            LockedNotice {
                if flow.isAwaitingPayment {
                    if flow.isTestCheckout == true { TestPaymentNotice() }
                    waiting
                } else {
                    CheckoutForm(isNewAccount: true) { await flow.pay(with: $0, openPayPal: openPayPal) }
                }
            }
        }
        .task { await flow.prepareCheckout() }
    }

    @ViewBuilder private var waiting: some View {
        if flow.isBusy {
            HStack(spacing: 8) {
                ProgressView()
                Text("Waiting for the payment…")
            }
        } else {
            Button("Continue with the payment") { Task { await flow.continuePayment(openPayPal) } }.buttonStyle(PrimaryButtonStyle())
            if flow.paymentSource == .paypal {
                Button("I’ve paid, check again") { Task { await flow.checkPayment() } }.buttonStyle(SecondaryButtonStyle())
            }
            Button("Choose another plan or way to pay") { Task { await flow.abandonPayment() } }.linkStyle()
        }
    }

    private func openPayPal(_ url: URL) async -> Bool {
        await PayPalPage(session: browser).open(url, returningTo: "/api/v1/auth/signup/return")
    }
}

/// Budj.It's own terms, which have to be agreed to before paying. The server
/// holds the only copy; the website shows the same one.
struct TermsAgreement: View {
    @Environment(SignInModel.self) private var flow
    @State private var isReading = false
    @State private var error: APIError?

    var body: some View {
        @Bindable var flow = flow
        VStack(alignment: .leading, spacing: 10) {
            if let error { ErrorNote(error: error) { await load() } }
            if let terms = flow.terms {
                Button { isReading = true } label: {
                    HStack {
                        Image(systemName: "doc.text").accessibilityHidden(true)
                        Text("Read the \(terms.title)")
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).accessibilityHidden(true)
                    }
                    .fontWeight(.medium)
                    .linkStyle()
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                Toggle(isOn: $flow.hasAgreed) { Text(terms.consent).font(.caption) }
                    .tint(Theme.accent)
                    .sheet(isPresented: $isReading) { reader(terms) }
            }
        }
        .task { if flow.terms == nil { await load() } }
    }

    private func reader(_ terms: TermsDocument) -> some View {
        NavigationStack {
            Page { TermsText(terms: terms) }
                .navigationTitle("Terms and conditions")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { isReading = false } } }
        }
    }

    private func load() async {
        do {
            flow.terms = try await TermsDocument.load()
            error = nil
        } catch let failure as APIError {
            error = failure
        } catch {}
    }
}
