// jive-secure-enclave: this Mac's machine key for Jive, kept in the Secure Enclave, where it can sign but never be read
// out, even by this program. jive-daemon runs it (src/modules/machine-identity/secure-enclave.ts).
//
//   jive-secure-enclave available          exit 0 when this Mac has a Secure Enclave, 3 when it has none
//   jive-secure-enclave create <key file>  makes a key, writes its Secure Enclave handle to <key file>, prints the public key
//   jive-secure-enclave public <key file>  prints the public key
//   jive-secure-enclave sign <key file> <message>  signs the base64url <message> with ECDSA P-256 SHA-256, prints the raw r‖s signature
//
// The key file holds CryptoKit's dataRepresentation: a handle only this Mac's Secure Enclave can use, so copying the file
// elsewhere gives nothing. Public keys are the raw uncompressed point (65 bytes) and signatures raw r‖s (64 bytes), both
// base64url, the form @jive-sh/server's convex/model/machineKeys.ts reads. Errors go to standard error with exit 1.

import CryptoKit
import Foundation

func base64url(_ data: Data) -> String {
  data.base64EncodedString()
    .replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "=", with: "")
}

func fromBase64url(_ text: String) -> Data? {
  var standard = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  while standard.count % 4 != 0 { standard += "=" }
  return Data(base64Encoded: standard)
}

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("jive-secure-enclave: \(message)\n".utf8))
  exit(1)
}

func load(_ path: String) -> SecureEnclave.P256.Signing.PrivateKey {
  guard let data = FileManager.default.contents(atPath: path) else { fail("cannot read \(path)") }
  do {
    return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data)
  } catch {
    fail("\(path) is not a key this Mac's Secure Enclave holds: \(error)")
  }
}

let arguments = CommandLine.arguments
guard arguments.count >= 2 else { fail("usage: jive-secure-enclave available | create <key file> | public <key file> | sign <key file> <message>") }

switch arguments[1] {
case "available":
  exit(SecureEnclave.isAvailable ? 0 : 3)
case "create":
  guard arguments.count == 3 else { fail("usage: jive-secure-enclave create <key file>") }
  guard SecureEnclave.isAvailable else {
    FileHandle.standardError.write(Data("jive-secure-enclave: this Mac has no Secure Enclave\n".utf8))
    exit(3)
  }
  do {
    let key = try SecureEnclave.P256.Signing.PrivateKey()
    let created = FileManager.default.createFile(atPath: arguments[2], contents: key.dataRepresentation, attributes: [.posixPermissions: 0o600])
    guard created else { fail("cannot write \(arguments[2])") }
    print(base64url(key.publicKey.x963Representation))
  } catch {
    fail("the Secure Enclave did not create a key: \(error)")
  }
case "public":
  guard arguments.count == 3 else { fail("usage: jive-secure-enclave public <key file>") }
  print(base64url(load(arguments[2]).publicKey.x963Representation))
case "sign":
  guard arguments.count == 4 else { fail("usage: jive-secure-enclave sign <key file> <message>") }
  let key = load(arguments[2])
  guard let message = fromBase64url(arguments[3]) else { fail("the message is not base64url") }
  do {
    print(base64url(try key.signature(for: message).rawRepresentation))
  } catch {
    fail("the Secure Enclave did not sign: \(error)")
  }
default:
  fail("unknown command \(arguments[1])")
}
