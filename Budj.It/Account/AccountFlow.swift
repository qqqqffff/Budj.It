//
//  AccountFlow.swift
//  Budj.It
//

import AuthenticationServices
import SwiftUI

/// What someone sees until they are signed in.
struct AccountFlow: View {
    @State private var flow: SignInModel
    @Environment(AppModel.self) private var model

    init(model: AppModel) {
        _flow = State(initialValue: SignInModel(apollo: model.apollo, plaidEnvironment: model.fetchEnvironment) { model.signIn(token: $0) })
    }

    var body: some View {
        Group {
            switch flow.step {
            case .start: SignInForm()
            case .account: SignupAccountStep()
            case .payment: SignupPaymentStep()
            case .secondFactor(let hasPasskey, let hasCode): SecondFactorStep(hasPasskey: hasPasskey, hasCode: hasCode)
            case .addPasskey: AddPasskeyStep()
            case .recoveryCodes(let codes): RecoveryCodesStep(codes: codes)
            case .subscribe: SubscribeStep()
            case .resetPassword(let email): ResetPasswordStep(email: email)
            }
        }
        // Outside the steps, so it stays put while they change.
        .safeAreaInset(edge: .top, spacing: 0) { if flow.isSigningUp { SignupStepBar() } }
        .centeredWithoutBars()
        .sheet(item: Binding { flow.card } set: { if $0 == nil { flow.finishCard(false) } }) { request in
            CardForm(request: request) { flow.finishCard($0) }.interactiveDismissDisabled()
        }
        .alert("Your session has expired", isPresented: Bindable(flow).hasExpired) {
            Button("OK") {}
        } message: {
            Text("Please sign in again to continue.")
        }
        .environment(flow)
        .task { await model.loadOptions() }
        .task {
            await flow.findSession(isOver: model.signedOutReason == .expired)
            // Straight to Face ID when the app is opened, but not for someone who just
            // signed out or closed the prompt.
            if model.signedOutReason == .fresh { await flow.resume() }
        }
    }
}

private extension View {
    /// iPhone Duo keeps one side free for a vertical bar. These screens have no bars,
    /// so without it everything would sit off-center.
    @ViewBuilder func centeredWithoutBars() -> some View {
        if #available(iOS 27.1, *) { toolbarVerticalBehavior(.disabled) } else { self }
    }
}

/// A centered card with the brand, as on the website's sign-in page.
struct AccountCard<Content: View>: View {
    let title: String
    var subtitle: String?
    @ViewBuilder let content: Content
    @Environment(SignInModel.self) private var flow
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if !flow.isSigningUp { // the step bar has it
                    HStack(spacing: 8) {
                        BudjitIcon()
                        Text("Budj.It").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.textPrimary)
                    }
                    if model.isSandbox { SandboxBadge() }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.title2.bold()).foregroundStyle(Theme.textPrimary).accessibilityAddTraits(.isHeader)
                    if let subtitle { Text(subtitle).foregroundStyle(Theme.textSecondary) }
                }
                if let error = flow.error { ErrorNote(error: error) }
                content
            }
            .font(.subheadline)
            .foregroundStyle(Theme.textBody)
            .padding(24)
            .frame(maxWidth: 440)
            .card()
            .padding(16)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(flow.isSigningUp ? .top : .center, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.page)
    }
}

/// Label above, input below, problem under it (§3 Input).
struct LabeledInput<Input: View>: View {
    let label: String
    var problem: String?
    @ViewBuilder let input: Input

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).fontWeight(.medium).accessibilityHidden(true)
            input
                .foregroundStyle(Theme.textPrimary)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .overlay {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(problem == nil ? Color(hex: 0xD1D5DB) : Color(hex: 0xEF4444))
                }
            if let problem { Text(problem).font(.caption).foregroundStyle(Color(hex: 0xDC2626)) }
        }
    }
}

/// A password that can be shown while it is typed.
struct PasswordField: View {
    let label: String
    @Binding var text: String
    let contentType: UITextContentType
    @State private var isVisible = false

    var body: some View {
        HStack {
            Group {
                if isVisible { TextField("", text: $text) } else { SecureField("", text: $text) }
            }
            .accessibilityLabel(label)
            .textContentType(contentType)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            Button(isVisible ? "Hide password" : "Show password", systemImage: isVisible ? "eye.slash" : "eye") { isVisible.toggle() }
                .labelStyle(.iconOnly)
                .foregroundStyle(Theme.textSecondary)
                .frame(minWidth: 32, minHeight: 44)
        }
    }
}

// MARK: Sign in

private struct SignInForm: View {
    @Environment(SignInModel.self) private var flow
    @Environment(AppModel.self) private var model
    @AppStorage("lastEmail") private var email = ""
    @State private var password = ""
    @State private var isUsingPassword = false
    @FocusState private var isPasswordFocused: Bool

    var body: some View {
        AccountCard(title: "Sign in to Budj.It", subtitle: "Use your Apollo SFS account.") {
            if flow.error == nil {
                switch model.signedOutReason {
                case .fresh: EmptyView()
                case .ended: Banner(tone: .info) { Text("Your session ended. Sign in again to continue.") }
                case .expired: Banner(tone: .info) { Text("Your session has expired. Sign in again to continue.") }
                case .byChoice: Banner(tone: .info) { Text("You’re signed out.") }
                case .refused(let why): Banner(tone: .danger) { Text(why) }
                }
            }
            if case .available(let name) = flow.resumable, flow.identified == nil {
                Button(flow.isBusy ? "Signing in…" : "Sign in with \(AppLock.biometryName)", systemImage: AppLock.biometryIcon) { Task { await flow.resume() } }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(flow.isBusy)
                if let name { Text("Continues as \(name).").font(.caption).foregroundStyle(Theme.textSecondary) }
                OrDivider()
            }
            if let identified = flow.identified {
                chosen(identified.email)
                if identified.methods.passkey, !isUsingPassword {
                    passkey(canUsePassword: identified.methods.password)
                } else if identified.methods.password {
                    passwordField(identified.email, hasPasskey: identified.methods.passkey)
                } else {
                    Text("This account has no password. Sign in with Apple or Google below.")
                }
            } else {
                LabeledInput(label: "Email") {
                    TextField("", text: $email)
                        .accessibilityLabel("Email")
                        .textContentType(.username)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.continue)
                        .onSubmit(identify)
                }
                Button(flow.isBusy ? "Checking…" : "Continue", action: identify)
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(flow.isBusy || !email.contains("@"))
            }
            OrDivider()
            SocialButtons { await flow.signIn(with: $0, in: $1) }
            Divider()
            Button("Create an account") { flow.beginSignup(email: email) }
                .fontWeight(.medium)
                .linkStyle()
                .frame(minHeight: 44)
        }
    }

    private func chosen(_ email: String) -> some View {
        HStack {
            Text(email).fontWeight(.medium).foregroundStyle(Theme.textPrimary).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 8)
            Button("Change") {
                password = ""
                isUsingPassword = false
                flow.forgetEmail()
            }
            .linkStyle()
            .accessibilityLabel("Change email")
            .disabled(flow.isBusy)
        }
        .padding(12)
        .background(Theme.page, in: .rect(cornerRadius: 10, style: .continuous))
    }

    @ViewBuilder private func passkey(canUsePassword: Bool) -> some View {
        Button(flow.isBusy ? "Signing in…" : "Sign in with a passkey", systemImage: "person.badge.key") { Task { await flow.signInWithPasskey() } }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(flow.isBusy)
        if canUsePassword {
            Button("Use your password instead") { isUsingPassword = true }.linkStyle().disabled(flow.isBusy)
        }
    }

    @ViewBuilder private func passwordField(_ email: String, hasPasskey: Bool) -> some View {
        LabeledInput(label: "Password") {
            PasswordField(label: "Password", text: $password, contentType: .password)
                .focused($isPasswordFocused)
                .onSubmit { submit(email) }
        }
        .onAppear { isPasswordFocused = true }
        Button(flow.isBusy ? "Signing in…" : "Sign in") { submit(email) }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(flow.isBusy || password.isEmpty)
        if hasPasskey {
            Button("Use your passkey instead") { isUsingPassword = false }.linkStyle().disabled(flow.isBusy)
        }
        Button("Forgot your password?") { Task { await flow.forgotPassword() } }.linkStyle().disabled(flow.isBusy)
    }

    private func identify() {
        let address = email.trimmingCharacters(in: .whitespaces)
        guard address.contains("@") else { return }
        isUsingPassword = false
        Task {
            await flow.identify(address)
            // Straight to the passkey, once.
            if flow.identified?.methods.passkey == true { await flow.signInWithPasskey() }
        }
    }

    private func submit(_ email: String) {
        guard !password.isEmpty else { return }
        let secret = password
        Task {
            await flow.signIn(email: email, password: secret)
            password = ""
        }
    }
}

// MARK: Second factor

private struct SecondFactorStep: View {
    let hasPasskey: Bool
    let hasCode: Bool
    @Environment(SignInModel.self) private var flow
    @State private var code = ""
    @State private var isRecovery = false

    private var isAskingForCode: Bool { hasCode || isRecovery }

    var body: some View {
        AccountCard(title: "Confirm it’s you", subtitle: "Budj.It shows your bank data, so signing in takes a second step.") {
            if hasPasskey {
                Button("Continue with \(AppLock.biometryName)", systemImage: AppLock.biometryIcon) { Task { await flow.confirmWithPasskey() } }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(flow.isBusy)
            }
            if isAskingForCode {
                LabeledInput(label: isRecovery ? "Recovery code" : "Code from your authenticator app") {
                    TextField("", text: $code)
                        .accessibilityLabel(isRecovery ? "Recovery code" : "Code from your authenticator app")
                        .textContentType(isRecovery ? nil : .oneTimeCode)
                        .keyboardType(isRecovery ? .asciiCapable : .numberPad)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                Button(flow.isBusy ? "Checking…" : "Use this code") {
                    Task {
                        await flow.confirm(code: code.trimmingCharacters(in: .whitespaces), isRecovery: isRecovery)
                        code = ""
                    }
                }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(flow.isBusy || code.count < 6)
            }
            Button(isRecovery ? "Don’t use a recovery code" : "Use a recovery code") {
                isRecovery.toggle()
                code = ""
            }
            .linkStyle()
            Button("Cancel") { Task { await flow.startOver() } }.linkStyle()
        }
        // Straight to Face ID, once.
        .task { if hasPasskey, flow.error == nil { await flow.confirmWithPasskey() } }
    }
}

private struct AddPasskeyStep: View {
    @Environment(SignInModel.self) private var flow
    @State private var proof = ""

    var body: some View {
        AccountCard(title: "Protect your account with \(AppLock.biometryName)", subtitle: flow.isPaid ? "Your payment went through and your account is ready. This is the last step." : flow.hasResetPassword ? "Your new password is saved. This is the last step." : nil) {
            if !flow.isPasskeyOptional { Badge(text: "Required", icon: "lock.shield", tone: .warning) }
            Text(flow.isPasskeyOptional ? "You signed in with a passkey from another device. Set up \(AppLock.biometryName) to sign in with this one." : "To protect the sensitive financial information in your account \(AppLock.biometryName) is required to secure your account.")
            if let provider = flow.needsSignIn {
                Text("Sign in with \(provider.name) once more to open your new account.")
                SocialButtons(providers: [provider]) { await flow.signIn(with: $0, in: $1) }
            } else if flow.needsPasskeySignIn {
                Text("Sign in with the passkey you made to open your new account.")
                Button(flow.isBusy ? "Signing in…" : "Sign in with your passkey", systemImage: "person.badge.key") { Task { await flow.signInWithPasskey() } }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(flow.isBusy)
            } else {
                setup
            }
            if flow.isPasskeyOptional { Button("Not now") { Task { await flow.skipPasskey() } }.linkStyle().disabled(flow.isBusy) }
            Button("Sign out") { Task { await flow.startOver() } }.linkStyle()
        }
        // Ends the sign-up session if this step isn't finished in time.
        .task(id: flow.passkeyDeadline) { await flow.watchPasskeyDeadline() }
    }

    @ViewBuilder private var setup: some View {
        if let method = flow.confirmMethod {
            ConfirmFields(method: method, choices: flow.confirmMethods, nextCodeAt: flow.nextCodeAt, isBusy: flow.isBusy, secret: $proof) {
                await flow.resendConfirmationCode()
            } choose: {
                await flow.confirm(with: $0)
            }
        }
        Button(flow.isBusy ? "Setting up…" : "Set up \(AppLock.biometryName)", systemImage: AppLock.biometryIcon) { Task { await flow.addPasskey(proof: proof) } }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(flow.isBusy || (flow.confirmMethod != nil && proof.isEmpty))
    }
}

private struct RecoveryCodesStep: View {
    let codes: [String]
    @Environment(SignInModel.self) private var flow

    var body: some View {
        AccountCard(title: "Save your recovery codes", subtitle: "They get you back into Apollo SFS if you lose this device. Each works once, and they are shown only now.") {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(codes, id: \.self) { Text($0).monospaced().foregroundStyle(Theme.textPrimary) }
            }
            .textSelection(.enabled)
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.page, in: .rect(cornerRadius: 10, style: .continuous))
            ShareLink("Save or share", item: codes.joined(separator: "\n")).linkStyle()
            Button("I’ve saved them") { Task { await flow.recoveryCodesSaved() } }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(flow.isBusy)
        }
    }
}

// MARK: Plans

/// Premium's plans, one of them chosen.
struct PlanPicker: View {
    /// A test payment gives access to Budj.It and nothing else.
    var isTest = false
    @Binding var selection: PremiumPlan?
    @State private var plans: [PremiumPlan] = []
    @State private var error: APIError?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Premium subscription").fontWeight(.medium)
            Text(isTest ? "Required to use Budj.It. A test payment doesn’t include Apollo SFS premium." : "Required to use Budj.It. It also includes Apollo SFS premium.").font(.caption).foregroundStyle(Theme.textSecondary)
            if let error { ErrorNote(error: error) { await load() } }
            ForEach(plans) { plan in
                let isChosen = plan == selection
                Button { selection = plan } label: {
                    HStack {
                        Image(systemName: isChosen ? "largecircle.fill.circle" : "circle")
                            .foregroundStyle(isChosen ? Theme.accent : Theme.textSecondary)
                            .accessibilityHidden(true)
                        Text(plan.title).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                        Spacer(minLength: 8)
                        Text(plan.price).amount()
                    }
                    .padding(.horizontal, 12)
                    .frame(minHeight: 48)
                    .background(isChosen ? Color(hex: 0xEFF6FF) : Theme.surface, in: .rect(cornerRadius: 10, style: .continuous))
                    .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(isChosen ? Theme.accent : Color(hex: 0xD1D5DB)) }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isChosen ? .isSelected : [])
            }
        }
        .task { if plans.isEmpty { await load() } }
    }

    private func load() async {
        do {
            plans = try await PremiumPlan.load()
            if selection == nil { selection = plans.first }
            error = nil
        } catch let failure as APIError {
            error = failure
        } catch {}
    }
}

#if DEBUG
#Preview {
    let model = AppModel()
    AccountFlow(model: model).environment(model)
}
#endif
