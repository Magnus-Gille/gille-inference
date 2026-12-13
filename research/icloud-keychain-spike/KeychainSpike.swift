// INFER-589 spike: write a synchronizable internet password (iCloud Keychain) from stdin.
// The secret is read from stdin only; never argv, never printed.
import Foundation
import Security

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write(Data("usage: keychain-spike <server> <account> [group]  (secret on stdin)\n".utf8))
    exit(64)
}
let server = args[1], account = args[2]
let group: String? = args.count > 3 ? args[3] : nil

var raw = FileHandle.standardInput.readDataToEndOfFile()
while let last = raw.last, last == 10 || last == 13 { raw.removeLast() }
guard !raw.isEmpty, raw.count < 4096 else { FileHandle.standardError.write(Data("empty or oversized stdin\n".utf8)); exit(65) }

var query: [String: Any] = [
    kSecClass as String: kSecClassInternetPassword,
    kSecAttrServer as String: server,
    kSecAttrAccount as String: account,
    kSecAttrProtocol as String: kSecAttrProtocolHTTPS,
    kSecAttrSynchronizable as String: true,
]
if let group { query[kSecAttrAccessGroup as String] = group }

var add = query
add[kSecValueData as String] = raw
add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
add[kSecAttrLabel as String] = "\(server) (\(account))"
var status = SecItemAdd(add as CFDictionary, nil)
if status == errSecDuplicateItem {
    status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: raw] as CFDictionary)
}
// read-back verify
var verify = query
verify[kSecReturnData as String] = true
var out: CFTypeRef?
let rb = SecItemCopyMatching(verify as CFDictionary, &out)
let ok = status == errSecSuccess && rb == errSecSuccess && (out as? Data) == raw
FileHandle.standardError.write(Data("add/update status=\(status) readback=\(rb) match=\(ok)\n".utf8))
exit(ok ? 0 : 1)
