import SwiftUI
import AutopodClient
import AutopodUI

// MARK: - Settings sections

enum SettingsSection: Hashable {
    case connections
    case runners
    case appearance
    case profiles
    case providerAccounts
    case podsitter
    case notifications
    case logs
    case about

    var label: String {
        switch self {
        case .appearance: "Appearance"
        case .connections:   "Connections"
        case .runners:       "Runners"
        case .profiles:      "Profiles"
        case .providerAccounts: "Provider Accounts"
        case .podsitter:     "Podsitter"
        case .notifications: "Notifications"
        case .logs:          "Logs"
        case .about:         "About"
        }
    }

    var icon: String {
        switch self {
        case .appearance: "circle.lefthalf.filled"
        case .connections:   "server.rack"
        case .runners:       "laptopcomputer"
        case .profiles:      "person.crop.rectangle.stack"
        case .providerAccounts: "person.2.badge.key"
        case .podsitter:     "shield.lefthalf.filled"
        case .notifications: "bell"
        case .logs:          "text.line.last.and.arrowtriangle.forward"
        case .about:         "info.circle"
        }
    }
}

// MARK: - Settings view

/// App settings — sidebar-based layout with connections, profiles, notifications, and about.
public struct SettingsView: View {
    public let connectionManager: ConnectionManager
    public let profiles: [Profile]
    public var configurationActions: LaunchConfigurationActions?
    public let actionCatalog: [ActionCatalogItem]
    public let builtinSkills: [BuiltinSkillEntry]
    public let profileError: String?
    public var onSaveProfile: ((Profile) async throws -> Void)?
    public var onCreateProfile: ((Profile) async throws -> Void)?
    public var onAuthenticateProfile: ProfileAuthHandler?
    public var onLoadProfileEditor: ((String) async throws -> ProfileEditorResponse)?
    public var onSaveProfileWithInheritance: (
        (Profile, Set<String>, Set<String>, [String: MergeMode]) async throws -> Void
    )?
    public var onCreateProfileWithInheritance: (
        (Profile, Set<String>, [String: MergeMode]) async throws -> Void
    )?
    public var onDeleteProfile: ((String) async throws -> Void)?
    public var onReloadProfiles: (() async -> Void)?
    @Binding public var deepLinkedProfileName: String?
    @Binding public var isPresented: Bool
    public var embedded: Bool
    @AppStorage("autopod.desktop.redesign") private var redesign = DesktopIdentity.isPreview
    @Environment(\.desktopOpenConfiguration) private var openConfiguration

    public init(connectionManager: ConnectionManager, profiles: [Profile],
                configurationActions: LaunchConfigurationActions? = nil,
                actionCatalog: [ActionCatalogItem] = [],
                builtinSkills: [BuiltinSkillEntry] = [],
                profileError: String? = nil,
                onSaveProfile: ((Profile) async throws -> Void)? = nil, onCreateProfile: ((Profile) async throws -> Void)? = nil,
                onAuthenticateProfile: ProfileAuthHandler? = nil,
                onLoadProfileEditor: ((String) async throws -> ProfileEditorResponse)? = nil,
                onSaveProfileWithInheritance: (
                    (Profile, Set<String>, Set<String>, [String: MergeMode]) async throws -> Void
                )? = nil,
                onCreateProfileWithInheritance: (
                    (Profile, Set<String>, [String: MergeMode]) async throws -> Void
                )? = nil,
                onDeleteProfile: ((String) async throws -> Void)? = nil,
                onReloadProfiles: (() async -> Void)? = nil,
                deepLinkedProfileName: Binding<String?> = .constant(nil),
        isPresented: Binding<Bool>, embedded: Bool = false, initialRoute: DesktopSettingsRoute = .appearance
    ) {
        self.connectionManager = connectionManager
        self.profiles = profiles
        self.configurationActions = configurationActions
        self.actionCatalog = actionCatalog
        self.builtinSkills = builtinSkills
        self.profileError = profileError
        self.onSaveProfile = onSaveProfile
        self.onCreateProfile = onCreateProfile
        self.onAuthenticateProfile = onAuthenticateProfile
        self.onLoadProfileEditor = onLoadProfileEditor
        self.onSaveProfileWithInheritance = onSaveProfileWithInheritance
        self.onCreateProfileWithInheritance = onCreateProfileWithInheritance
        self.onDeleteProfile = onDeleteProfile
        self.onReloadProfiles = onReloadProfiles
        self._deepLinkedProfileName = deepLinkedProfileName
        self._isPresented = isPresented
        self.embedded = embedded
        let section: SettingsSection =
            switch initialRoute {
            case .appearance: .appearance
            case .connections: .connections
            case .providerAccounts: .providerAccounts
            case .podsitter: .podsitter
            case .notifications: .notifications
            case .logs: .logs
            case .about: .about
            }
        self._selectedSection = State(initialValue: embedded ? section : .profiles)
    }

    @State private var selectedSection: SettingsSection = .profiles
    @State private var configurationKind: ConfigurationKind = .profile
    @State private var daemonHealth: DaemonHealthSnapshot?
    @State private var healthError: String?
    @State private var showAddConnection = false
    @State private var switchingConnectionId: UUID?
    @State private var connectionError: String?
    @State private var isRecoveringProfileAuth = false

    public var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack {
                Text("Settings")
                    .font(.headline)
                Spacer()
                if !embedded {
                    Button {
                        isPresented = false
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.tertiary)
                            .font(.title3)
                }
                    .buttonStyle(.borderless)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 20)
            .padding(.bottom, 12)

            Divider()

            // Sidebar + Content
            HStack(spacing: 0) {
                settingsSidebar
                Divider()
                settingsContent
            }
        }
        .frame(width: embedded ? nil : 1040, height: embedded ? nil : 720)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .tint(redesign ? DesktopTheme.accent : .accentColor)
        .background(redesign ? DesktopTheme.canvas : Color(nsColor: .windowBackgroundColor))
        .onAppear {
            if deepLinkedProfileName != nil {
                selectedSection = .profiles
            } else if redesign && !embedded {
                selectedSection = .appearance
            }
        }
        .onChange(of: deepLinkedProfileName) { _, name in
            if name != nil {
                selectedSection = .profiles
            }
        }
        .sheet(isPresented: $showAddConnection) {
            SetupSheet(isPresented: $showAddConnection, connectionManager: connectionManager)
        }
        .environment(\.desktopRedesign, redesign)
    }

    // MARK: - Sidebar

    private var settingsSidebar: some View {
        VStack(alignment: .leading, spacing: 2) {
            if redesign {
                settingsHeading("This Mac")
                ForEach([SettingsSection.appearance, .connections, .notifications, .logs], id: \.self) {
                    sidebarRow($0)
                }
                settingsHeading("Selected daemon").padding(.top, 16)
                ForEach([SettingsSection.providerAccounts, .podsitter], id: \.self) { sidebarRow($0) }
                if !embedded { sidebarRow(.profiles) }
                settingsHeading("Information").padding(.top, 16)
                sidebarRow(.about)
            } else {
                ForEach(
                    [
                        SettingsSection.appearance, .connections, .profiles, .providerAccounts, .podsitter,
                        .notifications, .logs,
                    ], id: \.self
                ) { sidebarRow($0) }
                Spacer()
                sidebarRow(.about)
            }
            if configurationActions?.namedRunnerFixtures != nil { sidebarRow(.runners) }
            Spacer(minLength: 0)
        }
        .padding(redesign ? 16 : 10)
        .frame(width: redesign ? 218 : 160)
        .background(redesign ? DesktopTheme.sidebar : Color(nsColor: .controlBackgroundColor).opacity(0.5))
    }

    private func settingsHeading(_ title: String) -> some View {
        Text(title.uppercased()).font(.system(size: 9, weight: .medium))
            .tracking(1.2).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.vertical, 8)
    }

    private func sidebarRow(_ section: SettingsSection) -> some View {
        Button {
            withAnimation(.easeOut(duration: 0.15)) {
                selectedSection = section
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: section.icon)
                    .font(.system(size: 12))
                    .frame(width: 18)
                    .foregroundStyle(
                        redesign ? DesktopTheme.accent : (selectedSection == section ? .white : .blue))
                Text(section.label)
                    .font(.system(.callout))
                    .foregroundStyle(
                        redesign
                            ? (selectedSection == section ? DesktopTheme.accent : .primary)
                            : (selectedSection == section ? .white : .primary))
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(
                        selectedSection == section
                            ? (redesign ? DesktopTheme.selection : Color.accentColor) : .clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Content

    @ViewBuilder
    private var settingsContent: some View {
        switch selectedSection {
        case .appearance: DesktopAppearanceSettings()
        case .connections:   connectionsContent
        case .runners:
            if let fixtures = configurationActions?.namedRunnerFixtures {
                Form {
                    Section("Runners · Sample data") {
                        ForEach(fixtures.runners) { runner in
                            VStack(alignment: .leading, spacing: 5) {
                                Text(fixtures.label(for: runner.id)).font(.headline)
                                Text("\(runner.availability.rawValue.capitalized) · \(runner.compatibility.rawValue.capitalized)")
                                if let reason = fixtures.blockedReason(for: runner.id) {
                                    Text(reason).foregroundStyle(.secondary)
                                }
                            }
                        }
                        Button("Rename sample MacBook") { fixtures.renameSampleRunner() }
                    }
                }.formStyle(.grouped)
            }
        case .profiles:      profilesContent
        case .providerAccounts:
            ProviderAccountsSettingsView(
                api: connectionManager.api,
                profiles: configurationActions == nil ? profiles : [],
                onProfilesChanged: onReloadProfiles,
                onConfigurePresets: configurationActions == nil ? nil : {
                        if embedded, let openConfiguration {
                            openConfiguration(.ai)
                        } else {
                            configurationKind = .ai; selectedSection = .profiles
                        }
                    }
            )
        case .podsitter:
            if let api = connectionManager.api {
                PodsitterSettingsView(
                    api: api,
                    profileNames: profiles.map(\.name).sorted(),
                    openProviderAccounts: { selectedSection = .providerAccounts }
                )
            } else {
                ContentUnavailableView(
                    "Connect to a daemon",
                    systemImage: "server.rack",
                    description: Text("Podsitter is configured and operated by the daemon.")
                )
            }
        case .notifications: notificationsContent
        case .logs:          logsContent
        case .about:         aboutContent
        }
    }

    // MARK: - Connections

    private var connectionsContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Connections")
                    .font(.title3.weight(.semibold))
                Spacer()
                Button {
                    connectionError = nil
                    showAddConnection = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                }
                .buttonStyle(.borderless)
                .help("Add daemon connection")
            }
            ConfigurationContextHelp(topicID: "app.sections.connections")

            let connections = ConnectionStore.loadAll()

            if let connectionError {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.yellow)
                    Text(connectionError)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    Spacer()
                }
                .padding(8)
                .background(Color.red.opacity(0.08))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            if connections.isEmpty {
                Spacer()
                Text("No saved connections")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .frame(maxWidth: .infinity, alignment: .center)
                Spacer()
            } else {
                ScrollView {
                    VStack(spacing: 8) {
                        ForEach(connections) { conn in
                            let isCurrent = connectionManager.connection?.id == conn.id

                            HStack {
                                if isCurrent {
                                    connectionSummary(conn)
                                } else {
                                    Button {
                                        switchConnectionIfNeeded(conn)
                                    } label: {
                                        connectionSummary(conn)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(switchingConnectionId != nil)
                                    .help("Connect to \(conn.name)")
                                }

                                connectionStatusOrAction(for: conn, isCurrent: isCurrent)

                                Button {
                                    connectionError = nil
                                    connectionManager.removeConnection(conn.id)
                                } label: {
                                    Image(systemName: "trash")
                                        .foregroundStyle(.red.opacity(0.6))
                                }
                                .buttonStyle(.borderless)
                            }
                            .padding(10)
                            .background(
                                (redesign ? DesktopTheme.surface : Color(nsColor: .controlBackgroundColor))
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }
                Spacer()
            }
        }
        .padding(20)
    }

    private func connectionSummary(_ conn: DaemonConnection) -> some View {
        HStack(spacing: 12) {
            Circle()
                .fill(
                    connectionManager.connection?.id == conn.id && connectionManager.isConnected
                        ? .green : .secondary
                )
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text(conn.name)
                    .font(.callout.weight(.medium))
                    .foregroundStyle(.primary)
                Text(conn.label)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
            Spacer()
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private func connectionStatusOrAction(for conn: DaemonConnection, isCurrent: Bool) -> some View {
        if isCurrent {
            Label("Active", systemImage: "checkmark.circle.fill")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(connectionManager.isConnected ? .green : .secondary)
                .frame(width: 92, alignment: .trailing)
        } else {
            Button {
                switchConnectionIfNeeded(conn)
            } label: {
                if switchingConnectionId == conn.id {
                    HStack(spacing: 5) {
                        ProgressView()
                            .scaleEffect(0.55)
                            .frame(width: 12, height: 12)
                        Text("Connecting")
                    }
                } else {
                    Label("Connect", systemImage: "arrow.right.circle")
                }
            }
            .font(.caption.weight(.medium))
            .buttonStyle(.borderless)
            .disabled(switchingConnectionId != nil)
            .frame(width: 92, alignment: .trailing)
            .help("Connect to \(conn.name)")
        }
    }

    private func switchConnectionIfNeeded(_ connection: DaemonConnection) {
        guard switchingConnectionId == nil,
              connectionManager.connection?.id != connection.id else {
            return
        }
        Task { await connect(to: connection) }
    }

    private func connect(to connection: DaemonConnection) async {
        switchingConnectionId = connection.id
        connectionError = nil
        do {
            try await connectionManager.connect(to: connection.id)
        } catch {
            connectionError = error.localizedDescription
        }
        switchingConnectionId = nil
    }

    // MARK: - Profiles

    @ViewBuilder private var profilesContent: some View {
        if let configurationActions {
            ConfigurationLibraryView(actions: configurationActions, initialKind: configurationKind)
        }
        else { legacyProfilesContent }
    }

    private var legacyProfilesContent: some View {
        VStack(spacing: 0) {
            if let profileError {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.yellow)
                    if connectionManager.isRecoveringAuthentication || isRecoveringProfileAuth {
                        ProgressView()
                            .scaleEffect(0.55)
                            .frame(width: 14, height: 14)
                        Text("Refreshing sign-in…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Text(profileError)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if isUnauthorizedMessage(profileError)
                        && !connectionManager.isRecoveringAuthentication
                        && !isRecoveringProfileAuth {
                        Button("Sign in") {
                            Task { await recoverProfileAuthentication() }
                        }
                        .buttonStyle(.borderless)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(Color.red.opacity(0.08))
            }
            ProfileListView(profiles: profiles, actionCatalog: actionCatalog,
                           builtinSkills: builtinSkills,
                           onSave: onSaveProfile, onCreate: onCreateProfile,
                           onAuthenticate: onAuthenticateProfile,
                           onLoadProviderAccounts: { provider in
                               guard let api = connectionManager.api else { return [] }
                               return try await api.listProviderAccounts(provider: provider)
                           },
                           onLoadProviderCatalog: {
                               guard let api = connectionManager.api else {
                                   throw DaemonError.networkError("Not connected to daemon")
                               }
                               return try await api.fetchModelProviderCatalog()
                           },
                           onLoadDaemonGitHubAuthStatus: {
                               guard let api = connectionManager.api else {
                                   throw DaemonError.networkError("Not connected to daemon")
                               }
                               return try await api.getDaemonGitHubAuthStatus()
                           },
                           onLoadEditor: onLoadProfileEditor,
                           onSaveWithInheritance: onSaveProfileWithInheritance,
                           onCreateWithInheritance: onCreateProfileWithInheritance,
                           onDelete: onDeleteProfile,
                           profileToOpen: $deepLinkedProfileName)
        }
    }

    private func recoverProfileAuthentication() async {
        isRecoveringProfileAuth = true
        let recovered = await connectionManager.recoverAuthentication()
        if recovered {
            await onReloadProfiles?()
        }
        isRecoveringProfileAuth = false
    }

    private func isUnauthorizedMessage(_ message: String?) -> Bool {
        guard let message else { return false }
        let lowercased = message.lowercased()
        return lowercased.contains("unauthorized")
            || lowercased.contains("invalid authorization token")
            || lowercased.contains("token expired")
            || lowercased.contains("sign in")
    }

    // MARK: - Notifications

    @AppStorage("notify.escalation") private var notifyEscalation = true
    @AppStorage("notify.validation") private var notifyValidation = true
    @AppStorage("notify.failure") private var notifyFailure = true
    @AppStorage("notify.completion") private var notifyCompletion = true

    private var notificationsContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Notifications")
                .font(.title3.weight(.semibold))
            ConfigurationContextHelp(topicID: "app.sections.notifications")

            VStack(alignment: .leading, spacing: 10) {
                Toggle("Escalation (agent needs input)", isOn: $notifyEscalation)
                Toggle("Validation complete", isOn: $notifyValidation)
                Toggle("Pod failed", isOn: $notifyFailure)
                Toggle("Pod complete", isOn: $notifyCompletion)
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill((redesign ? DesktopTheme.surface : Color(nsColor: .controlBackgroundColor)))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 0.5)
            )

            Spacer()

            Text("Notifications require macOS permission in System Settings.")
                .font(.caption)
                .foregroundStyle(.tertiary)
        }
        .padding(20)
    }

    // MARK: - Logs

    @AppStorage("logs.showReasoning") private var showReasoning = false

    private var logsContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Logs")
                .font(.title3.weight(.semibold))
            ConfigurationContextHelp(topicID: "app.sections.logs")

            VStack(alignment: .leading, spacing: 8) {
                Toggle("Show reasoning / thinking events", isOn: $showReasoning)
                Text("Agents emit step-by-step reasoning that's hidden by default. Turn on to see it in the log viewer.")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill((redesign ? DesktopTheme.surface : Color(nsColor: .controlBackgroundColor)))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 0.5)
            )

            Spacer()
        }
        .padding(20)
    }

    // MARK: - About

    private var aboutContent: some View {
        VStack(spacing: 12) {
            ConfigurationContextHelp(topicID: "app.sections.about")
            Spacer()
            Image(systemName: "server.rack")
                .font(.system(size: 36))
                .foregroundStyle(.blue)
            Text("Autopod Desktop")
                .font(.title3.weight(.semibold))
            Text(daemonHealth?.releaseSummary ?? "Release identity unavailable")
                .font(.caption.monospaced()).textSelection(.enabled)
            Text(daemonHealth?.backupSummary ?? "Backup freshness unverified")
                .font(.caption).textSelection(.enabled)
            if let healthError { Text(healthError).font(.caption).foregroundStyle(.red) }
            Button("Refresh daemon health") { Task { await refreshDaemonHealth() } }
                .disabled(connectionManager.api == nil)
            Text("Native macOS client for orchestrating Autopod pods.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Spacer()
        }
        .frame(maxWidth: .infinity)
        .padding(20)
        .task(id: connectionManager.connection?.id) { await refreshDaemonHealth() }
    }

    @MainActor private func refreshDaemonHealth() async {
        daemonHealth = nil
        healthError = nil
        guard let api = connectionManager.api else { return }
        do { daemonHealth = try await api.healthSnapshot() }
        catch { healthError = "Daemon health unavailable: \(error.localizedDescription)" }
    }
}
