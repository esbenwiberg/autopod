import Foundation
import AutopodClient

// MARK: - Profile (mirrors packages/shared/src/types/profile.ts)

public enum PatExpiryStatus: Sendable, Equatable {
    case none
    case invalid
    case ok(daysRemaining: Int)
    case soon(daysRemaining: Int)
    case expired(daysOverdue: Int)

    public var isWarning: Bool {
        if case .soon = self { return true }
        return false
    }

    public var isExpired: Bool {
        if case .expired = self { return true }
        return false
    }
}

public struct Profile: Identifiable, Sendable {
    public var id: String { name }
    public var name: String
    public var repoUrl: String
    public var defaultBranch: String
    public var template: StackTemplate
    public var buildCommand: String
    public var startCommand: String
    public var buildWorkDir: String?
    public var testCommand: String?
    public var validationSetupCommand: String?
    /// Extra env vars merged into validation phase execs (build/test/lint/sast).
    /// Common use: `NODE_OPTIONS=--max-old-space-size=4096` for memory-heavy
    /// production bundles. Does not affect the agent's runtime env.
    public var buildEnv: [String: String]
    public var lintCommand: String?
    public var lintTimeout: Int?
    public var sastCommand: String?
    public var sastTimeout: Int?
    /// Override for the merge poller's interval, in seconds. Nil = daemon default (60s).
    public var mergePollIntervalSec: Int?
    public var healthPath: String
    public var healthTimeout: Int
    public var buildTimeout: Int
    public var testTimeout: Int
    public var maxValidationAttempts: Int
    public var defaultModel: String
    public var reviewerModel: String
    /// Nil on a raw derived profile means inherit.
    public var reasoningEffort: ReasoningEffort?
    public var defaultRuntime: RuntimeType
    public var executionTarget: ExecutionTarget
    public var modelProvider: ModelProvider
    public var providerAccountId: String?
    /// Nil inherits provider-account defaults; non-nil replaces them, including an empty target list.
    public var providerFailover: ProviderFailoverPolicyResponse?
    /// Read-only effective policy/source from newer daemon responses.
    public var providerFailoverResolution: ResolvedProviderFailoverPolicyResponse?
    public var prProvider: PRProvider
    public var customInstructions: String?
    public var agentDonePrompt: String?
    public var containerMemoryGb: Double?
    public var branchPrefix: String
    public var hasWebUi: Bool

    // Token budget
    public var tokenBudget: Int?
    public var tokenBudgetPolicy: TokenBudgetPolicy
    public var tokenBudgetWarnAt: Double
    public var maxBudgetExtensions: Int?

    // Issue watcher
    public var issueWatcherEnabled: Bool
    public var issueWatcherLabelPrefix: String

    // Credentials — `hasXxxPat` reflects API state; `xxxPat` holds new values being set
    public var hasGithubPat: Bool
    public var hasRegistryPat: Bool
    public var githubPat: String?
    public var openrouterApiKey: String?
    public var registryPat: String?
    public var githubPatExpiresAt: String?
    public var registryPatExpiresAt: String?

    // Network policy
    public var networkEnabled: Bool
    public var networkMode: NetworkPolicyMode
    public var allowedHosts: [String]
    public var allowPackageManagers: Bool

    // Private registries
    public var privateRegistries: [PrivateRegistry]

    // Smoke pages
    public var smokePages: [SmokePage]

    // Injected items
    public var mcpServers: [InjectedMcpServer]
    public var claudeMdSections: [InjectedClaudeMdSection]
    public var skills: [InjectedSkill]

    // Escalation
    public var escalationAskHuman: Bool
    public var escalationAskAiEnabled: Bool
    public var escalationAskAiModel: String
    public var escalationAskAiMaxCalls: Int
    public var escalationAdvisorEnabled: Bool
    public var escalationAutoPauseAfter: Int
    public var escalationHumanResponseTimeout: Int

    // Pod config (orthogonal axes) + back-compat single-enum legacy output mode
    public var pod: PodConfig
    public var extendsProfile: String?
    /// Profile to use when spawning worker pods from a workspace using this profile
    public var workerProfile: String?

    // Warm image (read-only, set by daemon)
    public var warmImageTag: String?
    public var warmImageBuiltAt: String?

    // Action policy
    public var actionPolicyEnabled: Bool
    public var actionEnabledGroups: Set<ActionGroup>
    public var actionEnabledActions: Set<String>
    public var actionOverrides: [ActionOverride]
    public var actionSanitizationPreset: SanitizationPreset
    public var actionSanitizationAllowedDomains: [String]
    public var actionQuarantineEnabled: Bool
    public var actionQuarantineThreshold: Double
    public var actionQuarantineBlockThreshold: Double
    public var actionQuarantineOnBlock: QuarantineOnBlock

    // PIM activations (security allowlist for Azure PIM actions)
    public var pimActivations: [PimActivationEntry]

    // Sandbox / sidecars
    /// Gate for privileged sidecars (currently Dagger engine). When true, this
    /// profile is allowed to spawn sidecars that run privileged. Only internal
    /// repos with reviewed PRs should set this.
    public var trustedSource: Bool
    /// Opaque sidecar config preserved on round-trip. Editor UI covers only
    /// the trustedSource toggle + testPipeline in v1; sidecars.dagger is still
    /// edited via CLI / direct profile JSON.
    public var sidecars: SidecarsSnapshot?

    // Test pipeline (ADO)
    public var testPipeline: TestPipelineConfig?

    // Security scan policy (repo content scan at provisioning + push)
    public var securityScan: SecurityScanPolicy?

    // Code intelligence (LSP-backed tools injected as stdio MCP servers)
    public var codeIntelligenceSerena: Bool
    public var codeIntelligenceRoslynCodeLens: Bool

    // Deployment (env-var injection + script allowlist for run_deploy_script)
    public var deploymentEnabled: Bool
    /// Values prefixed `$DAEMON:<VAR>` are resolved from the daemon's process.env
    /// at execution time and never written into the container's persistent env.
    /// Plain string values are stored as-is — use for non-secret targeting config.
    public var deploymentEnv: [String: String]
    /// Optional glob allowlist (relative to /workspace). Empty = any script.
    public var deploymentAllowedScripts: [String]

    // Provider credentials (read-only indicator)
    public var providerCredentialsType: String?

    /// Backward-compat legacy output mode derived from `pod`.
    public var outputMode: OutputMode {
        get { pod.legacyOutputMode }
        set { pod = PodConfig.fromLegacy(newValue.rawValue) }
    }

    // Convenience counts (for badges / list views)
    public var mcpServerCount: Int { mcpServers.count }
    public var claudeMdSectionCount: Int { claudeMdSections.count }
    public var skillCount: Int { skills.count }
    public var githubPatExpiryStatus: PatExpiryStatus { Self.patExpiryStatus(githubPatExpiresAt) }
    public var registryPatExpiryStatus: PatExpiryStatus { Self.patExpiryStatus(registryPatExpiresAt) }

    public var worstConfiguredPatExpiryStatus: PatExpiryStatus? {
        var statuses: [PatExpiryStatus] = []
        if hasRegistryPat { statuses.append(registryPatExpiryStatus) }
        if let expired = statuses.first(where: \.isExpired) { return expired }
        if let warning = statuses.first(where: \.isWarning) { return warning }
        return statuses.first
    }

    public var version: Int
    public var createdAt: Date
    public var updatedAt: Date

    public init(
        name: String, repoUrl: String, defaultBranch: String = "main",
        template: StackTemplate = .node24,
        buildCommand: String = "npm run build", startCommand: String = "npm start",
        buildWorkDir: String? = nil,
        testCommand: String? = nil,
        validationSetupCommand: String? = nil,
        buildEnv: [String: String] = [:],
        lintCommand: String? = nil, lintTimeout: Int? = nil,
        sastCommand: String? = nil, sastTimeout: Int? = nil,
        mergePollIntervalSec: Int? = nil,
        healthPath: String = "/", healthTimeout: Int = 120,
        buildTimeout: Int = 300, testTimeout: Int = 600,
        maxValidationAttempts: Int = 3,
        defaultModel: String = "claude-opus-5-5", reviewerModel: String = "claude-sonnet-5-5",
        reasoningEffort: ReasoningEffort? = .auto,
        defaultRuntime: RuntimeType = .claude,
        executionTarget: ExecutionTarget = .local,
        modelProvider: ModelProvider = .anthropic,
        providerAccountId: String? = nil,
        providerFailover: ProviderFailoverPolicyResponse? = nil,
        providerFailoverResolution: ResolvedProviderFailoverPolicyResponse? = nil,
        prProvider: PRProvider = .github,
        customInstructions: String? = nil, agentDonePrompt: String? = nil,
        containerMemoryGb: Double? = nil,
        branchPrefix: String = "autopod/", hasWebUi: Bool = true,
        tokenBudget: Int? = nil, tokenBudgetPolicy: TokenBudgetPolicy = .soft,
        tokenBudgetWarnAt: Double = 0.8, maxBudgetExtensions: Int? = nil,
        issueWatcherEnabled: Bool = false, issueWatcherLabelPrefix: String = "autopod",
        hasGithubPat: Bool = false, hasRegistryPat: Bool = false,
        githubPat: String? = nil, registryPat: String? = nil,
        openrouterApiKey: String? = nil,
        githubPatExpiresAt: String? = nil,
        registryPatExpiresAt: String? = nil,
        networkEnabled: Bool = false, networkMode: NetworkPolicyMode = .restricted,
        allowedHosts: [String] = [], allowPackageManagers: Bool = false,
        privateRegistries: [PrivateRegistry] = [], smokePages: [SmokePage] = [],
        mcpServers: [InjectedMcpServer] = [],
        claudeMdSections: [InjectedClaudeMdSection] = [],
        skills: [InjectedSkill] = [],
        escalationAskHuman: Bool = true,
        escalationAskAiEnabled: Bool = true, escalationAskAiModel: String = "claude-sonnet-5-5",
        escalationAskAiMaxCalls: Int = 3, escalationAdvisorEnabled: Bool = false,
        escalationAutoPauseAfter: Int = 1, escalationHumanResponseTimeout: Int = 3600,
        pod: PodConfig = PodConfig(),
        extendsProfile: String? = nil,
        workerProfile: String? = nil,
        warmImageTag: String? = nil, warmImageBuiltAt: String? = nil,
        actionPolicyEnabled: Bool = false,
        actionEnabledGroups: Set<ActionGroup> = [],
        actionEnabledActions: Set<String> = [],
        actionOverrides: [ActionOverride] = [],
        actionSanitizationPreset: SanitizationPreset = .standard,
        actionSanitizationAllowedDomains: [String] = [],
        actionQuarantineEnabled: Bool = false,
        actionQuarantineThreshold: Double = 0.5,
        actionQuarantineBlockThreshold: Double = 0.8,
        actionQuarantineOnBlock: QuarantineOnBlock = .askHuman,
        pimActivations: [PimActivationEntry] = [],
        trustedSource: Bool = false,
        sidecars: SidecarsSnapshot? = nil,
        testPipeline: TestPipelineConfig? = nil,
        securityScan: SecurityScanPolicy? = nil,
        codeIntelligenceSerena: Bool = false,
        codeIntelligenceRoslynCodeLens: Bool = false,
        deploymentEnabled: Bool = false,
        deploymentEnv: [String: String] = [:],
        deploymentAllowedScripts: [String] = [],
        providerCredentialsType: String? = nil,
        version: Int = 1,
        createdAt: Date = Date(), updatedAt: Date = Date()
    ) {
        self.name = name; self.repoUrl = repoUrl; self.defaultBranch = defaultBranch
        self.template = template; self.buildCommand = buildCommand
        self.startCommand = startCommand; self.buildWorkDir = buildWorkDir
        self.testCommand = testCommand
        self.validationSetupCommand = validationSetupCommand
        self.buildEnv = buildEnv
        self.lintCommand = lintCommand; self.lintTimeout = lintTimeout
        self.sastCommand = sastCommand; self.sastTimeout = sastTimeout
        self.mergePollIntervalSec = mergePollIntervalSec
        self.healthPath = healthPath; self.healthTimeout = healthTimeout
        self.buildTimeout = buildTimeout; self.testTimeout = testTimeout
        self.maxValidationAttempts = maxValidationAttempts
        self.defaultModel = defaultModel; self.reviewerModel = reviewerModel
        self.reasoningEffort = reasoningEffort
        self.defaultRuntime = defaultRuntime
        self.executionTarget = executionTarget; self.modelProvider = modelProvider
        self.providerAccountId = providerAccountId
        self.providerFailover = providerFailover
        self.providerFailoverResolution = providerFailoverResolution
        self.prProvider = prProvider; self.customInstructions = customInstructions
        self.agentDonePrompt = agentDonePrompt
        self.containerMemoryGb = containerMemoryGb
        self.branchPrefix = branchPrefix; self.hasWebUi = hasWebUi
        self.tokenBudget = tokenBudget; self.tokenBudgetPolicy = tokenBudgetPolicy
        self.tokenBudgetWarnAt = tokenBudgetWarnAt; self.maxBudgetExtensions = maxBudgetExtensions
        self.issueWatcherEnabled = issueWatcherEnabled
        self.issueWatcherLabelPrefix = issueWatcherLabelPrefix
        self.hasGithubPat = hasGithubPat
        self.hasRegistryPat = hasRegistryPat
        self.githubPat = githubPat; self.registryPat = registryPat
        self.openrouterApiKey = openrouterApiKey
        self.githubPatExpiresAt = githubPatExpiresAt
        self.registryPatExpiresAt = registryPatExpiresAt
        self.networkEnabled = networkEnabled; self.networkMode = networkMode
        self.allowedHosts = allowedHosts; self.allowPackageManagers = allowPackageManagers
        self.privateRegistries = privateRegistries
        self.smokePages = smokePages
        self.mcpServers = mcpServers; self.claudeMdSections = claudeMdSections
        self.skills = skills
        self.escalationAskHuman = escalationAskHuman
        self.escalationAskAiEnabled = escalationAskAiEnabled
        self.escalationAskAiModel = escalationAskAiModel
        self.escalationAskAiMaxCalls = escalationAskAiMaxCalls
        self.escalationAdvisorEnabled = escalationAdvisorEnabled
        self.escalationAutoPauseAfter = escalationAutoPauseAfter
        self.escalationHumanResponseTimeout = escalationHumanResponseTimeout
        self.pod = pod
        self.extendsProfile = extendsProfile
        self.workerProfile = workerProfile
        self.warmImageTag = warmImageTag; self.warmImageBuiltAt = warmImageBuiltAt
        self.actionPolicyEnabled = actionPolicyEnabled
        self.actionEnabledGroups = actionEnabledGroups
        self.actionEnabledActions = actionEnabledActions
        self.actionOverrides = actionOverrides
        self.actionSanitizationPreset = actionSanitizationPreset
        self.actionSanitizationAllowedDomains = actionSanitizationAllowedDomains
        self.actionQuarantineEnabled = actionQuarantineEnabled
        self.actionQuarantineThreshold = actionQuarantineThreshold
        self.actionQuarantineBlockThreshold = actionQuarantineBlockThreshold
        self.actionQuarantineOnBlock = actionQuarantineOnBlock
        self.pimActivations = pimActivations
        self.trustedSource = trustedSource
        self.sidecars = sidecars
        self.testPipeline = testPipeline
        self.securityScan = securityScan
        self.codeIntelligenceSerena = codeIntelligenceSerena
        self.codeIntelligenceRoslynCodeLens = codeIntelligenceRoslynCodeLens
        self.deploymentEnabled = deploymentEnabled
        self.deploymentEnv = deploymentEnv
        self.deploymentAllowedScripts = deploymentAllowedScripts
        self.providerCredentialsType = providerCredentialsType
        self.version = version
        self.createdAt = createdAt; self.updatedAt = updatedAt
    }

    public static func patExpiryStatus(
        _ value: String?,
        now: Date = Date(),
        warningDays: Int = 7
    ) -> PatExpiryStatus {
        guard let value, !value.isEmpty else { return .none }
        guard let expiry = dateOnly(value) else { return .invalid }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let today = calendar.startOfDay(for: now)
        let days = calendar.dateComponents([.day], from: today, to: expiry).day ?? 0
        if days < 0 { return .expired(daysOverdue: abs(days)) }
        if days <= warningDays { return .soon(daysRemaining: days) }
        return .ok(daysRemaining: days)
    }

    private static func dateOnly(_ value: String) -> Date? {
        let parts = value.split(separator: "-")
        guard parts.count == 3,
              let year = Int(parts[0]),
              let month = Int(parts[1]),
              let day = Int(parts[2]) else {
            return nil
        }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let components = DateComponents(calendar: calendar, year: year, month: month, day: day)
        guard let date = calendar.date(from: components) else { return nil }
        let roundTrip = calendar.dateComponents([.year, .month, .day], from: date)
        guard roundTrip.year == year, roundTrip.month == month, roundTrip.day == day else {
            return nil
        }
        return date
    }
}

// MARK: - Sandbox & test-pipeline domain types

/// Opaque snapshot of the profile's `sidecars` config. Preserved verbatim so
/// write operations don't wipe out fields the editor UI doesn't surface yet.
public struct SidecarsSnapshot: Sendable, Equatable {
    public var dagger: DaggerSidecarSnapshot?
    public init(dagger: DaggerSidecarSnapshot? = nil) { self.dagger = dagger }
}

public struct DaggerSidecarSnapshot: Sendable, Equatable {
    public var enabled: Bool
    public var engineImageDigest: String
    public var engineVersion: String
    public var enginePort: Int?
    public var memoryGb: Double?
    public var cpus: Double?
    public var storageGb: Double?

    public init(
        enabled: Bool,
        engineImageDigest: String,
        engineVersion: String,
        enginePort: Int? = nil,
        memoryGb: Double? = nil,
        cpus: Double? = nil,
        storageGb: Double? = nil
    ) {
        self.enabled = enabled
        self.engineImageDigest = engineImageDigest
        self.engineVersion = engineVersion
        self.enginePort = enginePort
        self.memoryGb = memoryGb
        self.cpus = cpus
        self.storageGb = storageGb
    }
}

public struct TestPipelineConfig: Sendable, Equatable {
    public var enabled: Bool
    public var testRepo: String
    public var testPipelineId: Int
    public var rateLimitPerHour: Int?
    public var branchPrefix: String?

    public init(
        enabled: Bool = false,
        testRepo: String = "",
        testPipelineId: Int = 0,
        rateLimitPerHour: Int? = nil,
        branchPrefix: String? = nil
    ) {
        self.enabled = enabled
        self.testRepo = testRepo
        self.testPipelineId = testPipelineId
        self.rateLimitPerHour = rateLimitPerHour
        self.branchPrefix = branchPrefix
    }
}

// MARK: - Security scan policy

public enum ScanOutcome: String, CaseIterable, Sendable, Equatable {
    case block, warn, escalate
    public var label: String {
        switch self {
        case .block:    "Block"
        case .warn:     "Warn"
        case .escalate: "Escalate"
        }
    }
}

public enum ScanScope: String, CaseIterable, Sendable, Equatable {
    case full, diff, auto
    public var label: String {
        switch self {
        case .full: "Full Tree"
        case .diff: "Diff Only"
        case .auto: "Auto"
        }
    }
}

public struct DetectorConfig: Sendable, Equatable {
    public var enabled: Bool
    public var threshold: Double?
    public init(enabled: Bool = true, threshold: Double? = nil) {
        self.enabled = enabled; self.threshold = threshold
    }
}

public struct CheckpointPolicy: Sendable, Equatable {
    public var enabled: Bool
    public var scope: ScanScope
    public var onSecret: ScanOutcome
    public var onPii: ScanOutcome
    public var onInjection: ScanOutcome

    public init(
        enabled: Bool = true,
        scope: ScanScope = .auto,
        onSecret: ScanOutcome = .block,
        onPii: ScanOutcome = .warn,
        onInjection: ScanOutcome = .warn
    ) {
        self.enabled = enabled
        self.scope = scope
        self.onSecret = onSecret
        self.onPii = onPii
        self.onInjection = onInjection
    }
}

public struct SecurityScanPolicy: Sendable, Equatable {
    public var secretsDetector: DetectorConfig
    public var piiDetector: DetectorConfig
    public var injectionDetector: DetectorConfig
    public var provisioning: CheckpointPolicy
    public var push: CheckpointPolicy
    public var alwaysScanPaths: [String]

    public init(
        secretsDetector: DetectorConfig = DetectorConfig(enabled: true),
        piiDetector: DetectorConfig = DetectorConfig(enabled: true, threshold: 0.7),
        injectionDetector: DetectorConfig = DetectorConfig(enabled: true, threshold: 0.7),
        provisioning: CheckpointPolicy = CheckpointPolicy(),
        push: CheckpointPolicy = CheckpointPolicy(),
        alwaysScanPaths: [String] = []
    ) {
        self.secretsDetector = secretsDetector
        self.piiDetector = piiDetector
        self.injectionDetector = injectionDetector
        self.provisioning = provisioning
        self.push = push
        self.alwaysScanPaths = alwaysScanPaths
    }
}

// MARK: - Enums

public enum StackTemplate: String, CaseIterable, Sendable {
    case node22, node22Pw = "node22-pw", node22PwPg = "node22-pw-pg",
         node24, node24Pw = "node24-pw", node24PwPg = "node24-pw-pg",
         dotnet9, dotnet10, dotnet10Go = "dotnet10-go",
         python312, pythonNode = "python-node", pythonNodePg = "python-node-pg",
         go124, go124Pw = "go124-pw", custom

    public var label: String {
        switch self {
        case .node22:       "Node 22"
        case .node22Pw:     "Node 22 + Playwright"
        case .node22PwPg:   "Node 22 + Playwright + PostgreSQL 17"
        case .node24:       "Node 24"
        case .node24Pw:     "Node 24 + Playwright"
        case .node24PwPg:   "Node 24 + Playwright + PostgreSQL 17"
        case .dotnet9:      ".NET 9"
        case .dotnet10:     ".NET 10"
        case .dotnet10Go:   ".NET 10 + Go"
        case .python312:    "Python 3.12"
        case .pythonNode:   "Python + Node"
        case .pythonNodePg: "Python + Node + Postgres"
        case .go124:        "Go 1.24"
        case .go124Pw:      "Go 1.24 + Playwright"
        case .custom:       "Custom"
        }
    }
}

public enum RuntimeType: String, CaseIterable, Sendable {
    case claude, codex, copilot, pi
}

public struct ExecutionTarget: RawRepresentable, Hashable, CaseIterable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let local = Self(rawValue: "local")
    public static let sandbox = Self(rawValue: "sandbox")
    public static let allCases: [Self] = [.local, .sandbox]

    public var label: String {
        switch self {
        case .local:   "Local (Docker)"
        case .sandbox: "Azure Container Apps Sandboxes"
        default:       "Unsupported (\(rawValue))"
        }
    }
    var editorChoices: [Self] { Self.allCases.contains(self) ? Self.allCases : [self] + Self.allCases }
}

public struct ModelProvider: RawRepresentable, Hashable, Codable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public init(from decoder: Decoder) throws {
        self.rawValue = try decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public static let anthropic = Self(rawValue: "anthropic")
    public static let max = Self(rawValue: "max")
    public static let openai = Self(rawValue: "openai")
    public static let foundry = Self(rawValue: "foundry")
    public static let copilot = Self(rawValue: "copilot")
    public static let openrouter = Self(rawValue: "openrouter")
    public static let pi = Self(rawValue: "pi")

    /// Offline legacy adapters. Manifest-backed providers come from the daemon catalog.
    public static let legacyValues: [Self] = [
        .anthropic, .max, .openai, .foundry, .copilot, .openrouter, .pi,
    ]

    public var label: String {
        switch rawValue {
        case "anthropic": "Anthropic"
        case "max": "Max"
        case "openai": "OpenAI (Codex)"
        case "foundry": "Foundry"
        case "copilot": "Copilot"
        case "openrouter": "OpenRouter"
        case "pi": "Pi Subscription"
        default: rawValue
        }
    }
}

public enum PRProvider: String, CaseIterable, Sendable {
    case github, ado
    public var label: String {
        switch self {
        case .github: "GitHub"
        case .ado:    "Azure DevOps"
        }
    }
}

public enum TokenBudgetPolicy: String, CaseIterable, Sendable {
    case soft, hard
    public var label: String { rawValue.capitalized }
    public var description: String {
        switch self {
        case .soft: "Pause for approval when budget is exceeded"
        case .hard: "Fail immediately when budget is exceeded"
        }
    }
}

public enum ActionGroup: String, CaseIterable, Sendable, Hashable {
    case githubIssues = "github-issues"
    case githubPrs = "github-prs"
    case githubCode = "github-code"
    case adoWorkitems = "ado-workitems"
    case adoPrs = "ado-prs"
    case adoCode = "ado-code"
    case adoTestPipeline = "ado-test-pipeline"
    case azureLogs = "azure-logs"
    case azurePim = "azure-pim"
    case custom

    public var label: String {
        switch self {
        case .githubIssues:     "GitHub Issues"
        case .githubPrs:        "GitHub PRs"
        case .githubCode:       "GitHub Code"
        case .adoWorkitems:     "ADO Work Items"
        case .adoPrs:           "ADO PRs"
        case .adoCode:          "ADO Code"
        case .adoTestPipeline:  "ADO Test Pipeline"
        case .azureLogs:        "Azure Logs"
        case .azurePim:         "Azure PIM"
        case .custom:           "Custom"
        }
    }
}

public enum SanitizationPreset: String, CaseIterable, Sendable {
    case strict, standard, relaxed
    public var label: String { rawValue.capitalized }
    public var description: String {
        switch self {
        case .strict:   "Aggressive PII stripping — blocks most external data"
        case .standard: "Balanced — strips obvious PII, allows structured data"
        case .relaxed:  "Minimal filtering — trusts action responses"
        }
    }
}

public enum QuarantineOnBlock: String, CaseIterable, Sendable {
    case skip
    case askHuman = "ask_human"
    public var label: String {
        switch self {
        case .skip:     "Skip (discard)"
        case .askHuman: "Ask Human"
        }
    }
}

/// Lightweight catalog entry for the action picker UI.
public struct ActionCatalogItem: Identifiable, Hashable, Sendable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let group: String

    public init(name: String, description: String, group: String) {
        self.name = name
        self.description = description
        self.group = group
    }
}

public enum PimActivationType: String, CaseIterable, Sendable {
    case group
    case rbacRole = "rbac_role"

    public var label: String {
        switch self {
        case .group:    "Entra Group"
        case .rbacRole: "RBAC Role"
        }
    }
}

public struct PimActivationEntry: Identifiable, Sendable {
    public var id: UUID = UUID()
    public var type: PimActivationType
    public var groupId: String
    public var scope: String
    public var roleDefinitionId: String
    public var displayName: String?
    public var duration: String?
    public var justification: String?

    public init(
        type: PimActivationType = .rbacRole,
        groupId: String = "",
        scope: String = "",
        roleDefinitionId: String = "",
        displayName: String? = nil,
        duration: String? = nil,
        justification: String? = nil
    ) {
        self.type = type
        self.groupId = groupId
        self.scope = scope
        self.roleDefinitionId = roleDefinitionId
        self.displayName = displayName
        self.duration = duration
        self.justification = justification
    }
}

public struct ActionOverride: Identifiable, Hashable, Sendable {
    public var id: UUID = UUID()
    public var action: String
    public var allowedResources: [String]
    public var requiresApproval: Bool
    public var disabled: Bool

    public init(
        action: String = "",
        allowedResources: [String] = [],
        requiresApproval: Bool = false,
        disabled: Bool = false
    ) {
        self.action = action
        self.allowedResources = allowedResources
        self.requiresApproval = requiresApproval
        self.disabled = disabled
    }
}

public enum NetworkPolicyMode: String, CaseIterable, Sendable {
    case allowAll = "allow-all"
    case denyAll = "deny-all"
    case restricted

    public var label: String {
        switch self {
        case .allowAll:   "Allow All"
        case .denyAll:    "Deny All"
        case .restricted: "Restricted"
        }
    }
}

public struct PrivateRegistry: Sendable {
    public var type: RegistryType
    public var url: String
    public var scope: String?
    public init(type: RegistryType, url: String, scope: String? = nil) {
        self.type = type; self.url = url; self.scope = scope
    }
}

public enum RegistryType: String, CaseIterable, Sendable {
    case npm, nuget
}

public struct SmokePage: Sendable {
    public var path: String
    public init(path: String) { self.path = path }
}

public struct InjectedMcpServer: Sendable {
    public var name: String
    public var url: String
    public var description: String?
    public init(name: String = "", url: String = "", description: String? = nil) {
        self.name = name; self.url = url; self.description = description
    }
}

public struct InjectedClaudeMdSection: Sendable {
    public var heading: String
    public var content: String
    public init(heading: String = "", content: String = "") {
        self.heading = heading; self.content = content
    }
}

public struct InjectedSkill: Sendable {
    public var name: String
    public var description: String?
    /// Source discriminator round-tripped to the daemon. Shapes:
    ///   local  → ["type": "local", "path": "<absolute or cwd-relative path>"]
    ///   github → ["type": "github", "repo": "owner/name", "path": "...", "ref": "main", "token": "..."]
    public var source: [String: String]?
    public init(name: String = "", description: String? = nil, source: [String: String]? = nil) {
        self.name = name
        self.description = description
        // Default to an empty `local` source so the editor has something to display.
        self.source = source ?? ["type": "local", "path": ""]
    }

    // MARK: - UI bindings

    public var sourceType: String {
        get { source?["type"] ?? "local" }
        set {
            var s = source ?? [:]
            s["type"] = newValue
            // Clear keys that don't apply to the new type so we don't leak stale values.
            if newValue == "local" {
                s.removeValue(forKey: "repo")
                s.removeValue(forKey: "ref")
                s.removeValue(forKey: "token")
            } else if newValue == "builtin" {
                s.removeValue(forKey: "path")
                s.removeValue(forKey: "repo")
                s.removeValue(forKey: "ref")
                s.removeValue(forKey: "token")
            }
            // github: keep `path` — it is valid for both local and github types.
            source = s
        }
    }

    public var localPath: String {
        get { source?["path"] ?? "" }
        set {
            var s = source ?? ["type": "local"]
            s["path"] = newValue
            source = s
        }
    }

    public var githubRepo: String {
        get { source?["repo"] ?? "" }
        set {
            var s = source ?? ["type": "github"]
            s["repo"] = newValue
            source = s
        }
    }

    public var githubPath: String {
        get { source?["path"] ?? "" }
        set {
            var s = source ?? ["type": "github"]
            if newValue.isEmpty {
                s.removeValue(forKey: "path")
            } else {
                s["path"] = newValue
            }
            source = s
        }
    }

    public var githubRef: String {
        get { source?["ref"] ?? "" }
        set {
            var s = source ?? ["type": "github"]
            if newValue.isEmpty {
                s.removeValue(forKey: "ref")
            } else {
                s["ref"] = newValue
            }
            source = s
        }
    }
}

// MARK: - Mock profiles

public enum MockProfiles: Sendable {
    public static let all: [Profile] = [
        myApp, myAppFast, myAppCi, webapp, backend, backendStaging, orphanDerived,
    ]

    public static let myAppFast = Profile(
        name: "my-app-fast",
        repoUrl: "https://github.com/org/my-app.git",
        defaultModel: "claude-haiku-4-5",
        extendsProfile: "my-app"
    )

    public static let myAppCi = Profile(
        name: "my-app-ci",
        repoUrl: "https://github.com/org/my-app.git",
        networkEnabled: true, networkMode: .denyAll,
        extendsProfile: "my-app"
    )

    public static let backendStaging = Profile(
        name: "backend-staging",
        repoUrl: "https://github.com/org/backend.git",
        extendsProfile: "backend"
    )

    public static let orphanDerived = Profile(
        name: "legacy-derived",
        repoUrl: "https://github.com/org/legacy.git",
        extendsProfile: "missing-parent"
    )

    public static let myApp = Profile(
        name: "my-app",
        repoUrl: "https://github.com/org/my-app.git",
        template: .node22Pw,
        buildCommand: "pnpm build",
        startCommand: "pnpm start",
        testCommand: "pnpm test",
        healthPath: "/api/health",
        defaultModel: "claude-opus-4-8",
        hasGithubPat: true,
        networkEnabled: true, networkMode: .restricted,
        allowedHosts: ["api.stripe.com", "auth.google.com"],
        smokePages: [SmokePage(path: "/"), SmokePage(path: "/login"), SmokePage(path: "/dashboard")],
        mcpServers: [InjectedMcpServer(name: "browser", url: "http://localhost:9222", description: "Chrome DevTools")],
        claudeMdSections: [
            InjectedClaudeMdSection(heading: "Coding Standards", content: "Use strict TypeScript."),
            InjectedClaudeMdSection(heading: "Testing", content: "Always write tests.")
        ],
        skills: [
            InjectedSkill(name: "deploy", description: "Deploy to staging"),
            InjectedSkill(name: "lint", description: "Run linter"),
            InjectedSkill(name: "db-migrate", description: "Run database migrations")
        ],
        escalationAskHuman: true,
        escalationAskAiEnabled: true, escalationAskAiModel: "claude-sonnet-4-6",
        escalationAskAiMaxCalls: 5,
        escalationAutoPauseAfter: 2, escalationHumanResponseTimeout: 7200,
        actionPolicyEnabled: true,
        actionEnabledGroups: [.githubIssues, .githubPrs],
        actionOverrides: [
            ActionOverride(action: "read_issue", allowedResources: ["org/*"], requiresApproval: false),
            ActionOverride(action: "read_pr", allowedResources: ["org/my-app"], requiresApproval: true),
        ],
        actionSanitizationPreset: .standard,
        actionQuarantineEnabled: true
    )

    public static let webapp = Profile(
        name: "webapp",
        repoUrl: "https://github.com/org/webapp.git",
        template: .node22,
        buildCommand: "npm run build",
        startCommand: "npm start",
        healthPath: "/",
        defaultModel: "claude-sonnet-4-6",
        smokePages: [SmokePage(path: "/"), SmokePage(path: "/about")]
    )

    public static let backend = Profile(
        name: "backend",
        repoUrl: "https://github.com/org/backend.git",
        template: .dotnet10,
        buildCommand: "dotnet build",
        startCommand: "dotnet run",
        testCommand: "dotnet test",
        healthPath: "/health",
        defaultModel: "claude-opus-4-8",
        prProvider: .ado,
        hasRegistryPat: true,
        networkEnabled: true, networkMode: .restricted,
        privateRegistries: [PrivateRegistry(type: .nuget, url: "https://pkgs.dev.azure.com/org/_packaging/feed/nuget/v3/index.json")]
    )
}
