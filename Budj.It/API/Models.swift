//
//  Models.swift
//  Budj.It
//
//  The server's JSON, mirroring web/src/api.ts. Money is in cents; calendar
//  days stay 'YYYY-MM-DD' strings so no time zone can shift them.
//

import Foundation

/// An enum that survives values a newer server might add.
protocol LenientEnum: RawRepresentable, Decodable where RawValue == String {
    static var fallback: Self { get }
}

extension LenientEnum {
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: value) ?? Self.fallback
    }
}

enum CategoryKey: String, LenientEnum {
    case checking, savings, brokerage, installment, credit, other
    static let fallback = CategoryKey.other

    /// Balances in these categories are debts.
    var isOwed: Bool { self == .installment || self == .credit }
}

enum ConnectionStatus: String, LenientEnum {
    case ok
    case loginRequired = "login_required"
    case pendingDisconnect = "pending_disconnect"
    case error
    /// Permission was withdrawn at the bank or Plaid.
    case revoked
    static let fallback = ConnectionStatus.error
}

struct Viewer: Decodable {
    let username: String
    let isAdmin: Bool
    let isPremium: Bool
    /// Nil when the server has no Plaid set up.
    var plaidEnv: PlaidEnvironment?
    /// What an admin can switch to. Empty or nil when there is no choice.
    var environments: [PlaidEnvironment]?
    /// Set for an account from the testing period that nobody has paid for.
    var testing: Testing?

    struct Testing: Decodable {
        /// Nil while testing goes on.
        let until: String?
    }
}

/// Each has its own banks, budgets and goals.
enum PlaidEnvironment: String, Codable, Identifiable {
    case sandbox, production

    var id: Self { self }
    var name: String { self == .sandbox ? "Sandbox" : "Production" }
}

/// What the server tells anyone, signed in or not.
struct SignInOptions: Decodable {
    /// Also nil from a server too old to say.
    let plaidEnv: PlaidEnvironment?
}

struct Account: Decodable, Identifiable, Hashable {
    let id: String
    let connectionId: String
    let name: String
    let mask: String?
    let type: String
    let subtype: String?
    let category: CategoryKey
    let currentCents: Int?
    let availableCents: Int?
    let limitCents: Int?
    let currency: String
    let refreshedAt: String?
    let institution: String
    let connectionStatus: ConnectionStatus

    /// "Everyday Checking ••1234"
    var label: String { mask.map { "\(name) ••\($0)" } ?? name }
    var kindLabel: String { Format.words(subtype ?? type) }
}

struct UpcomingItem: Decodable {
    enum Kind: String, LenientEnum {
        case income, bill
        case cardPayment = "card_payment"
        case loanPayment = "loan_payment"
        static let fallback = Kind.bill
    }

    let date: String
    let kind: Kind
    let name: String
    let amountCents: Int?
    let estimated: Bool
    let accountId: String?
    let owedAccountId: String?
    let statementCents: Int?
    let overdue: Bool
    let paid: Bool
}

struct Overview: Decodable {
    struct Category: Decodable {
        let key: CategoryKey
        let accounts: [Account]
    }
    struct Upcoming: Decodable {
        let from: String
        let to: String
        let items: [UpcomingItem]
    }
    struct Connection: Decodable {
        let id: String
        let institutionName: String
        let status: ConnectionStatus
        let refreshedAt: String?

        /// Linked moments ago, with its first data still on the way.
        var isLoading: Bool { refreshedAt == nil && status == .ok }
    }

    let netWorthCents: Int
    let assetsCents: Int
    let debtsCents: Int
    let categories: [Category]
    let upcoming: Upcoming
    let connections: [Connection]

    var accounts: [Account] { categories.flatMap(\.accounts) }
}

struct Transaction: Decodable, Identifiable {
    let id: String
    let date: String
    let name: String
    let merchantName: String?
    /// Positive leaves the account, negative arrives.
    let amountCents: Int
    let category: String?
    let pending: Bool
    let currency: String
}

struct Liability: Decodable {
    enum Kind: String, LenientEnum {
        case credit, student, mortgage, loan
        case lineOfCredit = "line_of_credit"
        static let fallback = Kind.loan
    }
    struct APR: Decodable {
        let type: String
        let rate: Double
        let balanceCents: Int?
        let interestCents: Int?
    }
    struct Split: Decodable {
        let paymentCents: Int
        let interestCents: Int
        let principalCents: Int
    }

    let kind: Kind
    let interestRate: Double?
    let interestRateType: String?
    let nextPaymentDueDate: String?
    let nextPaymentCents: Int?
    let lastPaymentCents: Int?
    let lastPaymentDate: String?
    let lastStatementCents: Int?
    let lastStatementDate: String?
    let outstandingInterestCents: Int?
    let ytdInterestCents: Int?
    let ytdPrincipalCents: Int?
    let originationCents: Int?
    let originationDate: String?
    let payoffDate: String?
    let pastDueCents: Int?
    let isOverdue: Bool
    let statusText: String?
    let planText: String?
    let aprs: [APR]
    let nextPaymentSplit: Split?
    let monthlyInterestCents: Int?

    var isRevolving: Bool { kind == .credit || kind == .lineOfCredit }
}

struct Delta: Decodable {
    let changeCents: Int
    let estimated: Bool
}

struct Holding: Decodable, Identifiable {
    let securityId: String
    let name: String
    let ticker: String?
    let quantity: Double
    let valueCents: Int
    let costBasisCents: Int?

    var id: String { securityId }
}

struct AccountDetail: Decodable {
    struct Refresh: Decodable {
        let cooldownSeconds: Int
        let notices: [String]
    }
    struct Deltas: Decodable {
        let day: Delta?
        let week: Delta?
        let month: Delta?
    }
    struct Month: Decodable {
        let moneyOutCents: Int
        let moneyInCents: Int
        let transactions: [Transaction]
    }
    struct Snapshot: Decodable {
        let day: String
        let currentCents: Int
    }

    let account: Account
    let refresh: Refresh
    let deltas: Deltas
    let month: Month
    let history: [Snapshot]
    let liability: Liability?
    let holdings: [Holding]
    let upcoming: [UpcomingItem]
}

struct PayoffPlan: Decodable {
    let paymentCents: Int
    /// Nil when the payment never clears the balance.
    let months: Int?
    let totalInterestCents: Int?
    let interestCents: Int
    let balances: [Int]
}

struct PayoffComparison: Decodable {
    let current: PayoffPlan?
    let proposed: PayoffPlan
}

struct BankConnection: Decodable, Identifiable {
    struct LinkedAccount: Decodable, Identifiable {
        let id: String
        let name: String
        let mask: String?

        var label: String { mask.map { "\(name) ••\($0)" } ?? name }
    }

    let id: String
    let institutionName: String
    let status: ConnectionStatus
    let notices: [String]
    let refreshedAt: String?
    let accounts: [LinkedAccount]

    var isLoading: Bool { refreshedAt == nil && status == .ok }
}

struct Institution: Decodable, Identifiable {
    let id: String
    let name: String
    let transactions: Bool
    let liabilities: Bool
    let investments: Bool

    var supports: String {
        let parts = [
            transactions ? "Transactions" : nil,
            liabilities ? "Loan and card details" : nil,
            investments ? "Investments" : nil,
        ].compactMap { $0 }
        return parts.isEmpty ? "Balances only" : parts.joined(separator: " · ")
    }
}

/// What to open Plaid Link for.
enum LinkRequest {
    /// Decides which of Plaid's products the server asks for.
    enum Kind: String, CaseIterable, Encodable { case bank, loan, brokerage }

    struct Body: Encodable {
        var kind: Kind?
        var connectionId: String?
        var chooseAccounts: Bool?
    }

    case add(Kind)
    case signIn(String)
    case chooseAccounts(String)

    /// Set when repairing or changing an existing connection.
    var connectionId: String? {
        switch self {
        case .add: nil
        case .signIn(let id), .chooseAccounts(let id): id
        }
    }

    var body: Body {
        switch self {
        case .add(let kind): Body(kind: kind)
        case .signIn(let id): Body(connectionId: id, chooseAccounts: false)
        case .chooseAccounts(let id): Body(connectionId: id, chooseAccounts: true)
        }
    }
}

/// What someone agrees to before linking a bank. The server holds the only copy.
struct TermsDocument: Decodable {
    struct Section: Decodable {
        let title: String
        let paragraphs: [String]?
        let bullets: [String]?
    }
    struct Link: Decodable {
        let label: String
        let url: URL
    }

    /// Public, so that people can read them before they have an account.
    static func load() async throws -> TermsDocument { try await APIClient(token: "").get("terms") }

    let version: String
    let title: String
    let `operator`: String
    let intro: String
    let sections: [Section]
    let links: [Link]
    let consent: String
}
