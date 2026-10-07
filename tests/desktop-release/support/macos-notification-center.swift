import AppKit
import ApplicationServices
import Foundation

struct Card: Codable {
    let identity: String
    let label: String
}

enum HelperError: Error, CustomStringConvertible {
    case invalidArguments
    case notificationCenterUnavailable
    case cardMissing
    case cardChanged
    case dismissActionMissing
    case actionFailed(AXError)

    var description: String {
        switch self {
        case .invalidArguments: return "Invalid notification helper arguments"
        case .notificationCenterUnavailable: return "macOS Notification Center is unavailable"
        case .cardMissing: return "QDevBot notification card identity is no longer present"
        case .cardChanged: return "QDevBot notification card identity changed before activation"
        case .dismissActionMissing: return "QDevBot notification card has no custom dismiss action"
        case .actionFailed(let error): return "Notification accessibility action failed: \(error.rawValue)"
        }
    }
}

func attribute(_ element: AXUIElement, _ name: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name, &value) == .success else { return nil }
    return value
}

func stringAttribute(_ element: AXUIElement, _ name: CFString) -> String {
    attribute(element, name) as? String ?? ""
}

func walk(_ element: AXUIElement, visit: (AXUIElement) -> Void) {
    visit(element)
    guard let children = attribute(element, kAXChildrenAttribute as CFString) as? [AXUIElement] else { return }
    for child in children { walk(child, visit: visit) }
}

func notificationRoot() throws -> AXUIElement {
    guard let application = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.notificationcenterui").first else {
        throw HelperError.notificationCenterUnavailable
    }
    return AXUIElementCreateApplication(application.processIdentifier)
}

func notificationCenterIsOpen(_ root: AXUIElement) -> Bool {
    var open = false
    walk(root) { element in
        if stringAttribute(element, kAXIdentifierAttribute as CFString) == "widget-editor-button" { open = true }
    }
    return open
}

func cards(_ root: AXUIElement) -> [(Card, AXUIElement)] {
    var result: [(Card, AXUIElement)] = []
    walk(root) { element in
        guard stringAttribute(element, kAXRoleAttribute as CFString) == "AXGroup" else { return }
        let label = stringAttribute(element, kAXDescriptionAttribute as CFString)
        let identity = stringAttribute(element, kAXIdentifierAttribute as CFString)
        guard label.contains("QDevBot"), !identity.isEmpty, identity != "AXNotificationListItems" else { return }
        result.append((Card(identity: identity, label: label), element))
    }
    return result
}

func requestedCard(_ root: AXUIElement, identity: String, label: String) throws -> AXUIElement {
    guard let match = cards(root).first(where: { $0.0.identity == identity }) else { throw HelperError.cardMissing }
    guard match.0.label == label else { throw HelperError.cardChanged }
    return match.1
}

func perform(_ action: String, on element: AXUIElement) throws {
    let result = AXUIElementPerformAction(element, action as CFString)
    if result != .success { throw HelperError.actionFailed(result) }
}

do {
    guard CommandLine.arguments.count >= 2 else { throw HelperError.invalidArguments }
    let command = CommandLine.arguments[1]
    let root = try notificationRoot()
    switch command {
    case "state":
        print("{\"open\":\(notificationCenterIsOpen(root) ? "true" : "false")}")
    case "list":
        let data = try JSONEncoder().encode(cards(root).map(\.0))
        print(String(decoding: data, as: UTF8.self))
    case "dismiss":
        guard CommandLine.arguments.count == 4 else { throw HelperError.invalidArguments }
        let element = try requestedCard(root, identity: CommandLine.arguments[2], label: CommandLine.arguments[3])
        var actionNames: CFArray?
        guard AXUIElementCopyActionNames(element, &actionNames) == .success,
              let names = actionNames as? [String],
              let dismiss = names.reversed().first(where: { !$0.hasPrefix("AX") }) else {
            throw HelperError.dismissActionMissing
        }
        try perform(dismiss, on: element)
    case "activate":
        guard CommandLine.arguments.count == 4 else { throw HelperError.invalidArguments }
        try perform(kAXPressAction as String, on: requestedCard(root, identity: CommandLine.arguments[2], label: CommandLine.arguments[3]))
    default:
        throw HelperError.invalidArguments
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
