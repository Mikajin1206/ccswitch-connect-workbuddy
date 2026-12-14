import SwiftUI
import AppKit

@main
struct WorkBuddyModelBridgeApp: App {
    @NSApplicationDelegateAdaptor(WorkBuddyModelBridgeAppDelegate.self) private var appDelegate
    @StateObject private var gateway = GatewayController()

    var body: some Scene {
        WindowGroup(id: "main") {
            ContentView(gateway: gateway)
                .frame(minWidth: 920, minHeight: 650)
                .task {
                    appDelegate.stopGateway = { gateway.stop() }
                    gateway.start()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1040, height: 720)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }

        MenuBarExtra {
            GatewayMenu(gateway: gateway)
        } label: {
            Image(systemName: "sparkles")
        }
        .menuBarExtraStyle(.menu)
    }
}

@MainActor
private final class WorkBuddyModelBridgeAppDelegate: NSObject, NSApplicationDelegate {
    var stopGateway: (() -> Void)?
    private var signalSources: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Normal quit goes through applicationWillTerminate, but a bare
        // SIGTERM/SIGINT (launchd, `kill`, Ctrl-C in a dev terminal) bypasses
        // it and used to orphan the node gateway child with the ports held.
        // Dispatch signal sources run the handler on the main queue, so
        // calling the gateway teardown from here is safe.
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in
                self?.stopGateway?()
                exit(0)
            }
            source.resume()
            signalSources.append(source)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopGateway?()
    }
}

private struct GatewayMenu: View {
    @ObservedObject var gateway: GatewayController
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Button("打开主窗口") {
            openWindow(id: "main")
        }

        switch gateway.state {
        case .running:
            Label("本地网关运行中", systemImage: "checkmark.circle.fill")
            Button("停止本地网关") { gateway.stop() }
        case .starting:
            Label("本地网关正在启动", systemImage: "hourglass")
            Button("停止本地网关") { gateway.stop() }
        case .failed(_):
            Label("本地网关启动失败", systemImage: "exclamationmark.triangle.fill")
            Button("重新启动本地网关") { gateway.start() }
        case .stopped:
            Label("本地网关已停止", systemImage: "pause.circle")
            Button("启动本地网关") { gateway.start() }
        }

        Divider()
        Button("退出 WorkBuddy Model Bridge") {
            NSApplication.shared.terminate(nil)
        }
    }
}
