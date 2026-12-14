// `launcher <program> [args...]`: spawns node as a child, so Screen Recording is attributed to this signed binary
// and survives Node upgrades and rebuilds

import Foundation

// MARK: - Arguments

let args = Array(CommandLine.arguments.dropFirst())
guard !args.isEmpty else {
    FileHandle.standardError.write("Usage: launcher <program> [args...]\n".data(using: .utf8)!)
    exit(64) // EX_USAGE
}

// Lets monitor.mjs name this binary in its notification
setenv("ON_AIR_SIGN_LAUNCHER", URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.path, 1)

// MARK: - Spawn

// posix_spawn, not exec: this process must stay alive as the responsible process
var pid: pid_t = 0
let argv = args.map { strdup($0) } + [nil]
let spawnResult = posix_spawn(&pid, args[0], nil, nil, argv, environ)
argv.forEach { free($0) }
guard spawnResult == 0 else {
    FileHandle.standardError.write("Failed to spawn \(args[0]): \(String(cString: strerror(spawnResult)))\n".data(using: .utf8)!)
    exit(1) // Non-zero, so launchd retries
}

// MARK: - Signals

// Forward SIGTERM and SIGINT so the monitor can turn the sign off
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN) // Handled by the dispatch source
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler { kill(pid, sig) }
    source.resume()
    signalSources.append(source)
}

// MARK: - Exit

// Exit with the child's status, so KeepAlive still tells crashes from clean stops
DispatchQueue.global().async {
    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
    let exitCode = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f) // Exit code, or 128 + signal
    exit(exitCode)
}
dispatchMain()