//
//  AccountFlow.swift
//  Budj.It
//

import AuthenticationServices
import SwiftUI

/// What someone sees until they are signed in.
struct AccountFlow: View {
    @State private var flow: SignInModel

    init(model: AppModel) {
        _flow = State(initialValue: SignInModel(apollo: model.apollo) { model.signIn(token: $0) })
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
            }
        }
        // Outside the steps, so it stays put while they change.
        .safeAreaInset(edge: .top, spacing: 0) { if flow.isSigningUp { SignupStepBar() } }
        .environment(flow)
    }
}

/// A centered card with the brand, as on the website's sign-in page.
struct AccountCard<Content: View>: View {
    let title: String
    var subtitle: String?
    @ViewBuilder let content: Content
    @Environment(SignInModel.self) private var flow

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if !flow.isSigningUp { // the step bar has it
                    HStack(spacing: 8) {
                        BudjitIcon()
                        Text("Budj.It").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.textPrimary)
                    }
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

    var body: some View {
        AccountCard(title: "Sign in to Budj.It", subtitle: "Use your Apollo SFS account.") {
            if model.isSandbox { SandboxBadge() }
            if flow.error == nil {
                switch model.signedOutReason {
                case .fresh: EmptyView()
                case .ended: Banner(tone: .info) { Text("Your session ended. Sign in again to continue.") }
                case .byChoice: Banner(tone: .info) { Text("You’re signed out.") }
                case .refused(let why): Banner(tone: .danger) { Text(why) }
                }
            }
            LabeledInput(label: "Email") {
                TextField("", text: $email)
                    .accessibilityLabel("Email")
                    .textContentType(.username)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
            LabeledInput(label: "Password") {
                PasswordField(label: "Password", text: $password, contentType: .password).onSubmit(submit)
            }
            Button(flow.isBusy ? "Signing in…" : "Sign in", action: submit)
                .buttonStyle(PrimaryButtonStyle())
                .disabled(flow.isBusy || !email.contains("@") || password.isEmpty)
            Link("Forgot your password?", destination: ApolloSession.baseURL.appending(path: "login")).linkStyle()
            Divider()
            Button("Create an account") { flow.beginSignup() }
                .fontWeight(.medium)
                .linkStyle()
                .frame(minHeight: 44)
        }
        .task { await model.loadOptions() }
    }

    private func submit() {
        let secret = password
        Task {
            await flow.signIn(email: email.trimmingCharacters(in: .whitespaces), password: secret)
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
        AccountCard(title: "Confirm it’s you", subtitle: "Budj.It shows your bank data, so a password alone isn’t enough.") {
            if hasPasskey {
                Button("Continue with \(AppLock.biometryName)", systemImage: "faceid") { Task { await flow.confirmWithPasskey() } }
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

    var body: some View {
        AccountCard(title: "Protect your account with \(AppLock.biometryName)", subtitle: flow.isPaid ? "Your payment went through and your account is ready. This is the last step." : nil) {
            Badge(text: "Required", icon: "lock.shield", tone: .warning)
            Text("Budj.It shows your bank balances and transactions. From now on you confirm each sign-in with \(AppLock.biometryName), so nobody gets in with your password alone.")
            Text("Your face or fingerprint never leaves this device. Your Apollo SFS account asks for this step too.")
                .foregroundStyle(Theme.textSecondary)
            Button(flow.isBusy ? "Setting up…" : "Set up \(AppLock.biometryName)", systemImage: "faceid") { Task { await flow.addPasskey() } }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(flow.isBusy)
            Text("Codes by text message will come in a later version.").font(.caption).foregroundStyle(Theme.textSecondary)
            Button("Sign out") { Task { await flow.startOver() } }.linkStyle()
        }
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

// MARK: Paying

/// Opens PayPal's page in the system's sign-in browser, which closes itself when
/// PayPal sends the person back to Apollo SFS.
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

/// Premium's plans, one of them chosen.
struct PlanPicker: View {
    @Binding var selection: PremiumPlan?
    @State private var plans: [PremiumPlan] = []
    @State private var error: APIError?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Premium subscription").fontWeight(.medium)
            Text("Required to use Budj.It. It also includes Apollo SFS premium.").font(.caption).foregroundStyle(Theme.textSecondary)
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

private struct SubscribeStep: View {
    @Environment(SignInModel.self) private var flow
    @Environment(\.webAuthenticationSession) private var browser

    var body: some View {
        @Bindable var flow = flow
        let plan = flow.plan
        AccountCard(title: "Budj.It needs premium", subtitle: "Your account is signed in, but has no premium subscription.") {
            PlanPicker(selection: $flow.plan)
            TermsAgreement()
            Button(flow.isBusy ? "Waiting for PayPal…" : "Continue to PayPal") {
                guard let plan else { return }
                Task { await flow.subscribe(to: plan) { await PayPalPage(session: browser).open($0, returningTo: "/premium") } }
            }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(flow.isBusy || plan == nil || !flow.hasAgreed)
            if let plan { Text("You pay \(plan.price) through PayPal until you cancel, which you can do at any time in Apollo SFS.").font(.caption).foregroundStyle(Theme.textSecondary) }
            Button("Sign out") { Task { await flow.startOver() } }.linkStyle()
        }
    }
}
