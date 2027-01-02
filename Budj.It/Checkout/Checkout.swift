//
//  Checkout.swift
//  Budj.It
//
//  Paying for premium: what Apollo SFS starts, and what it is told afterwards
//  (Apollo's docs/paid_signup.md).
//

import Foundation

enum PaymentSource: String, Encodable {
    case paypal, card
    case applePay = "apple_pay"
}

/// How to pay, sent along with each form that starts a payment.
struct CheckoutFields: Encodable {
    let source: PaymentSource
    /// Asks for PayPal's sandbox. Apollo refuses that when it isn't testing.
    let testing: Bool
    /// The person was told what becomes of a testing account.
    let acknowledged: Bool
}

/// A form and how to pay for it, as one object.
struct WithCheckout<Form: Encodable>: Encodable {
    let form: Form
    let checkout: CheckoutFields

    func encode(to encoder: Encoder) throws {
        try form.encode(to: encoder)
        try checkout.encode(to: encoder)
    }
}

/// A payment that Apollo has prepared.
struct CheckoutOrder: Decodable {
    /// PayPal's page, for its own button only.
    var approveUrl: URL?
    /// For PayPal's card fields.
    var orderId: String?
    var clientId: String?
    var subscriptionId: String?
    /// `sandbox` or `live`. Nil from an Apollo SFS that knows only real payments.
    var environment: String?
    var currency: String?

    /// Nobody may be charged for real in a checkout that says it is a test, or the
    /// other way round, whatever the server made of the request.
    func check(source: PaymentSource, isTest: Bool) throws {
        guard (environment ?? "live") == (isTest ? "sandbox" : "live") else {
            throw APIError(status: 0, message: isTest
                ? "Apollo SFS doesn’t take test payments right now, so nothing was started. Please try again later."
                : "Apollo SFS started a test payment instead of a real one, so it was stopped. Please try again later.")
        }
        let isComplete = switch source {
        case .paypal: approveUrl != nil
        case .card: orderId != nil && clientId != nil
        case .applePay: environment != nil
        }
        guard isComplete else { throw APIError(status: 0, message: "This way to pay isn’t available yet. Please choose PayPal.") }
    }
}

/// A payment under way, whoever it is for.
struct Checkout {
    let source: PaymentSource
    let plan: PremiumPlan
    let order: CheckoutOrder
    /// Has Apollo take the payment or look for it. True once it has arrived.
    let confirm: (ApplePayToken?) async throws -> Bool
}

/// Where an account from the testing period stands.
struct TestingStatus: Decodable, Equatable {
    enum State: String, LenientEnum {
        case none, testing, grace, expired
        static let fallback = State.none
    }

    let state: State
    /// The end of the 7 days in which no subscription is needed.
    let until: String?
    /// Nil for accounts that existed before, which are kept.
    let deletesAt: String?
}

extension ApolloSession {
    /// Nil from an Apollo SFS without testing accounts.
    func testing() async -> TestingStatus? { try? await send("GET", "me/testing") }

    /// Premium for an account that already exists, or with a test payment only
    /// access to Budj.It.
    func checkout(_ plan: PremiumPlan, with source: PaymentSource, isTest: Bool, acknowledged: Bool) async throws -> Checkout {
        struct Start: Encodable { let plan: String; let source: PaymentSource; var acknowledged: Bool? }
        let order: CheckoutOrder
        if isTest {
            order = try await send("POST", "me/testing/checkout", body: Start(plan: plan.plan, source: source, acknowledged: acknowledged))
        } else if source == .paypal {
            order = try await send("POST", "payments/subscriptions", body: ["plan": plan.plan])
        } else {
            order = try await send("POST", "payments/subscriptions/wallet/order", body: Start(plan: plan.plan, source: source))
        }
        try order.check(source: source, isTest: isTest)
        return Checkout(source: source, plan: plan, order: order) { token in
            try await self.confirm(order, plan: plan, source: source, isTest: isTest, applePay: token)
        }
    }

    private func confirm(_ order: CheckoutOrder, plan: PremiumPlan, source: PaymentSource, isTest: Bool, applePay: ApplePayToken?) async throws -> Bool {
        struct Body: Encodable {
            var subscriptionId: String?
            var orderId: String?
            var plan: String?
            var source: PaymentSource?
            var applePay: ApplePayToken?
        }
        struct Reply: Decodable { let status: String }
        let reply: Reply
        if source == .paypal, !isTest {
            reply = try await send("POST", "payments/subscriptions/\(order.subscriptionId ?? "")/confirm")
        } else if source == .paypal {
            reply = try await send("POST", "me/testing/confirm", body: Body(subscriptionId: order.subscriptionId))
        } else {
            // An order, or Apple's token in place of one.
            let body = Body(orderId: applePay == nil ? order.orderId : nil, plan: plan.plan, source: source, applePay: applePay)
            reply = try await send("POST", isTest ? "me/testing/confirm" : "payments/subscriptions/wallet/confirm", body: body)
        }
        return reply.status.lowercased() == "active"
    }
}

/// Resetting a forgotten password with an emailed code.
enum PasswordReset {
    /// Apollo sends at most one a minute, without saying so.
    static let codeInterval: TimeInterval = 60

    static func sendCode(to email: String) async throws {
        let _: Nothing = try await call("auth/forgot_password/code", ["email": email])
    }

    static func finish(email: String, code: String, newPassword: String) async throws {
        let _: Nothing = try await call("auth/reset_password/code", ["email": email, "code": code, "new_password": newPassword])
    }

    private static func call(_ path: String, _ body: [String: String]) async throws -> Nothing {
        do {
            return try await ApolloSession.call("POST", path, body: body)
        } catch let error as APIError where error.status == 404 {
            throw APIError(status: 404, message: "Resetting a password in the app isn’t available yet. Please try again later.")
        }
    }
}
