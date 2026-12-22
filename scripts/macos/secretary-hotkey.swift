import Foundation
import Carbon
import AppKit

// Lightweight macOS global Cmd+J hotkey daemon for Aexus Code Secretary.
// Runs via LaunchAgent so Cmd+J works even when Aexus Code is closed.
// - If Aexus Code is running: signals ~/.local/state/aexus-code/secretary-hotkey.sock (<1ms).
// - If Aexus Code is closed: launches Aexus Code directly in --secretary-popup mode.

private let stateDir = (NSHomeDirectory() as NSString).appendingPathComponent(".local/state/aexus-code")
private let socketPath = (stateDir as NSString).appendingPathComponent("secretary-hotkey.sock")
private let appExecutable = "/Applications/Aexus Code.app/Contents/MacOS/Aexus Code"

private func signalRunningApp() -> Bool {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    defer { close(fd) }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(socketPath.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { return false }
    withUnsafeMutablePointer(to: &addr.sun_path.0) { ptr in
        for (i, b) in bytes.enumerated() {
            ptr[i] = Int8(bitPattern: b)
        }
        ptr[bytes.count] = 0
    }

    let len = socklen_t(MemoryLayout<sockaddr_un>.size)
    let connected = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            connect(fd, sockPtr, len)
        }
    }
    guard connected == 0 else { return false }

    let msg = "toggle\n"
    _ = msg.withCString { cstr in
        write(fd, cstr, strlen(cstr))
    }
    return true
}

private func launchSecretaryPopup() {
    guard FileManager.default.isExecutableFile(atPath: appExecutable) else { return }
    let task = Process()
    task.executableURL = URL(fileURLWithPath: appExecutable)
    task.arguments = ["--secretary-popup"]
    task.standardOutput = FileHandle.nullDevice
    task.standardError = FileHandle.nullDevice
    try? task.run()
}

private func triggerSecretary() {
    if !signalRunningApp() {
        launchSecretaryPopup()
    }
}

private var hotKeyRef: EventHotKeyRef?

private func installHotKey() -> OSStatus {
    var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetApplicationEventTarget(), { (_, _, _) -> OSStatus in
        triggerSecretary()
        return noErr
    }, 1, &eventType, nil, nil)

    let hotKeyID = EventHotKeyID(signature: OSType(0x41585343), id: 1) // 'AXSC'
    return RegisterEventHotKey(
        UInt32(kVK_ANSI_J),
        UInt32(cmdKey),
        hotKeyID,
        GetApplicationEventTarget(),
        0,
        &hotKeyRef
    )
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let status = installHotKey()
if status != noErr {
    fputs("AexusSecretaryHotkey: RegisterEventHotKey(Cmd+J) returned status \(status)\n", stderr)
    exit(1)
}
app.run()
