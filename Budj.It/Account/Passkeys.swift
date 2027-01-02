//
//  Passkeys.swift
//  Budj.It
//
//  Signing in with Face ID or Touch ID. The phone keeps the key and uses it only
//  after recognising its owner; Apollo SFS checks the result (its docs/mfa.md).
//

import AuthenticationServices
import UIKit

/// WebAuthn's options, as Apollo's server words them.
struct PasskeyOptions: Decodable {
    struct Descriptor: Decodable { let id: String }
    struct RelyingParty: Decodable { let id: String? }
    struct User: Decodable {
        let id: String
        let name: String
    }
    struct PublicKey: Decodable {
        let challenge: String
        let rpId: String?
        let allowCredentials: [Descriptor]?
        let rp: RelyingParty?
        let user: User?
        let excludeCredentials: [Descriptor]?
    }

    let publicKey: PublicKey
    /// Names the challenge when nobody is signed in yet.
    let token: String?
}

/// What the server gets back, in WebAuthn's own names. As a dictionary, because
/// the API client's encoder leaves those keys alone and turns others into snake case.
struct PasskeyCredential: Encodable {
    private enum Value: Encodable {
        case text(String), object([String: String])

        func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .text(let text): try container.encode(text)
            case .object(let object): try container.encode(object)
            }
        }
    }

    let id: String
    let response: [String: String]
    /// Whether another device answered, such as a phone that scanned a QR code.
    var isFromAnotherDevice = false

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(["id": Value.text(id), "rawId": .text(id), "type": .text("public-key"), "response": .object(response)])
    }
}

enum PasskeyError: LocalizedError {
    case cancelled, unreadable, alreadyAdded, failed(String)

    var errorDescription: String? {
        switch self {
        case .cancelled: nil
        case .unreadable: "Apollo SFS sent something this version of the app can’t read."
        case .alreadyAdded: "This device already has a passkey for your account."
        case .failed(let reason): reason
        }
    }
}

@MainActor
final class Passkeys: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private var continuation: CheckedContinuation<ASAuthorizationCredential, Error>?

    /// Proves it is the owner, with a passkey made earlier.
    static func confirm(_ options: PasskeyOptions) async throws -> PasskeyCredential {
        guard let challenge = Data(base64URL: options.publicKey.challenge), let site = options.publicKey.rpId else { throw PasskeyError.unreadable }
        let request = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: site)
            .createCredentialAssertionRequest(challenge: challenge)
        request.userVerificationPreference = .required
        request.allowedCredentials = (options.publicKey.allowCredentials ?? [])
            .compactMap { Data(base64URL: $0.id) }
            .map(ASAuthorizationPlatformPublicKeyCredentialDescriptor.init)
        guard let answer = try await Passkeys().perform(request) as? ASAuthorizationPlatformPublicKeyCredentialAssertion else { throw PasskeyError.unreadable }
        return PasskeyCredential(id: answer.credentialID.base64URL, response: [
            "clientDataJSON": answer.rawClientDataJSON.base64URL,
            "authenticatorData": answer.rawAuthenticatorData.base64URL,
            "signature": answer.signature.base64URL,
            "userHandle": answer.userID.base64URL,
        ], isFromAnotherDevice: answer.attachment == .crossPlatform)
    }

    /// Makes a new passkey for the account.
    static func create(_ options: PasskeyOptions) async throws -> PasskeyCredential {
        guard let challenge = Data(base64URL: options.publicKey.challenge), let site = options.publicKey.rp?.id,
              let user = options.publicKey.user, let userID = Data(base64URL: user.id) else { throw PasskeyError.unreadable }
        let request = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: site)
            .createCredentialRegistrationRequest(challenge: challenge, name: user.name, userID: userID)
        request.userVerificationPreference = .required
        request.excludedCredentials = (options.publicKey.excludeCredentials ?? [])
            .compactMap { Data(base64URL: $0.id) }
            .map(ASAuthorizationPlatformPublicKeyCredentialDescriptor.init)
        guard let answer = try await Passkeys().perform(request) as? ASAuthorizationPlatformPublicKeyCredentialRegistration,
              let attestation = answer.rawAttestationObject else { throw PasskeyError.unreadable }
        return PasskeyCredential(id: answer.credentialID.base64URL, response: [
            "clientDataJSON": answer.rawClientDataJSON.base64URL,
            "attestationObject": attestation.base64URL,
        ])
    }

    private func perform(_ request: ASAuthorizationRequest) async throws -> ASAuthorizationCredential {
        let controller = ASAuthorizationController(authorizationRequests: [request])
        controller.delegate = self
        controller.presentationContextProvider = self
        // The controller keeps only weak references to self, which this wait holds on to.
        return try await withCheckedThrowingContinuation {
            continuation = $0
            controller.performRequests()
        }
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        continuation?.resume(returning: authorization.credential)
        continuation = nil
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        var reason = "Face ID or Touch ID could not be used. Please try again."
        #if DEBUG
        reason += " (\(error.localizedDescription))" // such as a domain that isn't associated
        #endif
        let failure: PasskeyError = switch (error as? ASAuthorizationError)?.code {
        case .canceled: .cancelled
        case .matchedExcludedCredential: .alreadyAdded
        default: .failed(reason)
        }
        continuation?.resume(throwing: failure)
        continuation = nil
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        return scene?.keyWindow ?? scene?.windows.first ?? ASPresentationAnchor()
    }
}
