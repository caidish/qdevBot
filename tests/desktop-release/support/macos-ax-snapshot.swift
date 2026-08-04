import ApplicationServices
import Foundation

struct SnapshotNode: Codable {
    let role: String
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
    dialogButtons: inout [(String, AXUIElement)]
) {
    guard depth < 100, result.count < 20_000 else { return }
    let role = stringAttribute(element, kAXRoleAttribute as CFString)
    let subrole = stringAttribute(element, kAXSubroleAttribute as CFString)
    let name = stringAttribute(element, kAXTitleAttribute as CFString)
    let description = stringAttribute(element, kAXDescriptionAttribute as CFString)
    let isInsideDialog = insideDialog || role == "AXSheet" || subrole.contains("Dialog")
    result.append(SnapshotNode(
        role: role,
        name: name,
        description: description,
        enabled: boolAttribute(element, kAXEnabledAttribute as CFString)
    ))
    if isInsideDialog && role == "AXButton" {
        let label = name.isEmpty ? description : name
        if !label.isEmpty { dialogButtons.append((label, element)) }
    }
    // A crashed out-of-process iframe can make its own AX subtree return an
    // error. Skip only that inaccessible branch and keep walking the native
    // outer Workbench tree where the safety controls live.
    guard let children = attribute(element, kAXChildrenAttribute as CFString) as? [AXUIElement] else { return }
    for child in children {
        walk(child, depth: depth + 1, insideDialog: isInsideDialog, result: &result, dialogButtons: &dialogButtons)
    }
}

do {
    guard CommandLine.arguments.count >= 3,
          let rawPid = Int32(CommandLine.arguments[2]),
          rawPid > 1 else { throw HelperError.invalidArguments }
    let command = CommandLine.arguments[1]
    var nodes: [SnapshotNode] = []
    var dialogButtons: [(String, AXUIElement)] = []
    walk(
        AXUIElementCreateApplication(rawPid),
        depth: 0,
        insideDialog: false,
        result: &nodes,
        dialogButtons: &dialogButtons
    )
    switch command {
    case "snapshot":
        let encoded = try JSONEncoder().encode(nodes)
        print(String(decoding: encoded, as: UTF8.self))
    case "dialog-buttons":
        let encoded = try JSONEncoder().encode(dialogButtons.map(\.0))
        print(String(decoding: encoded, as: UTF8.self))
    case "press-dialog-button":
        guard CommandLine.arguments.count == 4 else { throw HelperError.invalidArguments }
        let label = CommandLine.arguments[3]
        let matches = dialogButtons.filter { $0.0 == label }
        guard !matches.isEmpty else { throw HelperError.dialogButtonMissing(label) }
        guard matches.count == 1 else { throw HelperError.dialogButtonAmbiguous(label) }
        let action = AXUIElementPerformAction(matches[0].1, kAXPressAction as CFString)
        guard action == .success else { throw HelperError.actionFailed(action) }
    default:
        throw HelperError.invalidArguments
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
