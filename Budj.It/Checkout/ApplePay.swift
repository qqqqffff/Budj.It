//
//  ApplePay.swift
//  Budj.It
//

import PassKit

/// What Apollo passes on to PayPal, which holds the key that opens it.
struct ApplePayToken: Encodable {
    let version: String
    let data: String
    let signature: String
    /// Apple's own names. Keys of a dictionary are not turned into snake case.
    let header: [String: String]
    let network: String
    let displayName: String

    init(paymentData: Data, network: String, displayName: String) throws {
        struct Payload: Decodable {
            let version, data, signature: String
            let header: [String: String]
        }
        guard let payload = try? JSONDecoder().decode(Payload.self, from: paymentData) else {
            // The simulator's sheet works, but its payments are empty.
            throw APIError(status: 0, message: "Apple Pay didn’t return a payment. In the simulator it never does.")
        }
        version = payload.version
        data = payload.data
        signature = payload.signature
        header = payload.header
        self.network = network
        self.displayName = displayName
    }
}

/// Shows Apple's payment sheet, which stays open until the payment was taken or refused.
@MainActor
final class ApplePaySheet: NSObject, PKPaymentAuthorizationControllerDelegate {
    /// Shared with Apollo SFS's app. PayPal has to hold its payment processing certificate.
    static let merchant = "merchant.com.apollosfs"
    static var isAvailable: Bool { PKPaymentAuthorizationController.canMakePayments() }

    private let charge: (ApplePayToken) async throws -> Bool
    private var outcome: Result<Bool, Error> = .failure(CancellationError())
    private var continuation: CheckedContinuation<Bool, Error>?
    /// Keeps both alive while the sheet is open: the delegate is a weak reference.
    private var current: (ApplePaySheet, PKPaymentAuthorizationController)?

    private init(charge: @escaping (ApplePayToken) async throws -> Bool) { self.charge = charge }

    /// Returns what `charge` did. Throws `CancellationError` when the sheet was closed.
    static func pay(for plan: PremiumPlan, currency: String, charge: @escaping (ApplePayToken) async throws -> Bool) async throws -> Bool {
        let sheet = ApplePaySheet(charge: charge)
        let controller = PKPaymentAuthorizationController(paymentRequest: request(for: plan, currency: currency))
        controller.delegate = sheet
        sheet.current = (sheet, controller)
        return try await withCheckedThrowingContinuation { continuation in
            sheet.continuation = continuation
            controller.present { isPresented in
                guard !isPresented else { return }
                Task { @MainActor in
                    sheet.finish(.failure(APIError(status: 0, message: "Apple Pay could not be opened. Please choose another way to pay.")))
                }
            }
        }
    }

    /// Apple requires a payment that repeats to say so.
    static func request(for plan: PremiumPlan, currency: String) -> PKPaymentRequest {
        let amount = NSDecimalNumber(value: plan.priceCents).multiplying(byPowerOf10: -2)
        let billing = PKRecurringPaymentSummaryItem(label: "Apollo SFS premium", amount: amount)
        billing.intervalUnit = plan.isAnnual ? .year : .month
        billing.intervalCount = 1
        let request = PKPaymentRequest()
        request.merchantIdentifier = merchant
        request.countryCode = "US"
        request.currencyCode = currency
        request.supportedNetworks = [.visa, .masterCard, .amex, .discover]
        request.merchantCapabilities = .threeDSecure
        request.paymentSummaryItems = [billing, PKPaymentSummaryItem(label: "Apollo Software Services", amount: amount)]
        let recurring = PKRecurringPaymentRequest(
            paymentDescription: "Apollo SFS premium, with Budj.It", regularBilling: billing, managementURL: PlatformApp.accountURL)
        recurring.billingAgreement = "You pay \(plan.price) until you cancel, which you can do at any time in Apollo SFS."
        request.recurringPaymentRequest = recurring
        return request
    }

    private func finish(_ result: Result<Bool, Error>) {
        continuation?.resume(with: result)
        continuation = nil
        current = nil
    }

    nonisolated func paymentAuthorizationController(
        _ controller: PKPaymentAuthorizationController, didAuthorizePayment payment: PKPayment,
        handler completion: @escaping (PKPaymentAuthorizationResult) -> Void
    ) {
        let (data, method) = (payment.token.paymentData, payment.token.paymentMethod)
        let (network, name) = (method.network?.rawValue ?? "", method.displayName ?? "")
        Task { @MainActor in
            do {
                outcome = .success(try await charge(ApplePayToken(paymentData: data, network: network, displayName: name)))
                completion(PKPaymentAuthorizationResult(status: .success, errors: nil))
            } catch {
                outcome = .failure(error)
                completion(PKPaymentAuthorizationResult(status: .failure, errors: nil))
            }
        }
    }

    nonisolated func paymentAuthorizationControllerDidFinish(_ controller: PKPaymentAuthorizationController) {
        controller.dismiss {
            Task { @MainActor in self.finish(self.outcome) }
        }
    }
}
