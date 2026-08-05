import ApplicationServices
import Foundation

struct SnapshotNode: Codable {
    let role: String
    let subrole: String
    let identifier: String
    let name: String
    let description: String
    let enabled: Bool
}

enum HelperError: Error, CustomStringConvertible {
    case invalidArguments
    case dialogButtonMissing(String)
    case dialogButtonAmbiguous(String)
    case actionFailed(AXError)

    var description: String {
        switch self {
        case .invalidArguments: return "Invalid macOS accessibility helper arguments"
        case .dialogButtonMissing(let label): return "Native dialog button is missing: \(label)"
        case .dialogButtonAmbiguous(let label): return "Native dialog button is ambiguous: \(label)"
        case .actionFailed(let error): return "Native dialog accessibility action failed: \(error.rawValue)"
        }
    }
}

typealias DialogButton = (label: String, identifier: String, enabled: Bool, element: AXUIElement)

func attribute(_ element: AXUIElement, _ name: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name, &value) == .success else { return nil }
    return value
}

func stringAttribute(_ element: AXUIElement, _ name: CFString) -> String {
    attribute(element, name) as? String ?? ""
}

func boolAttribute(_ element: AXUIElement, _ name: CFString) -> Bool {
    attribute(element, name) as? Bool ?? false
}

func walk(
    _ element: AXUIElement,
    depth: Int,
    insideDialog: Bool,
    result: inout [SnapshotNode],
    dialogButtons: inout [DialogButton]
) {
    guard depth < 100, result.count < 20_000 else { return }
    let role = stringAttribute(element, kAXRoleAttribute as CFString)
    let subrole = stringAttribute(element, kAXSubroleAttribute as CFString)
    let name = stringAttribute(element, kAXTitleAttribute as CFString)
    let description = stringAttribute(element, kAXDescriptionAttribute as CFString)
    let isInsideDialog = insideDialog || role == "AXSheet" || subrole.contains("Dialog")
    result.append(SnapshotNode(
        role: role,
        subrole: subrole,
        identifier: stringAttribute(element, kAXIdentifierAttribute as CFString),
        name: name,
        description: description,
        enabled: boolAttribute(element, kAXEnabledAttribute as CFString)
    ))
    if isInsideDialog && role == "AXButton" {
        let label = name.isEmpty ? description : name
        if !label.isEmpty {
            dialogButtons.append((
                label,
                stringAttribute(element, kAXIdentifierAttribute as CFString),
                boolAttribute(element, kAXEnabledAttribute as CFString),
                element
            ))
        }
    }
    // A crashed out-of-process iframe can make its own AX subtree return an
    // error. Skip only that inaccessible branch and keep walking the native
    // outer Workbench tree where the safety controls live.
    guard let children = attribute(element, kAXChildrenAttribute as CFString) as? [AXUIElement] else { return }
    for child in children {
        walk(child, depth: depth + 1, insideDialog: isInsideDialog, result: &result, dialogButtons: &dialogButtons)
    }
}

func walkNativeDialogButtons(
    _ element: AXUIElement,
    depth: Int,
    insideDialog: Bool,
    dialogButtons: inout [DialogButton]
) {
    guard depth < 40 else { return }
    let role = stringAttribute(element, kAXRoleAttribute as CFString)
    if role == "AXWebArea" { return }
    let subrole = stringAttribute(element, kAXSubroleAttribute as CFString)
    let isInsideDialog = insideDialog || role == "AXSheet" || subrole.contains("Dialog")
    if isInsideDialog && role == "AXButton" {
        let name = stringAttribute(element, kAXTitleAttribute as CFString)
        let description = stringAttribute(element, kAXDescriptionAttribute as CFString)
        dialogButtons.append((
            name.isEmpty ? description : name,
            stringAttribute(element, kAXIdentifierAttribute as CFString),
            boolAttribute(element, kAXEnabledAttribute as CFString),
            element
        ))
    }
    guard let children = attribute(element, kAXChildrenAttribute as CFString) as? [AXUIElement] else { return }
    for child in children {
        walkNativeDialogButtons(child, depth: depth + 1, insideDialog: isInsideDialog, dialogButtons: &dialogButtons)
    }
}

func waitAndPressEnabledDialogButton(application: AXUIElement, identifier: String, timeoutMs: Int) throws {
    let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
    repeat {
        var dialogButtons: [DialogButton] = []
        walkNativeDialogButtons(application, depth: 0, insideDialog: false, dialogButtons: &dialogButtons)
        let matches = dialogButtons.filter { $0.identifier == identifier && $0.enabled }
        guard matches.count <= 1 else { throw HelperError.dialogButtonAmbiguous(identifier) }
        if let match = matches.first {
            let action = AXUIElementPerformAction(match.element, kAXPressAction as CFString)
            guard action == .success else { throw HelperError.actionFailed(action) }
            return
        }
        Thread.sleep(forTimeInterval: 0.05)
    } while Date() < deadline
    throw HelperError.dialogButtonMissing(identifier)
}

do {
    guard CommandLine.arguments.count >= 3,
          let rawPid = Int32(CommandLine.arguments[2]),
          rawPid > 1 else { throw HelperError.invalidArguments }
    let command = CommandLine.arguments[1]
    var nodes: [SnapshotNode] = []
    let application = AXUIElementCreateApplication(rawPid)
    var dialogButtons: [DialogButton] = []
    if command != "wait-press-enabled-dialog-button-id" {
        walk(
            application,
            depth: 0,
            insideDialog: false,
            result: &nodes,
            dialogButtons: &dialogButtons
        )
    }
    switch command {
    case "snapshot":
        let encoded = try JSONEncoder().encode(nodes)
        print(String(decoding: encoded, as: UTF8.self))
    case "dialog-buttons":
        let encoded = try JSONEncoder().encode(dialogButtons.map(\.label))
        print(String(decoding: encoded, as: UTF8.self))
    case "press-dialog-button":
        guard CommandLine.arguments.count == 4 else { throw HelperError.invalidArguments }
        let label = CommandLine.arguments[3]
        let matches = dialogButtons.filter { $0.label == label }
        guard !matches.isEmpty else { throw HelperError.dialogButtonMissing(label) }
        guard matches.count == 1 else { throw HelperError.dialogButtonAmbiguous(label) }
        let action = AXUIElementPerformAction(matches[0].element, kAXPressAction as CFString)
        guard action == .success else { throw HelperError.actionFailed(action) }
    case "wait-press-enabled-dialog-button-id":
        guard CommandLine.arguments.count == 5,
              let timeoutMs = Int(CommandLine.arguments[4]),
              timeoutMs > 0 else { throw HelperError.invalidArguments }
        try waitAndPressEnabledDialogButton(
            application: application,
            identifier: CommandLine.arguments[3],
            timeoutMs: timeoutMs
        )
    default:
        throw HelperError.invalidArguments
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
