import SwiftUI
import AppKit
import Security
import AutopodUI
import AutopodClient
import AutopodDesktop

/// Xcode app target entry point — has real bundle ID, entitlements, and Edit menu.
@main
struct AutopodXcodeApp: App {
  @NSApplicationDelegateAdaptor(AutopodAppDelegate.self) private var appDelegate

  @State private var connectionManager = ConnectionManager()
  @State private var podStore = PodStore()
  @State private var managedPodStore = ManagedPodStore()
  @State private var profileStore = ProfileStore()
  @State private var memoryStore = MemoryStore()
  @State private var scheduledJobStore = ScheduledJobStore()
  @State private var actionHandler: ActionHandler?
  @State private var eventStream: EventStream?
  @State private var terminalManager: TerminalManager?
  @State private var showSetup = false
  @State private var designFixtures = DesktopIdentity.usesDesignFixtures
  @State private var staging = AutopodXcodeApp.privateStaging()
  @State private var wiringGate = DesktopConnectionWiringGate()

  private var activeConnectionIdentity: DesktopConnectionIdentity? {
    DesktopConnectionIdentity(isConnected: connectionManager.isConnected,
      connectionID: connectionManager.connection?.id, api: connectionManager.api,
      recoveryActorScope: connectionManager.recoveryActorScope)
  }

  var body: some Scene {
    Window(DesktopIdentity.displayName, id: "main") {
      if DesktopIdentity.isPreview && Self.realPreviewRequested && staging == nil {
        ContentUnavailableView("Local VM preview unavailable", systemImage: "exclamationmark.triangle",
          description: Text("Reopen the signed fixture preview with the local VM launcher."))
      } else if designFixtures {
        DesktopDesignPreview(onConnect: { designFixtures = false }, staging: staging)
      } else {
      AppRootView(
        connectionManager: connectionManager,
        podStore: podStore,
        managedPodStore: managedPodStore,
        profileStore: profileStore,
        memoryStore: memoryStore,
        scheduledJobStore: scheduledJobStore,
        actionHandler: actionHandler,
        eventStream: eventStream,
        terminalManager: terminalManager,
        showSetup: $showSetup,
        onConnectionRecovered: { wireUpConnection(forceNewGeneration: true) }
      )
      .environment(\.controlActiveState, .key)
      .background(MainWindowPresenter())
      .onOpenURL { connectionManager.handleDeepLink($0) }
      .onAppear {
        if connectionManager.connection == nil {
          showSetup = true
        }
        // Handle race: connection may already be established before onChange is registered
        if connectionManager.isConnected {
          wireUpConnection()
        }
        Task {
          await NotificationService.shared.requestPermission()
          NotificationService.shared.registerCategories()
        }
      }
      .onChange(of: activeConnectionIdentity) { _, identity in
        if identity != nil {
          wireUpConnection()
        } else {
          eventStream?.disconnect()
          eventStream = nil
          podStore.disconnect()
          wiringGate.disconnect()
        }
      }
      }
    }
    .windowStyle(.titleBar)
    .defaultSize(width: DesktopIdentity.isPreview ? 1680 : 1200, height: DesktopIdentity.isPreview ? 1000 : 700)
    .defaultLaunchBehavior(.presented)
    // Window's min size tracks the content's current min size — lets the user
    // shrink the window back down if a transient view (e.g. a warning banner)
    // briefly raised the content's intrinsic minimum.
    .windowResizability(.contentMinSize)
    .commands {
      TextEditingCommands()
    }

    MenuBarExtra {
      MenuBarView(
        pods: designFixtures ? [] : podStore.pods,
        actions: designFixtures ? .preview : actionHandler?.actions ?? .preview
      )
    } label: {
      let count = podStore.attentionSessions.count
      Image(systemName: count > 0 ? "\(min(count, 50)).circle.fill" : "circle")
        .background(MainWindowOpenTrigger())
    }
    .menuBarExtraStyle(.window)
  }

  private static var realPreviewRequested: Bool {
    ProcessInfo.processInfo.arguments.contains("--private-staging-real")
  }

  @MainActor private static func privateStaging() -> NamedRunnerStagingStore? {
    let prefix = "--private-staging-socket="
    let flags = ProcessInfo.processInfo.arguments.filter { $0.hasPrefix(prefix) }
    guard !flags.isEmpty, DesktopIdentity.isPreview,
          Bundle.main.bundleIdentifier == "com.autopod.desktop.preview",
          Bundle.main.object(forInfoDictionaryKey: "AutopodDesignFixtures") as? String == "YES"
    else { return nil }
    var code: SecCode?
    let options = SecCSFlags(rawValue: 0)
    guard SecCodeCopySelf(options, &code) == errSecSuccess, let code,
          SecCodeCheckValidity(code, options, nil) == errSecSuccess else { return nil }
    let path = flags.count == 1 ? String(flags[0].dropFirst(prefix.count)) : ""
    return NamedRunnerStagingStore(adapter: NamedRunnerStagingAdapter(socketPath: path, real: realPreviewRequested))
  }

  /// Configure stores and start streaming once the daemon connection is live.
  private func wireUpConnection(forceNewGeneration: Bool = false) {
    guard let identity = activeConnectionIdentity,
          let api = connectionManager.api,
          let conn = connectionManager.connection,
          wiringGate.admit(identity, force: forceNewGeneration) else { return }

    eventStream?.disconnect()
    podStore.configure(api: api, connectionID: conn.id)
    managedPodStore.configure(api: api)
    profileStore.configure(api: api)
    memoryStore.configure(api: api)
    scheduledJobStore.configure(api: api)
    actionHandler = ActionHandler(api: api, podStore: podStore, profileStore: profileStore,
      recoveryActorScope: connectionManager.recoveryActorScope,
      currentRecoveryActor: { [weak connectionManager] in connectionManager?.recoveryActorScope })

    let connToken = connectionManager.activeToken ?? ""
    let tokenProvider = connectionManager.makeAccessTokenProvider()
    terminalManager = TerminalManager(
      baseURL: conn.url,
      token: connToken,
      tokenProvider: tokenProvider
    )

    let stream = EventStream(
      podStore: podStore,
      memoryStore: memoryStore,
      scheduledJobStore: scheduledJobStore
    )
    stream.connect(baseURL: conn.url, token: connToken, api: api, tokenProvider: tokenProvider)
    eventStream = stream

    // Reload historical events for the currently selected pod — the EventStream was just
    // replaced, so its sessionEvents buffer is empty and the .task(id: selectedSessionId)
    // in AppRootView won't re-fire (selectedSessionId didn't change).
    if let selectedId = podStore.selectedSessionId {
      stream.loadHistoricalEvents(podId: selectedId, api: api)
    }

    // Wire notification service for catchup actions
    NotificationService.shared.scheduledJobStore = scheduledJobStore

    Task {
      await podStore.loadSessions()
      await scheduledJobStore.load()
    }
  }
}

final class AutopodAppDelegate: NSObject, NSApplicationDelegate {
  func applicationDidFinishLaunching(_ notification: Notification) {
    Task { @MainActor in
      NSApp.setActivationPolicy(.regular)
      presentMainWindow()
    }
  }

  func applicationShouldHandleReopen(
    _ sender: NSApplication,
    hasVisibleWindows flag: Bool
  ) -> Bool {
    Task { @MainActor in
      presentMainWindow()
    }
    return true
  }

  @MainActor
  private func presentMainWindow() {
    NSApp.activate(ignoringOtherApps: true)

    let visibleWindows = NSApp.windows.filter { window in
      window.isVisible && !window.isMiniaturized && window.canBecomeMain
    }
    if visibleWindows.isEmpty {
      NotificationCenter.default.post(name: .autopodShowMainWindow, object: nil)
      NSApp.sendAction(#selector(NSResponder.newWindowForTab(_:)), to: nil, from: nil)
    }

    for window in NSApp.windows where window.canBecomeMain {
      window.makeKeyAndOrderFront(nil)
    }
  }
}
