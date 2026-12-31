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

    /// Face ID or Touch ID, as the second step of signing in.
    func confirmWithPasskey() async throws {
        let options: PasskeyOptions = try await send("POST", "auth/mfa/passkey/options")
        let credential = try await Passkeys.confirm(options)
        let _: Nothing = try await send("POST", "auth/mfa/passkey", body: ["credential": credential])
    }

    func confirm(code: String, isRecovery: Bool) async throws {
        let _: Nothing = try await send("POST", isRecovery ? "auth/mfa/recovery" : "auth/mfa/totp", body: ["code": code])
    }

    /// Adds this device. Returns recovery codes when they are the account's first.
    func addPasskey(password: String) async throws -> [String] {
        struct Body: Encodable {
            let name: String
            let credential: PasskeyCredential
        }
        struct Reply: Decodable { let recoveryCodes: [String]? }
        let _: Nothing = try await send("POST", "me/mfa/confirm", body: ["secret": password])
        let options: PasskeyOptions = try await send("POST", "me/mfa/passkeys/options")
        let credential = try await Passkeys.create(options)
        let name = await UIDevice.current.name
        let reply: Reply = try await send("POST", "me/mfa/passkeys", body: Body(name: name, credential: credential))
        return reply.recoveryCodes ?? []
    }

    struct Subscription: Decodable {
        let subscriptionId: String
        let approveUrl: URL
    }

    /// Premium for an account that already exists.
    func subscribe(to plan: PremiumPlan) async throws -> Subscription {
        try await send("POST", "payments/subscriptions", body: ["plan": plan.plan])
    }

    /// Whether PayPal has taken the payment.
    func isActive(_ subscription: Subscription) async throws -> Bool {
        struct Reply: Decodable { let status: String }
        let reply: Reply = try await send("POST", "payments/subscriptions/\(subscription.subscriptionId)/confirm")
        return reply.status == "ACTIVE"
    }
}

/// An account that comes into being when PayPal confirms its subscription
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

        /// Everything the first step asks for, filled in and valid.
        var isAccountValid: Bool {
            let form = trimmed
            return (3...150).contains(form.username.count) && usernameProblem == nil
                && form.email.wholeMatch(of: /[^\s@]+@[^\s@]+\.[^\s@]+/) != nil
                && PasswordRule.allCases.allSatisfy { $0.isMet(by: password) }
                && password == passwordConfirmation
        }
    }

    enum Status: String, LenientEnum {
        case pending, active, expired
        static let fallback = Status.pending
    }

    let signupToken: String
    let approveUrl: URL

    /// Whether an email is free. Signing up checks it again.
    static func isAvailable(email: String) async throws -> Bool {
        struct Reply: Decodable { let available: Bool }
        let reply: Reply = try await ApolloSession.call("POST", "auth/check-email", body: ["email": email])
        return reply.available
    }

    static func start(_ form: Form) async throws -> Signup { try await ApolloSession.call("POST", "auth/signup", body: form) }

    func status() async throws -> Status {
        struct Reply: Decodable { let status: Status }
        let reply: Reply = try await ApolloSession.call("POST", "auth/signup/status", body: ["signup_token": signupToken])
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
