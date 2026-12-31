//
//  SessionToken.swift
//  Budj.It
//

import Foundation
import Security

/// One secret in the Keychain, on this device only and never in a backup.
struct KeychainItem {
    let service: String
    /// The server it belongs to: a development secret must never reach production.
    let account: String

    private var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account]
    }

    func load() -> String? {
        var item: CFTypeRef?
        let lookup = query.merging([kSecReturnData: true]) { $1 }
        guard SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func save(_ value: String) {
        delete()
        let item = query.merging([
            kSecValueData: Data(value.utf8),
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]) { $1 }
        SecItemAdd(item as CFDictionary, nil)
    }

    func delete() {
        SecItemDelete(query as CFDictionary)
    }
}

/// The Budj.It session.
enum SessionToken {
    private static let item = KeychainItem(service: "budjit.session", account: APIClient.baseURL.absoluteString)

    static func load() -> String? { item.load() }
    static func save(_ token: String) { item.save(token) }
    static func delete() { item.delete() }
}
