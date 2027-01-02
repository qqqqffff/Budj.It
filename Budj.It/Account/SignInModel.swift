//
//  SignInModel.swift
//  Budj.It
//

import AuthenticationServices
import Foundation
import Observation
import SwiftUI

/// Everything between "not signed in" and an open Budj.It: password, Face ID or
/// Touch ID, premium, and finally the Budj.It session.
@MainActor @Observable
final class SignInModel {
    enum Step: Equatable {
        case start
        /// The first two steps of signing up. The third is `addPasskey`.
        case account, payment
        case secondFactor(hasPasskey: Bool, hasCode: Bool)
        case addPasskey
        case recoveryCodes([String])
        case subscribe
        /// With a code that was emailed to this address.
        case resetPassword(String)
    }

    private(set) var step = Step.start
    /// The email being signed in with, once it was looked up.
    private(set) var identified: (email: String, methods: SignInMethods)?
    /// What may confirm that Face ID is added by the owner. Empty when nothing has
    /// to be asked, and until Apollo was asked (`isProofKnown`).
    private(set) var confirmMethods: [ConfirmMethod] = []
    private(set) var confirmMethod: ConfirmMethod?
    private var isProofKnown = false
    /// When another code can be emailed.
    private(set) var nextCodeAt: Date?
    /// The account has a passkey already, on another device.
    private(set) var isPasskeyOptional = false
    private(set) var isBusy = false
    private(set) var error: APIError?
    /// When sign-up opens again after too many attempts. The server decides; this
    /// only saves asking it.
    private(set) var signupLockedUntil: Date?

    /// Shows the steps of signing up, from the form until Budj.It opens.
    private(set) var isSigningUp = false
    /// The account exists and is paid for: there is no way back to its form.
    private(set) var isPaid = false
    /// Waiting for the first payment.
    var isAwaitingPayment: Bool { signup != nil }
    var form = Signup.Form()
    /// Signing up with Apple or Google, in place of an email and password.
    private(set) var social: (provider: SocialProvider, email: String)?
    /// Signing up with a passkey, in place of a password. The token stands for it.
    private(set) var passkeySignup: (token: String, email: String)?
    /// The new account is paid for, and its passkey has to open it.
    private(set) var needsPasskeySignIn = false
    /// The new account is paid for, but its provider has to be asked once more.
    private(set) var needsSignIn: SocialProvider?
    var plan: PremiumPlan?
    /// The Budj.It terms that were shown, and whether they were agreed to.
    var terms: TermsDocument?
    var hasAgreed = false

    @ObservationIgnored private let apollo: ApolloSession
    /// What Budj.It's server says now, not what it said when the app was opened.
    @ObservationIgnored private let plaidEnvironment: () async throws -> PlaidEnvironment?
    @ObservationIgnored private let onSession: (String) -> Void
    /// Apollo asks for it once more before adding Face ID. Never stored.
    @ObservationIgnored private var password = ""
    private var signup: Signup?
    private var signupCheckout: Checkout?

    private static let lockKey = "signupLockedUntil"

    init(apollo: ApolloSession, plaidEnvironment: @escaping () async throws -> PlaidEnvironment?, onSession: @escaping (String) -> Void) {
        self.apollo = apollo
        self.plaidEnvironment = plaidEnvironment
        self.onSession = onSession
        if let until = UserDefaults.standard.object(forKey: Self.lockKey) as? Date, until > .now { signupLockedUntil = until }
    }

    // MARK: Signing in

    /// Whether the last session on this device can go on with Face ID.
    private(set) var resumable = ApolloSession.Resumable.none
    /// Shows the alert about it.
    var hasExpired = false
    /// A forgotten password was replaced, and signing in goes on from there.
    private(set) var hasResetPassword = false

    /// Looks for a session from before. `isOver` when it is known to have expired.
    func findSession(isOver: Bool) async {
        resumable = await apollo.resumable
        if isOver || resumable == .expired { await expire() }
    }

    private func expire() async {
        await apollo.forget()
        resumable = .none
        hasExpired = true
    }

    /// Signs in with Face ID alone. Apollo checks the passkey, and the refresh token
    /// has to be good still; otherwise someone signs in the way they like.
    func resume() async {
        guard case .available = resumable else { return }
        await run {
            do {
                self.password = ""
                try await self.apollo.refresh()
                guard try await self.apollo.factorStatus().methods.contains("passkey") else {
                    try await self.proceed()
                    return
                }
                try await self.apollo.confirmWithPasskey()
                try await self.open()
            } catch let error as APIError where error.code == ApolloSession.expiredCode {
                await self.expire()
            }
        }
    }

    /// The first step: what does this email sign in with?
    func identify(_ email: String) async {
        await run {
            let methods = try await SignInMethods.load(for: email)
            guard methods.exists else {
                throw APIError(status: 404, message: "No Apollo SFS account uses this email. Check it, or create an account.")
            }
            self.identified = (email, methods)
        }
    }

    /// Back to the email.
    func forgetEmail() {
        guard !isBusy else { return }
        identified = nil
        error = nil
    }

    func signInWithPasskey() async {
        await run {
            guard let email = self.identified?.email ?? self.passkeySignup?.email else { return }
            self.password = ""
            let answer = try await self.apollo.signIn(passkeyFor: email)
            self.needsPasskeySignIn = false
            if !answer.recoveryCodes.isEmpty {
                self.step = .recoveryCodes(answer.recoveryCodes)
            } else if answer.isFromAnotherDevice {
                try await self.askForPasskey(isOptional: true)
            } else {
                try await self.open()
            }
        }
    }

    func signIn(email: String, password: String) async {
        await run {
            try await self.passPassword(email: email, password: password)
        }
    }

    func signIn(with provider: SocialProvider, in browser: WebAuthenticationSession) async {
        await run {
            self.password = ""
            let attempt = SocialSignIn(provider: provider)
            guard let answer = try await attempt.open(in: browser) else { return }
            try await self.apollo.signIn(with: provider, code: attempt.code(from: answer), verifier: attempt.verifier)
            self.needsSignIn = nil
            try await self.proceed()
        }
    }

    private func passPassword(email: String, password: String) async throws {
        do {
            try await apollo.signIn(email: email, password: password)
        } catch let error as APIError where error.status == 401 {
            throw APIError(status: 401, message: "That email and password don’t match an account.")
        }
        self.password = password
        try await proceed()
    }

    /// Goes to whatever is still missing, or opens Budj.It.
    private func proceed() async throws {
        let factors = try await apollo.factorStatus()
        if factors.enrolled, factors.method == nil {
            step = .secondFactor(hasPasskey: factors.methods.contains("passkey"), hasCode: factors.methods.contains("totp"))
            return
        }
        // Required, also for accounts that already use an authenticator app, and for
        // someone whose passkey is out of reach: a recovery code doesn't open Budj.It.
        guard factors.methods.contains("passkey"), factors.method != "recovery" else {
            try await askForPasskey()
            return
        }
        try await open()
    }

    private func askForPasskey(isOptional: Bool = false) async throws {
        isPasskeyOptional = isOptional
        showPasskeyStep()
        try await loadProof()
    }

    private func loadProof() async throws {
        let factors = try await apollo.factors()
        // An older Apollo SFS takes the password that was just typed.
        confirmMethods = factors.confirmWith == nil && !password.isEmpty ? [] : factors.confirmMethods
        confirmMethod = confirmMethods.first
        isProofKnown = true
        if confirmMethod == .code { try await sendCode() }
    }

    private func sendCode() async throws { nextCodeAt = try await apollo.sendConfirmationCode() }

    /// Someone who signed in with a passkey may choose.
    func confirm(with method: ConfirmMethod) async {
        guard !isBusy, confirmMethods.contains(method) else { return }
        confirmMethod = method
        error = nil
        if method == .code, nextCodeAt == nil { await resendConfirmationCode() }
    }

    private func open() async throws {
        // Admins count as premium: they are never asked.
        if await !apollo.isPremium {
            testing = await apollo.testing()
            // Without an answer Budj.It's server decides, below.
            if let environment = try? await plaidEnvironment() == .sandbox { isTestCheckout = environment }
        }
        if await !apollo.isPremium, !hasSkippedSubscribing, Self.offersSubscription(testing?.state, isTest: isTestCheckout == true) {
            isSigningUp = false
            step = .subscribe
            return
        }
        do {
            let session = try await Handoff.run(apollo)
            await apollo.markOpened()
            if hasAgreed, let terms {
                // Agreed to before paying. If this fails, linking a bank asks again.
                _ = try? await APIClient(token: session).send("POST", "terms/acceptance", body: ["version": terms.version])
            }
            forgetSignup()
            password = ""
            onSession(session)
        } catch let refusal as Handoff.Refusal {
            switch refusal {
            case .premium, .access:
                guard await apollo.isPremium else {
                    isSigningUp = false
                    step = .subscribe
                    return
                }
                throw APIError(status: 403, message: "Your account does not have access to Budj.It yet.")
            case .mfa:
                // A recovery code gets into Apollo, but is no second factor here.
                let factors = try await apollo.factorStatus()
                guard factors.method == "recovery" else {
                    throw APIError(status: 403, message: "Budj.It’s server doesn’t accept \(AppLock.biometryName) sign-in yet. Please try again later.")
                }
                step = .secondFactor(hasPasskey: factors.methods.contains("passkey"), hasCode: factors.methods.contains("totp"))
                throw APIError(status: 403, message: "A recovery code isn’t enough for Budj.It. Use \(AppLock.biometryName) or your authenticator app.")
            case .unavailable:
                throw APIError(status: 503, message: "Sign-in is temporarily unavailable. Please try again in a few minutes.")
            case .other:
                throw APIError(status: 0, message: "That sign-in didn’t finish. Please try again.")
            }
        }
    }

    func confirmWithPasskey() async {
        await run {
            if try await self.apollo.confirmWithPasskey() {
                try await self.askForPasskey(isOptional: true) // for next time
            } else {
                try await self.proceed()
            }
        }
    }

    func confirm(code: String, isRecovery: Bool) async {
        await run {
            try await self.apollo.confirm(code: code, isRecovery: isRecovery)
            try await self.proceed()
        }
    }

    func resendConfirmationCode() async {
        await run { try await self.sendCode() }
    }

    /// `proof` is what `confirmMethod` asks for.
    func addPasskey(proof: String = "") async {
        await run {
            // Signing in to the new account can fail after it was paid for.
            if self.isPaid, await !self.apollo.isSignedIn {
                if let social = self.social {
                    self.needsSignIn = social.provider
                    return
                }
                try await self.apollo.signIn(email: self.form.trimmed.email, password: self.password)
            }
            if !self.isProofKnown {
                try await self.loadProof()
                if self.confirmMethod != nil { return } // now the step asks for it
            }
            let codes = try await self.apollo.addPasskey(
                secret: self.confirmMethod == nil ? self.password : proof,
                method: self.confirmMethod ?? .password
            )
            self.password = ""
            if codes.isEmpty { try await self.open() } else { self.step = .recoveryCodes(codes) }
        }
    }

    /// Without Face ID on this device; the passkey elsewhere still signs in.
    func skipPasskey() async {
        guard isPasskeyOptional else { return }
        await run { try await self.open() }
    }

    func recoveryCodesSaved() async {
        await run { try await self.open() }
    }

    /// Back to the form, as nobody.
    func startOver() async {
        forgetSignup()
        password = ""
        identified = nil
        confirmMethods = []
        confirmMethod = nil
        isProofKnown = false
        nextCodeAt = nil
        isPasskeyOptional = false
        passkeyDeadline = nil
        testing = nil
        hasSkippedSubscribing = false
        hasResetPassword = false
        resumable = .none
        error = nil
        step = .start
        await apollo.signOut()
    }

    // MARK: Paying

    /// Whether payments go to PayPal's sandbox, as they do while banks are Plaid's
    /// test ones. Nil until Budj.It's server has said so: then nothing can be paid.
    private(set) var isTestCheckout: Bool?
    var hasAcknowledgedTesting = false
    /// Set for accounts from the testing period.
    private(set) var testing: TestingStatus?
    /// PayPal's card form, while it is open.
    private(set) var card: CardRequest?
    @ObservationIgnored private var cardWaiter: CheckedContinuation<Bool, Never>?
    private var hasSkippedSubscribing = false

    var canPay: Bool {
        !isBusy && plan != nil && hasAgreed && (isTestCheckout == false || (isTestCheckout == true && hasAcknowledgedTesting))
    }

    func prepareCheckout() async {
        await run { self.isTestCheckout = try await self.plaidEnvironment() == .sandbox }
    }

    /// Asked again right before paying: testing may have ended since the page was shown.
    private func checkEnvironment() async throws -> Bool {
        let isTest = try await plaidEnvironment() == .sandbox
        guard isTest == isTestCheckout else {
            isTestCheckout = isTest
            throw APIError(status: 0, message: isTest ? "Budj.It now takes test payments only. Please look at the page again." : "Budj.It has just left testing, so payments are real now. Please look at the page again.")
        }
        return isTest
    }

    /// Has someone pay. Returns once the money has arrived, and throws otherwise.
    private func collect(_ checkout: Checkout, openPayPal: (URL) async -> Bool) async throws {
        switch checkout.source {
        case .paypal:
            guard let url = checkout.order.approveUrl else { return }
            // Closed too early: one look is enough, rather than a minute of waiting
            // for a payment nobody made.
            let cameBack = await openPayPal(url)
            guard try await wait(until: { try await checkout.confirm(nil) }, tries: cameBack ? 6 : 1) else {
                throw APIError(status: 0, message: cameBack
                    ? "PayPal hasn’t confirmed the payment yet. If you did pay, check again in a few minutes."
                    : "PayPal was closed before the payment was finished. Continue when you’re ready.")
            }
        case .card:
            guard await askForCard(checkout) else {
                throw APIError(status: 0, message: "The card form was closed before the payment was finished. Nothing was charged.")
            }
            try await settle(checkout, isPaid: try await checkout.confirm(nil))
        case .applePay:
            let isPaid = try await ApplePaySheet.pay(for: checkout.plan, currency: checkout.order.currency ?? "USD", charge: checkout.confirm)
            try await settle(checkout, isPaid: isPaid)
        }
    }

    /// The payment went through, but Apollo may still be making the account.
    private func settle(_ checkout: Checkout, isPaid: Bool) async throws {
        if isPaid { return }
        guard try await wait(until: { try await checkout.confirm(nil) }, tries: 6) else {
            throw APIError(status: 0, message: "Apollo SFS hasn’t confirmed the payment yet. Continue in a minute: you won’t be charged twice.")
        }
    }

    private func askForCard(_ checkout: Checkout) async -> Bool {
        guard let order = checkout.order.orderId, let client = checkout.order.clientId else { return false }
        return await withCheckedContinuation { waiter in
            cardWaiter = waiter
            card = CardRequest(orderId: order, clientId: client, currency: checkout.order.currency ?? "USD",
                               price: Format.money(checkout.plan.priceCents), isTest: isTestCheckout == true)
        }
    }

    /// The card form has ended: with a card, or closed.
    func finishCard(_ isApproved: Bool) {
        card = nil
        cardWaiter?.resume(returning: isApproved)
        cardWaiter = nil
    }

    /// For an account that already exists.
    func subscribe(with source: PaymentSource, openPayPal: (URL) async -> Bool) async {
        guard canPay, let plan else { return }
        await run {
            let isTest = try await self.checkEnvironment()
            do {
                let checkout = try await self.apollo.checkout(plan, with: source, isTest: isTest, acknowledged: self.hasAcknowledgedTesting)
                try await self.collect(checkout, openPayPal: openPayPal)
            } catch let error as APIError where error.status == 409 && !isTest {
                // Already premium; the token just doesn't say so yet.
            }
            if !isTest { try await self.apollo.refresh() }
            try await self.open()
        }
    }

    /// Whether someone without premium is asked to subscribe before Budj.It opens. In
    /// production its server insists, except during the grace period. In the sandbox
    /// it lets everyone in, and only a test subscription ends the question.
    nonisolated static func offersSubscription(_ state: TestingStatus.State?, isTest: Bool) -> Bool {
        state == .grace || (isTest && state != .testing)
    }

    /// Whether Budj.It opens without a subscription.
    var canSkipSubscribing: Bool { testing?.state == .grace || isTestCheckout == true }

    func skipSubscribing() async {
        guard canSkipSubscribing else { return }
        await run {
            self.hasSkippedSubscribing = true
            try await self.open()
        }
    }

    // MARK: A forgotten password

    /// Emails a code, the first time or again.
    func forgotPassword() async {
        let email: String
        if case .resetPassword(let current) = step { email = current } else if let identified { email = identified.email } else { return }
        await run {
            try await PasswordReset.sendCode(to: email)
            self.nextCodeAt = .now + PasswordReset.codeInterval
            self.step = .resetPassword(email)
        }
    }

    func resetPassword(code: String, newPassword: String) async {
        guard case .resetPassword(let email) = step else { return }
        await run {
            try await PasswordReset.finish(email: email, code: code, newPassword: newPassword)
            // Done, whatever signing in with it leads to.
            self.nextCodeAt = nil
            self.hasResetPassword = true
            self.step = .start
            try await self.passPassword(email: email, password: newPassword)
        }
    }

    func leavePasswordReset() {
        guard !isBusy else { return }
        nextCodeAt = nil
        error = nil
        step = .start
    }

    // MARK: A new account

    func beginSignup(email: String = "") {
        error = nil
        identified = nil
        form.email = email
        isSigningUp = true
        step = .account
    }

    /// The first step of signing up, without typing an email and password. Someone
    /// who turns out to have an account is signed in to it.
    func signUp(with provider: SocialProvider, in browser: WebAuthenticationSession) async {
        await run {
            let attempt = SocialSignIn(provider: provider)
            guard let answer = try await attempt.open(in: browser) else { return }
            let who = try await self.apollo.beginSignup(code: attempt.code(from: answer), verifier: attempt.verifier)
            if who.hasAccount {
                self.forgetSignup()
                self.password = ""
                self.step = .start
                try await self.proceed()
                return
            }
            guard !who.email.isEmpty else {
                await self.apollo.discardSignup()
                throw APIError(status: 400, message: "\(provider.name) didn’t share your email, which your account needs. Use the form instead.")
            }
            self.social = (provider, who.email)
            self.form.password = ""
            self.form.passwordConfirmation = ""
            if self.form.trimmed.username.isEmpty { self.form.username = Signup.Form.suggestedUsername(for: who.email) }
        }
    }

    /// Back to the empty form of the first step.
    func forgetSocial() async {
        await run {
            self.social = nil
            await self.apollo.discardSignup()
        }
    }

    /// The next step of signing up, with a passkey in place of a password.
    func signUpWithPasskey() async {
        guard form.isPasskeyReady else { return }
        await run {
            let form = self.form.trimmed
            self.passkeySignup = (try await Signup.makePasskey(form), form.email)
            self.form.password = ""
            self.form.passwordConfirmation = ""
            self.step = .payment
        }
    }

    /// Back to choosing a password, Apple or Google.
    func forgetPasskeySignup() {
        if !isBusy { passkeySignup = nil }
    }

    private var isAccountReady: Bool { social == nil && passkeySignup == nil ? form.isAccountValid : form.isUsernameValid }

    /// Whether a step can be opened from the step bar.
    func canOpen(_ target: Step) -> Bool {
        guard isSigningUp, !isPaid, !isBusy, signupLockedUntil.map({ $0 < .now }) ?? true else { return false }
        return target == .account || (target == .payment && isAccountReady)
    }

    func open(_ target: Step) async {
        guard canOpen(target), target != step else { return }
        error = nil
        if target == .account {
            // Changing the account means starting anew at PayPal.
            await abandonPayment()
            step = .account
            return
        }
        await run {
            // Apple and Google sign-ins were checked when they came back.
            if self.social == nil, try await !Signup.isAvailable(email: self.form.trimmed.email) {
                throw APIError(status: 409, message: "An account with this email already exists.", code: "email_taken")
            }
            self.step = .payment
        }
    }

    /// Typing answers the last refusal.
    func formChanged() { if !isBusy { error = nil } }

    func pay(with source: PaymentSource, openPayPal: (URL) async -> Bool) async {
        guard canPay, let plan, isAccountReady else { return }
        await run {
            var form = self.form.trimmed
            form.plan = plan.plan
            let isTest = try await self.checkEnvironment()
            let fields = CheckoutFields(source: source, testing: isTest, acknowledged: self.hasAcknowledgedTesting)
            let signup: Signup
            do {
                if let passkey = self.passkeySignup {
                    form.email = passkey.email
                    signup = try await Signup.start(form, passkeyToken: passkey.token, fields)
                } else if self.social != nil {
                    signup = try await self.apollo.startSignup(username: form.username, plan: plan, fields)
                } else {
                    signup = try await Signup.start(form, fields)
                }
            } catch let error as APIError where error.code == "locked" {
                self.lockSignup(for: error.retryAfter ?? 24 * 3600)
                throw error
            } catch let error as APIError where self.social != nil && (error.status == 401 || ["social_session", "social_email", "email_taken"].contains(error.code)) {
                // Nothing more can be done with this sign-in.
                self.social = nil
                self.step = .account
                await self.apollo.forget()
                throw error
            } catch let error as APIError where error.code == "passkey_expired" {
                self.passkeySignup = nil
                self.step = .account
                throw error
            } catch let error as APIError where ["username_taken", "email_taken", "invalid_username", "invalid_email", "invalid_password"].contains(error.code) {
                self.step = .account
                throw error
            }
            self.signup = signup
            do {
                try signup.order.check(source: source, isTest: isTest)
            } catch {
                let social = self.social?.provider
                await self.abandonPayment()
                throw social == nil ? error : self.error ?? error
            }
            let checkout = Checkout(source: source, plan: plan, order: signup.order) { token in
                try await self.hasPaid(signup, source: source, applePay: token)
            }
            self.signupCheckout = checkout
            try await self.finishSignup(checkout, openPayPal: openPayPal)
        }
    }

    /// How the sign-up that is waiting is paid.
    var paymentSource: PaymentSource? { signupCheckout?.source }

    /// The payment was broken off, or its confirmation took too long.
    func continuePayment(_ openPayPal: (URL) async -> Bool) async {
        guard let signupCheckout else { return }
        await run { try await self.finishSignup(signupCheckout, openPayPal: openPayPal) }
    }

    /// Only looks whether PayPal has the payment.
    func checkPayment() async {
        guard let signupCheckout else { return }
        // As if its page had just come back.
        await run { try await self.finishSignup(signupCheckout) { _ in true } }
    }

    /// Lets the plan be changed, or the form.
    func abandonPayment() async {
        let abandoned = signup
        forgetCheckout()
        error = nil
        await abandoned?.cancel()
        // Apollo has now deleted the user that Apple or Google signed in to.
        if abandoned != nil, let provider = social?.provider { await endSocial("Continue with \(provider.name) again to change your account or plan.") }
    }

    private func endSocial(_ why: String) async {
        social = nil
        step = .account
        await apollo.forget()
        error = APIError(status: 0, message: why)
    }

    func cancelSignup() async {
        await abandonPayment()
        if social != nil { await apollo.discardSignup() }
        resumable = await apollo.resumable
        forgetSignup()
        error = nil
        step = .start
    }

    private func forgetSignup() {
        isSigningUp = false
        isPaid = false
        forgetCheckout()
        hasAcknowledgedTesting = false
        form = Signup.Form()
        social = nil
        passkeySignup = nil
        needsPasskeySignIn = false
        needsSignIn = nil
        plan = nil
        hasAgreed = false
    }

    private func hasPaid(_ signup: Signup, source: PaymentSource, applePay: ApplePayToken?) async throws -> Bool {
        guard self.signup?.signupToken == signup.signupToken else { throw CancellationError() } // abandoned
        switch source == .paypal ? try await signup.status() : try await signup.confirm(applePay) {
        case .active: return true
        case .pending: return false
        case .expired:
            forgetCheckout()
            if social != nil { await endSocial("") }
            throw APIError(status: 410, message: "The time to pay ran out, so no account was created. Please try again.")
        }
    }

    private func forgetCheckout() {
        signup = nil
        signupCheckout = nil
    }

    private func finishSignup(_ checkout: Checkout, openPayPal: (URL) async -> Bool) async throws {
        try await collect(checkout, openPayPal: openPayPal)
        // From here on there is an account, whatever happens to this connection.
        forgetCheckout()
        isPaid = true
        if let social {
            // The username and roles in the tokens are from before the account.
            needsSignIn = social.provider
            showPasskeyStep()
            guard (try? await apollo.refresh()) != nil else { return } // the step asks to sign in
            needsSignIn = nil
            try await loadProof()
            return
        }
        showPasskeyStep()
        await apollo.forget()
        if passkeySignup != nil {
            needsPasskeySignIn = true // the step asks for it
            return
        }
        password = form.password
        try await apollo.signIn(email: form.trimmed.email, password: password)
        try await loadProof()
    }

    // MARK: Time to set up Face ID

    /// How long someone has to set up Face ID or Touch ID before signing in is undone.
    static let passkeyWindow: Duration = .seconds(10 * 60)

    /// When the Face ID step runs out. Nil outside that step.
    private(set) var passkeyDeadline: Date?

    private func showPasskeyStep() {
        step = .addPasskey
        // Nobody has to finish a step they may skip.
        passkeyDeadline = isPasskeyOptional ? nil : .now + TimeInterval(Self.passkeyWindow.components.seconds)
    }

    /// Waits for the deadline, then signs out. Without a second factor there is no
    /// reason to keep the Apollo session. The sleep uses the continuous clock, so
    /// time spent in the background counts.
    func watchPasskeyDeadline() async {
        while step == .addPasskey, let deadline = passkeyDeadline {
            let remaining = deadline.timeIntervalSinceNow
            guard remaining <= 0 else {
                do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
                continue
            }
            // Never in the middle of the Face ID prompt.
            if isBusy {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                continue
            }
            // A new task, because leaving the step cancels this one.
            Task {
                await startOver()
                error = APIError(status: 0, message: "Your sign-up session ended because \(AppLock.biometryName) wasn’t set up within 10 minutes. Sign in to continue where you left off.")
            }
            return
        }
    }

    private func lockSignup(for seconds: Int) {
        let until = Date.now + TimeInterval(seconds)
        signupLockedUntil = until
        UserDefaults.standard.set(until, forKey: Self.lockKey)
    }

    // MARK: Helpers

    /// Asks every 10 seconds, which stays within Apollo's 10 requests a minute.
    private func wait(until isDone: () async throws -> Bool, tries: Int) async throws -> Bool {
        for attempt in 1...tries {
            do {
                if try await isDone() { return true }
            } catch let error as APIError where error.status == 429 || error.status >= 500 {
                // Worth another try.
            }
            if attempt < tries { try await Task.sleep(for: .seconds(10)) }
        }
        return false
    }

    private func run(_ work: () async throws -> Void) async {
        guard !isBusy else { return }
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            try await work()
        } catch is CancellationError {
        } catch let failure as APIError {
            error = failure
        } catch PasskeyError.cancelled {
        } catch {
            self.error = APIError(status: 0, message: error.localizedDescription)
        }
    }
}
