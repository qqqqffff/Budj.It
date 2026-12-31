//
//  SignInModel.swift
//  Budj.It
//

import Foundation
import Observation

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
    }

    private(set) var step = Step.start
    private(set) var isBusy = false
    private(set) var error: APIError?
    /// When sign-up opens again after too many attempts. The server decides; this
    /// only saves asking it.
    private(set) var signupLockedUntil: Date?

    /// Shows the steps of signing up, from the form until Budj.It opens.
    private(set) var isSigningUp = false
    /// The account exists and is paid for: there is no way back to its form.
    private(set) var isPaid = false
    /// Waiting for PayPal to confirm the subscription.
    var isAwaitingPayment: Bool { signup != nil }
    var form = Signup.Form()
    var plan: PremiumPlan?
    /// The Budj.It terms that were shown, and whether they were agreed to.
    var terms: TermsDocument?
    var hasAgreed = false

    @ObservationIgnored private let apollo: ApolloSession
    @ObservationIgnored private let onSession: (String) -> Void
    /// Apollo asks for it once more before adding Face ID. Never stored.
    @ObservationIgnored private var password = ""
    private var signup: Signup?

    private static let lockKey = "signupLockedUntil"

    init(apollo: ApolloSession, onSession: @escaping (String) -> Void) {
        self.apollo = apollo
        self.onSession = onSession
        if let until = UserDefaults.standard.object(forKey: Self.lockKey) as? Date, until > .now { signupLockedUntil = until }
    }

    // MARK: Signing in

    func signIn(email: String, password: String) async {
        await run {
            try await self.passPassword(email: email, password: password)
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
        // Required, also for accounts that already use an authenticator app.
        guard factors.methods.contains("passkey") else {
            step = .addPasskey
            return
        }
        try await open()
    }

    private func open() async throws {
        do {
            let session = try await Handoff.run(apollo)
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
            try await self.apollo.confirmWithPasskey()
            try await self.proceed()
        }
    }

    func confirm(code: String, isRecovery: Bool) async {
        await run {
            try await self.apollo.confirm(code: code, isRecovery: isRecovery)
            try await self.proceed()
        }
    }

    func addPasskey() async {
        await run {
            // Signing in to the new account can fail after it was paid for.
            if self.isPaid, await !self.apollo.isSignedIn { try await self.apollo.signIn(email: self.form.trimmed.email, password: self.password) }
            let codes = try await self.apollo.addPasskey(password: self.password)
            self.password = ""
            if codes.isEmpty { try await self.open() } else { self.step = .recoveryCodes(codes) }
        }
    }

    func recoveryCodesSaved() async {
        await run { try await self.open() }
    }

    /// Back to the form, as nobody.
    func startOver() async {
        forgetSignup()
        password = ""
        error = nil
        step = .start
        await apollo.signOut()
    }

    // MARK: Premium for an existing account

    func subscribe(to plan: PremiumPlan, pay: (URL) async -> Bool) async {
        await run {
            do {
                let subscription = try await self.apollo.subscribe(to: plan)
                let cameBack = await pay(subscription.approveUrl)
                guard try await self.wait(until: { try await self.apollo.isActive(subscription) }, tries: cameBack ? 6 : 1) else {
                    throw APIError(status: 0, message: "PayPal hasn’t confirmed the payment. If you did pay, sign in again in a few minutes.")
                }
            } catch let error as APIError where error.status == 409 {
                // Already premium; the token just doesn't say so yet.
            }
            try await self.apollo.refresh()
            try await self.open()
        }
    }

    // MARK: A new account

    func beginSignup() {
        error = nil
        isSigningUp = true
        step = .account
    }

    /// Whether a step can be opened from the step bar.
    func canOpen(_ target: Step) -> Bool {
        guard isSigningUp, !isPaid, !isBusy, signupLockedUntil.map({ $0 < .now }) ?? true else { return false }
        return target == .account || (target == .payment && form.isAccountValid)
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
            guard try await Signup.isAvailable(email: self.form.trimmed.email) else {
                throw APIError(status: 409, message: "An account with this email already exists.", code: "email_taken")
            }
            self.step = .payment
        }
    }

    /// Typing answers the last refusal.
    func formChanged() { if !isBusy { error = nil } }

    func pay(_ openPayPal: (URL) async -> Bool) async {
        guard let plan, hasAgreed, form.isAccountValid else { return }
        await run {
            var form = self.form.trimmed
            form.plan = plan.plan
            let signup: Signup
            do {
                signup = try await Signup.start(form)
            } catch let error as APIError where error.code == "locked" {
                self.lockSignup(for: error.retryAfter ?? 24 * 3600)
                throw error
            } catch let error as APIError where ["username_taken", "email_taken", "invalid_username", "invalid_email", "invalid_password"].contains(error.code) {
                self.step = .account
                throw error
            }
            self.signup = signup
            let cameBack = await openPayPal(signup.approveUrl)
            try await self.finishSignup(signup, cameBack: cameBack)
        }
    }

    /// PayPal's page was closed too early, or its confirmation took too long.
    func continuePayment(_ openPayPal: ((URL) async -> Bool)?) async {
        guard let signup else { return }
        await run {
            let cameBack = await openPayPal?(signup.approveUrl) ?? true
            try await self.finishSignup(signup, cameBack: cameBack)
        }
    }

    /// Lets the plan be changed, or the form.
    func abandonPayment() async {
        let abandoned = signup
        signup = nil
        error = nil
        await abandoned?.cancel()
    }

    func cancelSignup() async {
        await abandonPayment()
        forgetSignup()
        step = .start
    }

    private func forgetSignup() {
        isSigningUp = false
        isPaid = false
        signup = nil
        form = Signup.Form()
        plan = nil
        hasAgreed = false
    }

    /// `cameBack` is false when PayPal's page was closed before it was done. Then one
    /// look is enough, rather than a minute of waiting for a payment nobody made.
    private func finishSignup(_ signup: Signup, cameBack: Bool) async throws {
        let isOver = try await wait(until: {
            guard self.signup?.signupToken == signup.signupToken else { throw CancellationError() } // abandoned
            switch try await signup.status() {
            case .active: return true
            case .pending: return false
            case .expired:
                self.signup = nil
                throw APIError(status: 410, message: "The time to pay ran out, so no account was created. Please try again.")
            }
        }, tries: cameBack ? 6 : 1)
        guard isOver else {
            guard cameBack else { throw APIError(status: 0, message: "PayPal was closed before the payment was finished. Open it again to continue.") }
            throw APIError(status: 0, message: "PayPal hasn’t confirmed the payment yet. Your account is created as soon as it does.")
        }
        // From here on there is an account, whatever happens to this connection.
        self.signup = nil
        isPaid = true
        password = form.password
        step = .addPasskey
        await apollo.forget()
        try await apollo.signIn(email: form.trimmed.email, password: password)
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
