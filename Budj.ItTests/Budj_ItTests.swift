//
//  Budj_ItTests.swift
//  Budj.ItTests
//
//  Created by Apollo Rowe on 7/19/25.
//

import CoreGraphics
import Foundation
import Testing
@testable import Budj_It

private func account(
    _ id: String, type: String, subtype: String?, category: CategoryKey, cents: Int?, currency: String = "USD"
) -> Account {
    Account(
        id: id, connectionId: "c", name: id, mask: nil, type: type, subtype: subtype, category: category,
        currentCents: cents, availableCents: nil, limitCents: nil, currency: currency, refreshedAt: nil,
        institution: "Bank", connectionStatus: .ok
    )
}

struct BreakdownTests {
    @Test func separatesHeldFromOwedByCategory() {
        let held = Breakdown.held(.sample)
        #expect(held.totalCents == 5_420_000)
        #expect(held.sections.map(\.group) == [.checking, .savings, .brokerage])
        #expect(held.slices.map(\.id) == ["a1", "a2", "a3", "a4", "a5"])

        let owed = Breakdown.owed(.sample)
        #expect(owed.totalCents == 3_834_000)
        #expect(owed.sections.map(\.group) == [.creditCards, .studentLoans, .autoLoans])
        #expect(owed.slices.map(\.id) == ["b3", "b4", "b1", "b2"])
    }

    @Test(arguments: [
        ("loan", "student", CategoryKey.installment, AccountGroup.studentLoans),
        ("loan", "mortgage", .installment, .mortgages),
        ("loan", "auto", .installment, .autoLoans),
        ("loan", "personal", .installment, .otherOwed),
        ("loan", "home equity", .credit, .otherOwed),
        ("credit", "credit card", .credit, .creditCards),
    ])
    func groupsDebts(type: String, subtype: String, category: CategoryKey, expected: AccountGroup) {
        #expect(AccountGroup(account("x", type: type, subtype: subtype, category: category, cents: 1)) == expected)
    }

    @Test func leavesOutWhatASliceCannotShow() {
        let breakdown = Breakdown(title: "Money held", totalCents: 900, accounts: [
            account("overdrawn", type: "depository", subtype: "checking", category: .checking, cents: -100),
            account("open", type: "depository", subtype: "checking", category: .checking, cents: 1000),
            account("euros", type: "depository", subtype: "savings", category: .savings, cents: 5000, currency: "EUR"),
            account("unknown", type: "depository", subtype: "savings", category: .savings, cents: nil),
        ])
        #expect(breakdown.slices.map(\.id) == ["open"])
        #expect(breakdown.sections.flatMap(\.entries).count == 4)
        #expect(breakdown.sections[0].totalCents == 900)
        #expect(breakdown.note?.contains("below zero") == true)
        #expect(breakdown.note?.contains("other currencies") == true)
    }

    /// Quarter, quarter and half: boundaries at 3, 6 and 12 o'clock.
    @Test(arguments: [
        (CGPoint(x: 130, y: 25), "a"), // about 1 o'clock
        (CGPoint(x: 160, y: 160), "b"), // about 4:30
        (CGPoint(x: 10, y: 100), "c"), // 9 o'clock
        (CGPoint(x: 95, y: 8), "c"), // just before 12
        (CGPoint(x: 100, y: 100), nil), // the hole
        (CGPoint(x: 5, y: 5), nil), // the corner
    ] as [(CGPoint, String?)])
    func findsTheSliceUnderAFinger(point: CGPoint, expected: String?) {
        let breakdown = Breakdown(title: "Money held", totalCents: 400, accounts: [
            account("a", type: "depository", subtype: "checking", category: .checking, cents: 100),
            account("b", type: "depository", subtype: "savings", category: .savings, cents: 100),
            account("c", type: "investment", subtype: "ira", category: .brokerage, cents: 200),
        ])
        let frame = CGRect(x: 0, y: 0, width: 200, height: 200)
        #expect(breakdown.slice(at: point, in: frame, innerRatio: 0.64)?.id == expected)
    }
}

struct OutlookTests {
    @Test func countsCardBillsApartFromTheBank() {
        let outlook = Outlook(.sample)
        #expect(outlook.incomeCents == 240_000)
        #expect(outlook.fromBankCents == 4_500)
        #expect(outlook.onCardsCents == 1_599)
    }
}

struct FormatTests {
    @Test func money() {
        #expect(Format.money(123_456) == "$1,234.56")
        #expect(Format.money(-5) == "−$0.05")
        #expect(Format.money(nil) == "—")
        #expect(Format.signed(100) == "+$1.00")
    }

    @Test func days() throws {
        #expect(Format.day("2026-01-01") == "Jan 1")
        #expect(Format.day("2026-01-01", .long) == "January 1")
        #expect(Format.day("2026-01-01", .monthYear) == "Jan 2026")
        let instant = try Date("2026-03-01T02:00:00Z", strategy: .iso8601)
        #expect(Format.today(instant, timeZone: try #require(TimeZone(identifier: "America/Los_Angeles"))) == "2026-02-28")
    }

    @Test func ago() throws {
        let now = try Date("2026-01-10T12:00:00Z", strategy: .iso8601)
        #expect(Format.ago("2026-01-10T11:55:00.123Z", now: now) == "5 min ago")
        #expect(Format.ago("2026-01-09T11:00:00.000Z", now: now) == "yesterday")
        #expect(Format.ago(nil, now: now) == "not yet")
    }

    @Test func words() {
        #expect(Format.words("FOOD_AND_DRINK") == "Food and drink")
        #expect(Format.words("purchase_apr") == "Purchase APR")
        #expect(Format.percent(6.5) == "6.5%")
        #expect(Format.share(0.004) == "<1%")
        #expect(Format.months(27) == "2 yr 3 mo")
    }
}

struct APITests {
    @Test func usesTheServersMessage() {
        let error = APIClient.error(status: 429, body: Data(#"{"error":"slow down"}"#.utf8), retryAfter: "120")
        #expect(error.message == "Slow down.")
        #expect(error.retryAfter == 120)
        #expect(APIClient.error(status: 502, body: Data("<html>".utf8), retryAfter: nil).message == "Something went wrong (502).")
    }

    @Test func toleratesValuesFromANewerServer() throws {
        let statuses = try JSONDecoder().decode([ConnectionStatus].self, from: Data(#"["login_required","brand_new"]"#.utf8))
        #expect(statuses == [.loginRequired, .error])
    }

    @Test func explainsASuspension() {
        let body = Data(#"{"error":"suspended","violation_code":"payment_failed","comments":"A payment failed."}"#.utf8)
        let error = APIClient.error(status: 403, body: body, retryAfter: nil)
        #expect(error.code == "suspended")
        #expect(error.message.hasPrefix("Your Apollo SFS account is suspended. A payment failed."))
    }

    /// The server refuses unknown or extra fields.
    @Test(arguments: [
        (LinkRequest.add(.loan), #"{"kind":"loan"}"#),
        (.signIn("c1"), #"{"choose_accounts":false,"connection_id":"c1"}"#),
        (.chooseAccounts("c1"), #"{"choose_accounts":true,"connection_id":"c1"}"#),
    ])
    func asksForTheRightLinkToken(request: LinkRequest, expected: String) throws {
        let encoded = try JSONSerialization.jsonObject(with: APIClient.encoder.encode(request.body)) as? NSDictionary
        #expect(try encoded == JSONSerialization.jsonObject(with: Data(expected.utf8)) as? NSDictionary)
    }
}

struct AccountTests {
    @Test(arguments: [
        ("", []),
        ("correct horse", [PasswordRule.length, .lower, .symbol]),
        ("Short-1", [.upper, .lower, .number, .symbol]),
        ("Correct-horse-9", PasswordRule.allCases),
        ("Correcthorse99", [.length, .upper, .lower, .number]),
    ])
    func checksPasswords(password: String, met: [PasswordRule]) {
        #expect(PasswordRule.allCases.filter { $0.isMet(by: password) } == met)
    }

    /// The one-time code must never go to another server.
    @Test func returnsOnlyToBudjit() throws {
        let server = try #require(URL(string: "https://budjit.apollo-sfs.com"))
        func back(_ address: String) throws -> URL? {
            var login = try #require(URL(string: "https://apollo-sfs.com/login?mfa=required"))
            login.append(queryItems: [URLQueryItem(name: "return", value: address)])
            return Handoff.returnAddress(in: login.absoluteString, server: server)
        }
        let good = "https://budjit.apollo-sfs.com/api/v1/auth/handoff?state=abc"
        #expect(try back(good)?.absoluteString == good)
        for bad in ["http://budjit.apollo-sfs.com/x", "https://budjit.apollo-sfs.com.evil.test/x", "https://budjit.apollo-sfs.com:444/x", "/x"] {
            #expect(try back(bad) == nil, "\(bad)")
        }
        #expect(Handoff.returnAddress(in: nil, server: server) == nil)
    }

    @Test(arguments: SocialProvider.allCases)
    func sendsSocialSignInToTheProvider(provider: SocialProvider) {
        let attempt = SocialSignIn(provider: provider)
        let sent = Dictionary(uniqueKeysWithValues: URLComponents(url: attempt.url, resolvingAgainstBaseURL: false)?.queryItems?.map { ($0.name, $0.value ?? "") } ?? [])
        #expect(attempt.url.scheme == "https" && attempt.url.host() == "auth.apollo-sfs.com")
        #expect(sent["kc_idp_hint"] == provider.rawValue)
        #expect(sent["redirect_uri"] == "apollosfs://oauthredirect")
        #expect(sent["code_challenge_method"] == "S256" && sent["code_challenge"]?.count == 43)
        #expect(!attempt.url.absoluteString.contains(attempt.verifier))
        #expect(attempt.state != SocialSignIn(provider: provider).state)
    }

    /// Nobody may be signed in with an answer to someone else's request.
    @Test func acceptsOnlyItsOwnSocialAnswer() throws {
        let attempt = SocialSignIn(provider: .google)
        func code(_ query: String) throws -> String {
            try attempt.code(from: #require(URL(string: "apollosfs://oauthredirect?\(query)")))
        }
        #expect(try code("state=\(attempt.state)&code=abc") == "abc")
        for bad in ["code=abc", "state=forged&code=abc", "state=\(attempt.state)", "state=\(attempt.state)&error=access_denied"] {
            #expect(throws: APIError.self, "\(bad)") { try code(bad) }
        }
    }

    @Test func readsWhySignInWasRefused() {
        #expect(Handoff.refusal(in: "/login?error=premium") == .premium)
        #expect(Handoff.refusal(in: "/login?error=mfa") == .mfa)
        #expect(Handoff.refusal(in: "/login?error=brand_new") == .other)
        #expect(Handoff.refusal(in: nil) == .other)
    }

    /// WebAuthn's names must survive the encoder that writes snake case.
    @Test func encodesPasskeysInWebAuthnsWords() throws {
        let credential = PasskeyCredential(id: "AQ", response: ["clientDataJSON": "e30", "userHandle": "dQ"])
        let data = try APIClient.encoder.encode(["credential": credential])
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: [String: Any]])["credential"]
        #expect(object?["rawId"] as? String == "AQ")
        #expect(object?["type"] as? String == "public-key")
        #expect(object?["response"] as? [String: String] == ["clientDataJSON": "e30", "userHandle": "dQ"])
    }

    @Test func readsPasskeyOptions() throws {
        let json = #"{"publicKey":{"challenge":"-_8","rpId":"apollo-sfs.com","allowCredentials":[{"type":"public-key","id":"AQ"}],"userVerification":"required"}}"#
        let options = try APIClient.decoder.decode(PasskeyOptions.self, from: Data(json.utf8)).publicKey
        #expect(options.rpId == "apollo-sfs.com")
        #expect(Data(base64URL: options.challenge) == Data([0xFB, 0xFF]))
        #expect(Data([0xFB, 0xFF]).base64URL == "-_8")
    }

    @Test func continuesOnlyWithAValidForm() {
        var form = Signup.Form(username: " zoe ", email: "zoe@example.com ", password: "Correct-horse-9", passwordConfirmation: "Correct-horse-9")
        #expect(form.isAccountValid)
        #expect(form.trimmed.username == "zoe" && form.trimmed.email == "zoe@example.com")
        for (field, bad) in [(\Signup.Form.username, "z"), (\.username, "z oe"), (\.email, "zoe"), (\.password, "short"), (\.passwordConfirmation, "Correct-horse-8")] {
            let good = form[keyPath: field]
            form[keyPath: field] = bad
            #expect(!form.isAccountValid, "\(bad)")
            form[keyPath: field] = good
        }
        form.passwordConfirmation = "Correct"
        #expect(form.confirmationProblem == nil, "still typing")
        form.passwordConfirmation = "Correct-House"
        #expect(form.confirmationProblem != nil)
    }

    /// With Apple or Google, the username is all there is to fill in.
    @Test(arguments: [
        ("zoe.b+bank@example.com", "zoe.b"), ("zo@example.com", ""), ("x7k2m9@privaterelay.appleid.com", ""),
    ])
    func suggestsAUsername(email: String, expected: String) {
        let name = Signup.Form.suggestedUsername(for: email)
        #expect(name == expected)
        #expect(Signup.Form(username: name).isUsernameValid == !expected.isEmpty)
    }

    /// Apollo decides what confirms a change; an older one doesn't say.
    @Test(arguments: [
        (#""has_password":true,"confirm_with":["code"]"#, [ConfirmMethod.code]),
        (#""has_password":true,"confirm_with":["code","password"]"#, [.code, .password]),
        (#""has_password":true,"confirm_with":["password","brand_new"]"#, [.password]),
        (#""has_password":true"#, [.password]),
        (#""has_password":false"#, [.code]),
    ])
    func confirmsTheWayApolloAsks(fields: String, expected: [ConfirmMethod]) throws {
        let json = #"{"totp_added_at":null,"passkeys":[],"recovery_codes":0,\#(fields)}"#
        #expect(try APIClient.decoder.decode(Factors.self, from: Data(json.utf8)).confirmMethods == expected)
    }

    @Test func countsDownToTheNextCode() {
        let sent = Date(timeIntervalSince1970: 1_000)
        let next = sent + CodeWait.interval
        #expect(CodeWait.secondsLeft(until: next, at: sent) == 30)
        #expect(CodeWait.secondsLeft(until: next, at: sent + 29.5) == 1)
        #expect(CodeWait.secondsLeft(until: next, at: next) == nil)
        #expect(CodeWait.secondsLeft(until: nil, at: sent) == nil)
        #expect(CodeWait.progress(until: next, at: sent + 15) == 0.5)
    }

    /// With a passkey there is no password to fill in.
    @Test func continuesWithAPasskeyWithoutAPassword() {
        #expect(Signup.Form(username: "zoe", email: " zoe@example.com").isPasskeyReady)
        #expect(!Signup.Form(username: "zoe", email: "zoe").isPasskeyReady)
        #expect(!Signup.Form(username: "z", email: "zoe@example.com").isPasskeyReady)
    }

    @Test func sendsTheSignupFormInTheServersWords() throws {
        let object = try JSONSerialization.jsonObject(with: APIClient.encoder.encode(Signup.Form())) as? [String: String]
        #expect(object.map { Set($0.keys) } == ["username", "email", "password", "password_confirmation", "plan"])
    }
}

@MainActor
struct SandboxTests {
    @Test(arguments: [(PlaidEnvironment?.some(.sandbox), true), (.some(.production), false), (nil, false)])
    func showsTheBadgeOnlyInSandbox(env: PlaidEnvironment?, expected: Bool) {
        #expect(AppModel(overview: .sample, plaidEnv: env).isSandbox == expected)
    }

    @Test func readsTheEnvironmentAndToleratesOlderServers() throws {
        let decode = { (json: String) in try APIClient.decoder.decode(SignInOptions.self, from: Data(json.utf8)).plaidEnv }
        #expect(try decode(#"{"apollo":true,"plaid_env":"sandbox"}"#) == .sandbox)
        #expect(try decode(#"{"apollo":true,"plaid_env":null}"#) == nil)
        #expect(try decode(#"{"apollo":true}"#) == nil)
    }
}

struct CheckoutTests {
    private func order(_ json: String) throws -> CheckoutOrder {
        try APIClient.decoder.decode(CheckoutOrder.self, from: Data(json.utf8))
    }

    /// An Apollo SFS that ignores the wish for a test payment must never charge anyone.
    @Test func refusesMoneyOfTheOtherKind() throws {
        let old = try order(#"{"approve_url":"https://paypal.test/a"}"#)
        #expect(throws: APIError.self) { try old.check(source: .paypal, isTest: true) }
        try old.check(source: .paypal, isTest: false)
        let test = try order(#"{"approve_url":"https://sandbox.paypal.test/a","environment":"sandbox"}"#)
        #expect(throws: APIError.self) { try test.check(source: .paypal, isTest: false) }
        try test.check(source: .paypal, isTest: true)
    }

    /// An older one knows only PayPal's page, whatever was asked for.
    @Test func noticesAWayToPayThatIsMissing() throws {
        let old = try order(#"{"approve_url":"https://paypal.test/a"}"#)
        #expect(throws: APIError.self) { try old.check(source: .card, isTest: false) }
        #expect(throws: APIError.self) { try old.check(source: .applePay, isTest: false) }
        try order(#"{"order_id":"O","client_id":"C","environment":"live"}"#).check(source: .card, isTest: false)
        try order(#"{"environment":"sandbox"}"#).check(source: .applePay, isTest: true)
    }

    @Test func readsASignup() throws {
        let json = #"{"signup_token":"t","order_id":"O","client_id":"C","amount_cents":999,"currency":"USD","environment":"live","expires_at":"2027-01-01T00:00:00Z"}"#
        let signup = try APIClient.decoder.decode(Signup.self, from: Data(json.utf8))
        #expect(signup.signupToken == "t" && signup.order.orderId == "O" && signup.order.approveUrl == nil)
    }

    @Test func sendsTheFormAndThePaymentAsOne() throws {
        let fields = CheckoutFields(source: .applePay, testing: true, acknowledged: true)
        for body in [WithCheckout(form: Signup.Form(username: "zoe"), checkout: fields) as any Encodable, WithCheckout(form: ["username": "zoe", "plan": "annual"], checkout: fields)] {
            let object = try #require(JSONSerialization.jsonObject(with: APIClient.encoder.encode(body)) as? [String: Any])
            #expect(object["username"] as? String == "zoe")
            #expect(object["source"] as? String == "apple_pay")
            #expect(object["testing"] as? Bool == true && object["acknowledged"] as? Bool == true)
        }
    }

    @Test func passesOnApplesTokenUnchanged() throws {
        let data = Data(#"{"version":"EC_v1","data":"d","signature":"s","header":{"ephemeralPublicKey":"k","publicKeyHash":"h","transactionId":"t"}}"#.utf8)
        let token = try ApplePayToken(paymentData: data, network: "Visa", displayName: "Visa 1")
        let object = try #require(JSONSerialization.jsonObject(with: APIClient.encoder.encode(token)) as? [String: Any])
        #expect(object["header"] as? [String: String] == ["ephemeralPublicKey": "k", "publicKeyHash": "h", "transactionId": "t"])
        #expect(object["display_name"] as? String == "Visa 1")
        #expect(throws: APIError.self) { try ApplePayToken(paymentData: Data(), network: "", displayName: "") }
    }

    @MainActor @Test func tellsApplePayThatItRepeats() throws {
        let plan = try APIClient.decoder.decode(PremiumPlan.self, from: Data(#"{"plan":"annual","price_cents":9999}"#.utf8))
        let request = ApplePaySheet.request(for: plan, currency: "USD")
        #expect(request.recurringPaymentRequest?.regularBilling.intervalUnit == .year)
        #expect(request.paymentSummaryItems.last?.amount == NSDecimalNumber(string: "99.99"))
    }

    /// What the server sends ends up inside a script.
    @Test func keepsTheCardPageClosed() {
        let html = CardPage.html(for: CardRequest(orderId: "\"</script><b>", clientId: "a&b\"</script>", currency: "USD", price: "$9.99", isTest: true))
        #expect(!html.contains("</script><b>"))
        #expect(html.contains("client-id=a%26b"))
        #expect(html.contains("Pay $9.99 (test)"))
        #expect(html.components(separatedBy: "</script>").count == 2)
    }

    @Test func toleratesANewStateOfTesting() throws {
        let read = { (json: String) in try APIClient.decoder.decode(TestingStatus.self, from: Data(json.utf8)) }
        #expect(try read(#"{"state":"grace","until":"2027-02-08T12:00:00Z","deletes_at":null,"open":false}"#).state == .grace)
        #expect(try read(#"{"state":"brand_new"}"#).state == .none)
    }

    @Test func readsWhatAnAdminCanSwitchTo() throws {
        let viewer = try APIClient.decoder.decode(Viewer.self, from: Data(#"""
        {"username":"a","is_admin":true,"is_premium":true,"plaid_env":"production","environments":["sandbox","production"],"testing":null}
        """#.utf8))
        #expect(viewer.environments == [.sandbox, .production] && viewer.testing == nil)
        let old = try APIClient.decoder.decode(Viewer.self, from: Data(#"{"username":"a","is_admin":false,"is_premium":false,"plaid_env":null}"#.utf8))
        #expect(old.environments == nil)
    }
}

@MainActor
struct PayingTests {
    private func flow(_ environment: PlaidEnvironment?) -> SignInModel {
        SignInModel(apollo: ApolloSession(), plaidEnvironment: { environment }) { _ in }
    }

    /// Nothing can be paid before it is known whether the money is real.
    @Test func asksForEverythingBeforePaying() async throws {
        let flow = flow(.sandbox)
        flow.plan = try APIClient.decoder.decode(PremiumPlan.self, from: Data(#"{"plan":"monthly","price_cents":999}"#.utf8))
        flow.hasAgreed = true
        #expect(!flow.canPay)
        await flow.prepareCheckout()
        #expect(flow.isTestCheckout == true && !flow.canPay)
        flow.hasAcknowledgedTesting = true
        #expect(flow.canPay)
    }

    @Test func needsNoAcknowledgementForRealPayments() async throws {
        let flow = flow(nil)
        flow.plan = try APIClient.decoder.decode(PremiumPlan.self, from: Data(#"{"plan":"monthly","price_cents":999}"#.utf8))
        flow.hasAgreed = true
        await flow.prepareCheckout()
        #expect(flow.isTestCheckout == false && flow.canPay)
    }
}

struct ResumingTests {
    private func tokens(opened: Bool?, refreshFor seconds: TimeInterval?) -> ApolloSession.Tokens {
        let claims = Data(#"{"preferred_username":"zoe","realm_access":{"roles":["premium"]}}"#.utf8).base64URL
        return ApolloSession.Tokens(
            accessToken: "x.\(claims).y", refreshToken: "r", expiresAt: .now, refreshExpiresAt: seconds.map { .now + $0 }, hasOpened: opened)
    }

    @Test func offersFaceIDOnlyForASessionThatOpenedBudjit() {
        #expect(tokens(opened: true, refreshFor: 60).resumable() == .available(name: "zoe"))
        #expect(tokens(opened: true, refreshFor: nil).resumable() == .available(name: "zoe"))
        // Halfway through signing in or up.
        #expect(tokens(opened: nil, refreshFor: 60).resumable() == .none)
        #expect(tokens(opened: nil, refreshFor: -1).resumable() == .none)
    }

    @Test func noticesAnExpiredSession() {
        #expect(tokens(opened: true, refreshFor: -1).resumable() == .expired)
    }

    /// What earlier versions of the app stored.
    @Test func readsOlderTokens() throws {
        let old = #"{"accessToken":"a","refreshToken":"r","expiresAt":0}"#
        #expect(try JSONDecoder().decode(ApolloSession.Tokens.self, from: Data(old.utf8)).resumable() == .none)
    }

    @Test(arguments: [
        (TestingStatus.State?.none, true, true), (.some(.none), true, true), (.testing, true, false), (.grace, true, true), (.expired, true, true),
        (TestingStatus.State?.none, false, false), (.some(.none), false, false), (.grace, false, true), (.expired, false, false),
    ])
    func asksToSubscribeBeforeTheServerDoes(state: TestingStatus.State?, isTest: Bool, expected: Bool) {
        #expect(SignInModel.offersSubscription(state, isTest: isTest) == expected)
    }
}
