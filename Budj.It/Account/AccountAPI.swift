//
//  AccountAPI.swift
//  Budj.It
//
//  Apollo SFS's endpoints for second factors, subscriptions and signing up.
//

import Foundation
import UIKit

/// Where a session stands with its second factor.
struct FactorStatus: Decodable {
    let enrolled: Bool
    /// `passkey` and `totp`, as far as the account has them.
    let methods: [String]
    /// The one used in this session, if any.
    let method: String?
}

/// The account's second factors, for the profile page.
struct Factors: Decodable {
    struct Passkey: Decodable, Identifiable {
        let id: String
        let name: String
        let createdAt: String
    }

    let totpAddedAt: String?
    let passkeys: [Passkey]
    let recoveryCodes: Int
    /// False for accounts made with Apple, Google or Microsoft.
    let hasPassword: Bool
    /// What this session may confirm a change with, the usual one first. Nil from
    /// an Apollo SFS without passkey sign-in.
    var confirmWith: [String]?

    var confirmMethods: [ConfirmMethod] {
        confirmWith?.compactMap(ConfirmMethod.init) ?? [hasPassword ? .password : .code]
    }
}

/// How someone shows it is them before Face ID is added: with something other than
/// what they signed in with. Apollo decides which (its docs/mfa.md).
enum ConfirmMethod: String {
    case password, code
}

/// How an email address can sign in.
struct SignInMethods: Decodable, Equatable {
    let exists: Bool
    let passkey: Bool
    let password: Bool

    static func load(for email: String) async throws -> SignInMethods {
        do {
            return try await ApolloSession.call("POST", "mobile/auth/methods", body: ["email": email])
        } catch let error as APIError where error.status == 404 {
            // An Apollo SFS without passkey sign-in: only a password will do.
            return SignInMethods(exists: true, passkey: false, password: true)
        }
    }
}

/// A passkey's answer from someone who isn't signed in.
struct PasskeyAnswer: Encodable {
    let token: String
    var name: String?
    let credential: PasskeyCredential
}

struct PremiumPlan: Decodable, Identifiable, Equatable {
    let plan: String
    let priceCents: Int

    var id: String { plan }
    var isAnnual: Bool { plan == "annual" }
    var title: String { isAnnual ? "Yearly" : "Monthly" }
    var price: String { "\(Format.money(priceCents)) a \(isAnnual ? "year" : "month")" }

    static func load() async throws -> [PremiumPlan] {
        struct Reply: Decodable { let premiumPlans: [PremiumPlan] }
        let reply: Reply = try await ApolloSession.call("GET", "config")
        return reply.premiumPlans.filter { $0.priceCents > 0 }
    }
}

extension ApolloSession {
    func factorStatus() async throws -> FactorStatus { try await send("GET", "auth/mfa") }
    func factors() async throws -> Factors { try await send("GET", "me/mfa") }

    /// Face ID or Touch ID, as the second step of signing in. Returns whether the
    /// passkey is on another device.
    @discardableResult
    func confirmWithPasskey() async throws -> Bool {
        let options: PasskeyOptions = try await send("POST", "auth/mfa/passkey/options")
        let credential = try await Passkeys.confirm(options)
        let _: Nothing = try await send("POST", "auth/mfa/passkey", body: ["credential": credential])
        return credential.isFromAnotherDevice
    }

    func confirm(code: String, isRecovery: Bool) async throws {
        let _: Nothing = try await send("POST", isRecovery ? "auth/mfa/recovery" : "auth/mfa/totp", body: ["code": code])
    }

    /// Emails a code to confirm with. Returns when the next one can be sent: also
    /// when one was sent so recently that Apollo refuses another.
    func sendConfirmationCode() async throws -> Date {
        do {
            let _: Nothing = try await send("POST", "me/mfa/confirm/code")
            return .now + CodeWait.interval
        } catch let error as APIError where error.code == "mfa_code_wait" {
            return .now + (error.retryAfter.map(TimeInterval.init) ?? CodeWait.interval)
        }
    }

    private func confirmChange(_ secret: String, _ method: ConfirmMethod) async throws {
        let _: Nothing = try await send("POST", "me/mfa/confirm", body: ["secret": secret, "method": method.rawValue])
    }

    /// Adds this device. Returns recovery codes when they are the account's first.
    func addPasskey(secret: String, method: ConfirmMethod) async throws -> [String] {
        struct Body: Encodable {
            let name: String
            let credential: PasskeyCredential
        }
        struct Reply: Decodable { let recoveryCodes: [String]? }
        let options: PasskeyOptions
        do {
            // Confirmed in the last 10 minutes: an emailed code works only once, so
            // it can't be sent again when Face ID was cancelled.
            options = try await send("POST", "me/mfa/passkeys/options")
        } catch let error as APIError where error.code == "mfa_confirm_required" {
            do {
                try await confirmChange(secret, method)
            } catch let error as APIError where error.code == "mfa_check_required" {
                // The account has a second factor, used too long ago. Apollo looks at
                // that first, so the emailed code is still good.
                try await confirmWithPasskey()
                try await confirmChange(secret, method)
            }
            options = try await send("POST", "me/mfa/passkeys/options")
        }
        let credential = try await Passkeys.create(options)
        let name = await UIDevice.current.name
        let reply: Reply = try await send("POST", "me/mfa/passkeys", body: Body(name: name, credential: credential))
        return reply.recoveryCodes ?? []
    }
}

/// Who signed in with Apple or Google, as sign-up needs to know it.
struct SocialIdentity: Decodable {
    let email: String
    let hasAccount: Bool
}

/// An account that comes into being when its first payment arrives
/// (Apollo's docs/paid_signup.md).
struct Signup: Decodable {
    struct Form: Encodable, Equatable {
        var username = ""
        var email = ""
        var password = ""
        var passwordConfirmation = ""
        var plan = ""

        /// As they are sent: people paste spaces around them.
        var trimmed: Form {
            var form = self
            form.username = username.trimmingCharacters(in: .whitespacesAndNewlines)
            form.email = email.trimmingCharacters(in: .whitespacesAndNewlines)
            return form
        }

        /// What is wrong with a field, as soon as there is something to say.
        var usernameProblem: String? {
            trimmed.username.contains { $0.isWhitespace || $0 == "@" } ? "Leave out spaces and @." : nil
        }
        var confirmationProblem: String? {
            password.hasPrefix(passwordConfirmation) ? nil : "The passwords don’t match."
        }

        var isUsernameValid: Bool { (3...150).contains(trimmed.username.count) && usernameProblem == nil }

        /// A username to start from, for people who don't type an email.
        static func suggestedUsername(for email: String) -> String {
            let name = String(email.prefix { $0 != "@" && $0 != "+" })
            // Apple's private addresses start with random characters.
            return email.hasSuffix("@privaterelay.appleid.com") || name.count < 3 ? "" : name
        }

        /// Enough to continue with a passkey.
        var isPasskeyReady: Bool {
            isUsernameValid && trimmed.email.wholeMatch(of: /[^\s@]+@[^\s@]+\.[^\s@]+/) != nil
        }

        /// Everything the first step asks for, filled in and valid.
        var isAccountValid: Bool {
            isPasskeyReady
                && PasswordRule.allCases.allSatisfy { $0.isMet(by: password) }
                && password == passwordConfirmation
        }
    }

    enum Status: String, LenientEnum {
        case pending, active, expired
        static let fallback = Status.pending
    }

    let signupToken: String
    let order: CheckoutOrder

    private enum Key: CodingKey { case signupToken }

    init(from decoder: Decoder) throws {
        signupToken = try decoder.container(keyedBy: Key.self).decode(String.self, forKey: .signupToken)
        order = try CheckoutOrder(from: decoder)
    }

    /// Whether an email is free. Signing up checks it again.
    static func isAvailable(email: String) async throws -> Bool {
        struct Reply: Decodable { let available: Bool }
        let reply: Reply = try await ApolloSession.call("POST", "auth/check-email", body: ["email": email])
        return reply.available
    }

    static func start(_ form: Form, _ checkout: CheckoutFields) async throws -> Signup {
        try await ApolloSession.call("POST", "auth/signup", body: WithCheckout(form: form, checkout: checkout))
    }

    /// Makes the passkey that replaces a password, before there is an account.
    /// Returns what to start the sign-up with.
    static func makePasskey(_ form: Form) async throws -> String {
        struct Reply: Decodable { let passkeyToken: String }
        let options: PasskeyOptions = try await ApolloSession.call("POST", "auth/signup/passkey/options", body: ["username": form.username, "email": form.email])
        let credential = try await Passkeys.create(options)
        let answer = await PasskeyAnswer(token: options.token ?? "", name: UIDevice.current.name, credential: credential)
        let reply: Reply = try await ApolloSession.call("POST", "auth/signup/passkey/finish", body: answer)
        return reply.passkeyToken
    }

    static func start(_ form: Form, passkeyToken: String, _ checkout: CheckoutFields) async throws -> Signup {
        try await ApolloSession.call("POST", "auth/signup/passkey", body: WithCheckout(form: [
            "username": form.username, "email": form.email, "plan": form.plan, "passkey_token": passkeyToken,
        ], checkout: checkout))
    }

    func status() async throws -> Status {
        struct Reply: Decodable { let status: Status }
        let reply: Reply = try await ApolloSession.call("POST", "auth/signup/status", body: ["signup_token": signupToken])
        return reply.status
    }

    /// Takes a payment by card or Apple Pay. Repeating it takes no more money.
    func confirm(_ applePay: ApplePayToken?) async throws -> Status {
        struct Body: Encodable { let signupToken: String; let applePay: ApplePayToken? }
        struct Reply: Decodable { let status: Status }
        let reply: Reply = try await ApolloSession.call("POST", "auth/signup/confirm", body: Body(signupToken: signupToken, applePay: applePay))
        return reply.status
    }

    func cancel() async {
        _ = try? await ApolloSession.call("POST", "auth/signup/cancel", body: ["signup_token": signupToken]) as Nothing
    }
}

/// Apollo's password rules (its frontend/src/utils/passwordPolicy.ts).
enum PasswordRule: CaseIterable, Identifiable {
    case length, upper, lower, number, symbol

    var id: Self { self }

    var label: String {
        switch self {
        case .length: "At least 12 characters"
        case .upper: "One uppercase letter"
        case .lower: "One lowercase letter"
        case .number: "One number"
        case .symbol: "One special character"
        }
    }

    func isMet(by password: String) -> Bool {
        switch self {
        case .length: password.count >= 12
        case .upper: password.contains(/[A-Z]/)
        case .lower: password.contains(/[a-z]/)
        case .number: password.contains(/[0-9]/)
        case .symbol: password.contains { !$0.isLetter && !$0.isNumber }
        }
    }
}
