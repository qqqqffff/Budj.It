//
//  SampleData.swift
//  Budj.It
//
//  Made-up accounts for previews and tests, in the server's own JSON.
//

#if DEBUG
import Foundation

extension Overview {
    static let sample = try! APIClient.decoder.decode(Overview.self, from: Data(sampleJSON.utf8))

    private static func account(
        _ id: String, _ bank: String, _ name: String, _ mask: String, _ type: String, _ subtype: String, _ category: String, _ cents: Int
    ) -> String {
        """
        {"id":"\(id)","connection_id":"\(bank)","name":"\(name)","official_name":null,"mask":"\(mask)","type":"\(type)",\
        "subtype":"\(subtype)","category":"\(category)","current_cents":\(cents),"available_cents":null,"limit_cents":null,\
        "currency":"USD","refreshed_at":"2026-12-28T12:00:00.000Z","institution":"\(bank)","connection_status":"ok"}
        """
    }

    static let sampleJSON = """
    {"net_worth_cents":1586000,"assets_cents":5420000,"debts_cents":3834000,"categories":[
      {"key":"checking","label":"Checking","owed":false,"total_cents":620000,"accounts":[
        \(account("a1", "First Bank", "Everyday Checking", "1234", "depository", "checking", "checking", 420000)),
        \(account("a2", "Credit Union", "Joint Checking", "8831", "depository", "checking", "checking", 200000))]},
      {"key":"savings","label":"Savings","owed":false,"total_cents":1500000,"accounts":[
        \(account("a3", "First Bank", "Emergency Fund", "5521", "depository", "savings", "savings", 1500000))]},
      {"key":"brokerage","label":"Brokerage","owed":false,"total_cents":3300000,"accounts":[
        \(account("a4", "Index Brokers", "Roth IRA", "7710", "investment", "roth", "brokerage", 2100000)),
        \(account("a5", "Index Brokers", "Individual", "7711", "investment", "brokerage", "brokerage", 1200000))]},
      {"key":"installment","label":"Installment loans","owed":true,"total_cents":3500000,"accounts":[
        \(account("b1", "Loan Servicer", "Direct Loan", "0042", "loan", "student", "installment", 2200000)),
        \(account("b2", "Credit Union", "Car Loan", "3310", "loan", "auto", "installment", 1300000))]},
      {"key":"credit","label":"Credit cards","owed":true,"total_cents":334000,"accounts":[
        \(account("b3", "First Bank", "Rewards Card", "9001", "credit", "credit card", "credit", 214000)),
        \(account("b4", "Credit Union", "Platinum Card", "9002", "credit", "credit card", "credit", 120000))]}],
     "upcoming":{"from":"2026-12-28","to":"2027-01-11","items":[
      {"date":"2026-12-31","kind":"income","name":"Acme Payroll","amount_cents":240000,"estimated":true,"account_id":"a1","owed_account_id":null,"statement_cents":null,"overdue":false,"paid":false},
      {"date":"2027-01-02","kind":"bill","name":"Streaming","amount_cents":1599,"estimated":true,"account_id":"b3","owed_account_id":null,"statement_cents":null,"overdue":false,"paid":false},
      {"date":"2027-01-05","kind":"card_payment","name":"Rewards Card","amount_cents":4500,"estimated":false,"account_id":"a1","owed_account_id":"b3","statement_cents":198000,"overdue":false,"paid":false}]},
     "connections":[
      {"id":"First Bank","institution_name":"First Bank","status":"ok","refreshed_at":"2026-12-28T12:00:00.000Z"},
      {"id":"Credit Union","institution_name":"Credit Union","status":"ok","refreshed_at":"2026-12-28T12:00:00.000Z"}]}
    """
}
#endif
