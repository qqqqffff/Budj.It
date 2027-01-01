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
