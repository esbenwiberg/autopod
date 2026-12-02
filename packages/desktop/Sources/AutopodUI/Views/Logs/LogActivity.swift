import AutopodClient
import Foundation

private extension AgentEvent {
    var isLogToolEvent: Bool { type == .toolUse || type == .toolResult }
}

enum LogToolCategory: String {
    case readSearch = "Read / Search"
    case checks = "Checks"
    case git = "Git"
    case shell = "Shell"

    var icon: String {
        switch self {
        case .readSearch: "magnifyingglass"
        case .checks: "checkmark.circle"
        case .git: "arrow.triangle.branch"
        case .shell: "terminal"
        }
    }

    static func classify(_ event: AgentEvent) -> Self? {
        guard event.isLogToolEvent else { return nil }
        switch event.toolName {
        case "Read", "Grep", "Glob", "ToolSearch", "WebSearch":
            return .readSearch
        case "Bash", "exec_command":
            guard let words = LogCommand.arguments(event.toolInput), let executable = words.first else {
                return .shell
            }
            let args = Array(words.dropFirst())
            switch LogCommand.basename(executable) {
            case "rg":
                return args.contains { $0.hasPrefix("--pre") } ? .shell : .readSearch
            case "cat", "head", "tail", "ls", "wc":
                return .readSearch
            case "sed":
                if args.count >= 3, args[0] == "-n",
                   args[1].wholeMatch(of: /[0-9]+(,[0-9]+)?p/) != nil,
                   args.dropFirst(2).allSatisfy({ !$0.hasPrefix("-") }) { return .readSearch }
            case "git":
                if let verb = args.first, ["status", "diff", "log", "show", "branch", "add",
                                           "commit", "rev-parse", "ls-files", "blame"].contains(verb) { return .git }
            case "npm", "pnpm", "yarn", "bun", "npx":
                let command = args.first == "run" || args.first == "exec" || args.first == "pnpm"
                    ? args.dropFirst().first : args.first
                if let command, isCheck(command) { return .checks }
                if command == "run", let script = args.dropFirst(2).first, isCheck(script) { return .checks }
            case "swift", "cargo", "go", "dotnet":
                if args.first == "test" { return .checks }
            case "pytest", "vitest", "jest", "eslint", "swiftlint", "tsc", "ruff":
                return .checks
            default:
                break
            }
            return .shell
        default:
            return nil
        }
    }

    private static func isCheck(_ name: String) -> Bool {
        let task = name.split(separator: ":", maxSplits: 1).first
        return ["test", "lint", "typecheck", "type-check"].contains(task.map(String.init) ?? "")
            || ["vitest", "jest", "eslint", "tsc", "biome"].contains(name)
    }
}

private enum LogCommand {
    static func basename(_ executable: String) -> String {
        executable.split(separator: "/").last.map(String.init) ?? executable
    }

    static func arguments(_ input: AnyCodable?) -> [String]? {
        let words: [String]
        if let argv = input?["argv"]?.asArray {
            words = argv.compactMap(\.stringValue)
            guard words.count == argv.count else { return nil }
        } else {
            guard let command = input?["command"]?.stringValue ?? input?["cmd"]?.stringValue,
                  let parsed = tokenize(command) else { return nil }
            words = parsed
        }
        if words.count == 3, ["bash", "sh", "zsh"].contains(basename(words[0])),
           ["-c", "-lc"].contains(words[1]) {
            return tokenize(words[2])
        }
        return words
    }

    // Recognize a single simple command. Reject syntax that can evaluate another
    // command, change control flow, or make the executable/arguments uncertain.
    private static func tokenize(_ command: String) -> [String]? {
        var words: [String] = []
        var word = ""
        var quote: Character?
        var started = false
        for character in command {
            if let delimiter = quote {
                if character == delimiter {
                    quote = nil
                } else {
                    if delimiter == "\"", "$`\\".contains(character) { return nil }
                    word.append(character)
                }
            } else if character == "'" || character == "\"" {
                quote = character
                started = true
            } else if character == " " || character == "\t" {
                if started { words.append(word) }
                word = ""
                started = false
            } else {
                if character.isNewline || ";&|<>()$`\\#".contains(character) { return nil }
                word.append(character)
                started = true
            }
        }
        guard quote == nil else { return nil }
        if started { words.append(word) }
        return words
    }
}

enum LogEventFilter: Hashable {
    case eventType(AgentEventType)
    case mcp
    case category(LogToolCategory)

    func matches(_ row: LogActivityRow) -> Bool {
        switch self {
        case .eventType(.toolUse):
            return row.event.isLogToolEvent && !row.event.isMCPToolCall
        case .eventType(let type):
            return row.event.type == type
        case .mcp:
            return row.event.isMCPToolCall
        case .category(let category):
            return row.category == category
        }
    }
}

struct LogActivityRow: Identifiable {
    let event: AgentEvent
    let result: AgentEvent?
    let raw: Bool
    let category: LogToolCategory?

    var id: Int { event.id }

    var summary: String {
        guard !raw else { return event.summary }
        if Self.isExecWrapper(event) { return "Exec wrapper" }
        if Self.isControl(event), let name = event.toolName { return name }
        if let words = LogCommand.arguments(event.toolInput), let executable = words.first,
           event.toolName == "Bash" || event.toolName == "exec_command" {
            return ([LogCommand.basename(executable)] + Array(words.dropFirst())).joined(separator: " ")
        }
        if event.toolName == "Bash", event.toolOutput != nil { return "Bash result" }
        if event.toolName == "tool", event.toolOutput != nil { return "Tool result" }
        return event.summary
    }

    var isMuted: Bool {
        guard !raw else { return false }
        let output = result?.toolOutput ?? event.toolOutput
        if Self.isMessagePoll(event), let output { return Self.isEmptyPoll(output) && failure == nil }
        return (Self.isExecWrapper(event) || Self.isControl(event)) && (output?.isEmpty ?? true)
    }

    var output: String? { result?.toolOutput ?? event.toolOutput }

    var failure: String? {
        let source = result ?? event
        if source.isFatal || source.toolInput?["isError"]?.displayValue == "true" { return "Error" }
        if let code = source.toolInput?["exit_code"]?.displayValue ?? source.toolInput?["exitCode"]?.displayValue,
           let number = Int(code), number != 0 { return "Exit \(number)" }
        if source.toolName == "Bash", let match = output?.suffix(64).firstMatch(of: /[ ]\(exit (-?[0-9]+)\)$/),
           let number = Int(match.1), number != 0 { return "Exit \(number)" }
        return nil
    }

    var detail: String? {
        var parts: [String] = []
        if raw { parts.append("Event ID: \(event.id)") }
        parts += Self.details(event)
        if let result {
            parts.append("Result event \(result.id) (\(result.toolName ?? result.type.rawValue))")
            parts += Self.details(result, repeating: event.toolInput)
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    private static func details(_ event: AgentEvent, repeating startInput: AnyCodable? = nil) -> [String] {
        var parts: [String] = []
        if let input = event.toolInput, let formatted = formattedInput(input), formatted != formattedInput(startInput) {
            parts.append("Input\n\(formatted)")
        }
        if let output = event.toolOutput {
            parts.append(output.isEmpty ? "Output (empty)" : "Output\n\(output)")
        } else if let detail = event.detail, event.toolInput == nil {
            parts.append(detail)
        }
        return parts
    }

    private static func formattedInput(_ input: AnyCodable?) -> String? {
        guard let input else { return nil }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(input) else { return input.displayValue }
        return String(decoding: data, as: UTF8.self)
    }

    func matchesSearch(_ query: String) -> Bool {
        query.isEmpty || summary.localizedCaseInsensitiveContains(query)
            || event.summary.localizedCaseInsensitiveContains(query)
            || (detail?.localizedCaseInsensitiveContains(query) ?? false)
            || (event.toolInput?.displayValue.localizedCaseInsensitiveContains(query) ?? false)
            || (result?.summary.localizedCaseInsensitiveContains(query) ?? false)
            || (result?.toolInput?.displayValue.localizedCaseInsensitiveContains(query) ?? false)
    }

    func copyText(timestamp: String) -> String {
        let tool = event.toolName.map { " (\($0))" } ?? ""
        let header = "[\(timestamp)] [\(event.type.label)]\(tool) \(summary)"
        return detail.map { "\(header)\n\($0)" } ?? header
    }

    static func project(
        _ events: [AgentEvent], raw: Bool, showReasoning: Bool,
        filters: Set<LogEventFilter> = [], search: String = ""
    ) -> [Self] {
        let pairs = pairCalls(events)
        return events.enumerated().compactMap { index, event in
            guard showReasoning || event.type != .reasoning else { return nil }
            let startIndex = pairs.starts[index] ?? index
            let resultIndex = pairs.results[index]
            if !raw && startIndex != index { return nil }
            let row = Self(
                event: event, result: raw ? nil : resultIndex.map { events[$0] }, raw: raw,
                category: LogToolCategory.classify(events[startIndex])
            )
            guard (filters.isEmpty || filters.contains { $0.matches(row) }), row.matchesSearch(search) else {
                return nil
            }
            return row
        }
    }

    private static func pairCalls(_ events: [AgentEvent]) -> (results: [Int: Int], starts: [Int: Int]) {
        var calls: [String: [Int]] = [:]
        for (index, event) in events.enumerated() where event.isLogToolEvent {
            if let id = event.toolInput?["call_id"]?.stringValue, !id.isEmpty {
                calls[id, default: []].append(index)
            }
        }
        var results: [Int: Int] = [:]
        var starts: [Int: Int] = [:]
        for indexes in calls.values where indexes.count == 2 {
            // The input-only row anchors identity, regardless of arrival order.
            let a = indexes[0], b = indexes[1]
            let start = events[a].toolOutput == nil ? a : b
            let result = start == a ? b : a
            if compatible(start: events[start], result: events[result]) {
                results[start] = result
                starts[result] = start
            }
        }
        return (results, starts)
    }

    private static func compatible(start: AgentEvent, result: AgentEvent) -> Bool {
        guard start.type == .toolUse, start.toolOutput == nil, result.toolOutput != nil,
              let name = start.toolName, name != "tool", let resultName = result.toolName else { return false }
        if name == "Bash" || name == "exec_command" {
            let commandKeys = ["command", "cmd", "argv"]
            return name == resultName && commandKeys.contains { start.toolInput?[$0] != nil }
                && commandKeys.allSatisfy { result.toolInput?[$0] == nil }
        }
        if name == resultName { return true }
        return resultName == "tool" && result.toolInput?.asDict?.count == 1
            && (isExecWrapper(start) || isControl(start))
    }

    private static func isExecWrapper(_ event: AgentEvent) -> Bool {
        guard event.toolName == "exec",
              let source = event.toolInput?["input"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return false
        }
        return source.hasPrefix("text(await tools.") || source.hasPrefix("await tools.")
    }

    private static func isControl(_ event: AgentEvent) -> Bool {
        ["wait", "sleep"].contains(event.toolName ?? "") && event.toolInput?["call_id"]?.stringValue != nil
    }

    private static func isMessagePoll(_ event: AgentEvent) -> Bool {
        ["check_messages", "mcp__escalation__check_messages", "mcp__autopod__check_messages"]
            .contains(event.toolName ?? "")
    }

    private static func isEmptyPoll(_ output: String) -> Bool {
        let empty = /\s*\{\s*"hasMessage"\s*:\s*false\s*\}\s*/
        if output.wholeMatch(of: empty) != nil { return true }
        // MCP can wrap the same response in a single text block.
        guard let value = try? JSONDecoder().decode(AnyCodable.self, from: Data(output.utf8)),
              let fields = value.asDict, fields.keys.allSatisfy({ ["content", "isError"].contains($0) }),
              fields["isError"] == nil || fields["isError"]?.displayValue == "false",
              let blocks = fields["content"]?.asArray, blocks.count == 1,
              let block = blocks.first?.asDict, block.count == 2,
              block["type"]?.stringValue == "text", let text = block["text"]?.stringValue else { return false }
        return text.wholeMatch(of: empty) != nil
    }
}
