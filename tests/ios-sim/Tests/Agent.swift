import XCTest

// Runs inside the simulated iPhone and does what ios.py asks, one command at a time.
final class Agent: XCTestCase {
  let base = "http://localhost:" + (ProcessInfo.processInfo.environment["PORT"] ?? "8931")

  func http(_ path: String, _ body: Data? = nil) -> Data? {
    var r = URLRequest(url: URL(string: base + path)!, timeoutInterval: 40)
    if let body { r.httpMethod = "POST"; r.httpBody = body }
    let done = DispatchSemaphore(value: 0); var out: Data?
    URLSession.shared.dataTask(with: r) { d, _, _ in out = d; done.signal() }.resume()
    done.wait()
    return out
  }
  func app(_ id: String?) -> XCUIApplication {
    XCUIApplication(bundleIdentifier: ["safari": "com.apple.mobilesafari", "home": "com.apple.springboard", "webapp": "com.apple.webapp"][id ?? "safari"] ?? id!)
  }
  func run(_ c: [String: Any]) -> Any {
    let label = c["label"] as? String ?? "", a = app(c["app"] as? String)
    switch c["do"] as? String ?? "" {
    case "touch": return Synth.touch(c["fingers"] as! [[[NSNumber]]], orientation: c["orientation"] as? Int ?? 1)
    case "press": app("home").coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: c["x"] as! Double, dy: c["y"] as! Double)).press(forDuration: c["s"] as! Double); return ""
    case "type": return Synth.type(c["text"] as! String)
    case "shot": return XCUIScreen.main.screenshot().pngRepresentation.base64EncodedString()
    case "open": XCUIDevice.shared.system.open(URL(string: c["url"] as! String)!); return ""
    case "home": XCUIDevice.shared.press(.home); return ""
    case "kill": a.terminate(); return ""
    case "activate": a.activate(); return ""
    case "rotate": XCUIDevice.shared.orientation = UIDeviceOrientation(rawValue: c["to"] as! Int)!; return ""
    case "clipboard": UIPasteboard.general.string = c["text"] as? String; return ""
    case "tree": return a.debugDescription
    case "tapLabel":                                  // for the system's own screens
      let e = a.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR identifier == %@", label, label)).firstMatch
      guard e.waitForExistence(timeout: 8) else { return "no \(label)" }
      let f = e.frame                                  // tap() fails the whole run when it cannot
      return Synth.touch([[[f.midX as NSNumber, f.midY as NSNumber, 0], [f.midX as NSNumber, f.midY as NSNumber, 0.06]]], orientation: 1)
    default: return "unknown command"
    }
  }
  func testAgent() {
    continueAfterFailure = true
    while true {
      guard let d = http("/agent/next") else { sleep(1); continue }
      guard let c = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], c["id"] != nil else { continue }
      if c["do"] as? String == "quit" { return }
      let r = run(c)
      _ = http("/agent/done", try? JSONSerialization.data(withJSONObject: ["id": c["id"]!, "result": r]))
    }
  }
}
