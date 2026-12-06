import AutopodClient
import Foundation
import Testing
@testable import AutopodUI

struct LogActivityTests {
    @Test(arguments: [false, true]) func categoryIndicatorsMatchFilters(raw: Bool) throws {
        let events = try [
            logTool(1, "Bash", #"{"command":"rg example Sources"}"#),
            logTool(2, "Bash", #"{"command":"swift test"}"#),
            logTool(3, "Bash", #"{"call_id":"git","command":"git status"}"#),
            logTool(4, "Bash", #"{"command":"echo hello"}"#),
            logTool(5, "Bash", #"{"call_id":"git"}"#, output: "fatal: unable to read repository (exit 128)"),
            logTool(6, "Edit", #"{}"#),
            logTool(7, "mcp__search__look_up", #"{}"#),
        ]
        let rows = LogActivityRow.project(events, raw: raw, showReasoning: false)
        let categories: [LogToolCategory] = [.readSearch, .checks, .git, .shell]
        let filters = categories.map(LogEventFilter.category)
        #expect(Set(filters.map(\.icon)).count == categories.count)
        #expect(Set(filters.map(\.color)).count == categories.count)
        for (row, filter) in zip(rows.prefix(categories.count), filters) {
            #expect(row.displayIcon == filter.icon)
            #expect(row.displayColor == filter.color)
        }
        let git = try #require(rows.first { $0.id == (raw ? 5 : 3) })
        #expect(git.displayIcon == LogEventFilter.category(.git).icon)
        #expect(git.displayColor == LogEventFilter.category(.git).color)
        #expect(git.failure == "Exit 128")
        for row in rows.suffix(2) {
            #expect(row.displayIcon == row.event.displayIcon)
            #expect(row.displayColor == row.event.displayColor)
        }
    }

    @Test func wrapperAndBashAreTwoIndependentPairs() throws {
        let events = try [
            logTool(1, "exec", #"{"call_id":"call_wrapper","input":"text(await tools.exec_command({})); text(await tools.exec_command({}));"}"#),
            logTool(2, "Bash", #"{"call_id":"item_225","command":"/bin/bash -lc 'rg example Sources'"}"#),
            logTool(3, "Bash", #"{"call_id":"item_225"}"#, output: "match (exit 1)"),
            logTool(4, "tool", #"{"call_id":"call_wrapper"}"#, output: "wrapper output"),
        ]
        let rows = LogActivityRow.project(events, raw: false, showReasoning: false)
        #expect(rows.map(\.id) == [1, 2])
        #expect(rows.compactMap { $0.result?.id } == [4, 3])
        #expect(rows[0].summary == "Exec wrapper")
        #expect(rows[0].detail?.contains("wrapper output") == true)
        #expect(rows[1].summary == "rg example Sources")
        #expect(rows[1].detail?.contains("/bin/bash -lc") == true)
        #expect(rows[1].failure == "Exit 1")
        #expect(rows[1].copyText(timestamp: "12:00:00").contains("match (exit 1)"))
        #expect(LogActivityRow.project(Array(events.prefix(2)), raw: false, showReasoning: false).map(\.id) == [1, 2])
    }

    @Test func repeatedCommandsOnlyPairOnUniqueCompatibleIDs() throws {
        let first = try logTool(1, "Bash", #"{"call_id":"a","command":"git status"}"#)
        let second = try logTool(2, "Bash", #"{"call_id":"b","command":"git status"}"#)
        let resultB = try logTool(3, "Bash", #"{"call_id":"b"}"#, output: "")
        let resultA = try logTool(4, "Bash", #"{"call_id":"a"}"#, output: "first")
        let events = [first, second, resultB, resultA]
        #expect(LogActivityRow.project(events, raw: false, showReasoning: false).compactMap { $0.result?.id } == [4, 3])
        let duplicate = try logTool(5, "Bash", #"{"call_id":"a"}"#, output: "other")
        let ambiguous = LogActivityRow.project(events + [duplicate], raw: false, showReasoning: false)
        #expect(ambiguous.map(\.id) == [1, 2, 4, 5])
        #expect(ambiguous.compactMap { $0.result?.id } == [3])
        let incompatible = try logTool(6, "mcp__test__search", #"{"call_id":"a"}"#, output: "error")
        #expect(LogActivityRow.project([first, incompatible], raw: false, showReasoning: false).map(\.id) == [1, 6])
        #expect(LogActivityRow.project([first, resultB], raw: false, showReasoning: false).map(\.id) == [1, 3])
        let latest = LogActivityRow.project([second, resultA], raw: false, showReasoning: false)
        #expect(latest.map(\.id) == [2, 4])
        #expect(latest[0].output == nil)
        #expect(latest[1].output == "first")
        #expect(LogActivityRow.project([second, resultB], raw: false, showReasoning: false).first?.detail?.contains("Output (empty)") == true)
    }

    @Test(arguments: [false, true]) func standaloneResultsRemainDiscoverable(raw: Bool) throws {
        let acknowledgement = AgentEvent(
            id: 1, timestamp: .now, type: .toolResult, summary: "Tool result",
            toolName: "tool_result", toolOutput: "operation failed"
        )
        let bash = try logTool(2, "Bash", #"{"call_id":"outside-window"}"#, output: "git status failed (exit 128)")
        let explicitBashResult = AgentEvent(
            id: 3, timestamp: .now, type: .toolResult, summary: "Bash",
            toolName: "Bash", toolOutput: "exit info unavailable"
        )
        let events = [acknowledgement, bash, explicitBashResult]
        let toolRows = LogActivityRow.project(events, raw: raw, showReasoning: false, filters: [.eventType(.toolUse)])
        #expect(toolRows.map(\.id) == [1, 2, 3])
        #expect(toolRows.allSatisfy { $0.result == nil })
        #expect(toolRows.first?.detail?.contains("operation failed") == true)
        let shellRows = LogActivityRow.project(events, raw: raw, showReasoning: false, filters: [.category(.shell)])
        #expect(shellRows.map(\.id) == [2, 3])
        #expect(shellRows.first?.failure == "Exit 128")
        #expect(LogActivityRow.project(events, raw: raw, showReasoning: false, filters: [.category(.git)]).isEmpty)
    }

    @Test func namedMCPAndControlKeepOutputAccessible() throws {
        let args = #"{"call_id":"mcp-1","query":"needle"}"#
        let events = try [
            logTool(1, "mcp__search__look_up", args),
            logTool(2, "mcp__search__look_up", args, output: "unique result"),
            logTool(3, "check_messages", #"{"call_id":"poll"}"#, output: #"{"hasMessage":false}"#),
            logTool(4, "check_messages", #"{"call_id":"substantive"}"#, output: #"{"hasMessage":false,"warning":"try again"}"#),
            logTool(5, "exec", #"{"call_id":"unknown","input":"opaque"}"#),
            logTool(6, "wait", #"{"call_id":"wait-1","cell_id":"42"}"#),
            logTool(7, "tool", #"{"call_id":"wait-1"}"#, output: "warning: expired"),
        ]
        let rows = LogActivityRow.project(events, raw: false, showReasoning: false)
        #expect(rows.map(\.id) == [1, 3, 4, 5, 6])
        #expect(rows.filter(\.isMuted).map(\.id) == [3])
        #expect(rows.last?.output == "warning: expired")
        #expect(LogActivityRow.project(events, raw: false, showReasoning: false, filters: [.mcp], search: "unique result").map(\.id) == [1])
        #expect(LogActivityRow.project(events, raw: true, showReasoning: false, filters: [.mcp], search: "unique result").map(\.id) == [2])
        let privateEvent = AgentEvent(id: 8, timestamp: .now, type: .reasoning, summary: "Private")
        let raw = LogActivityRow.project(events + [privateEvent], raw: true, showReasoning: false)
        #expect(raw.map(\.id) == Array(1...7))
        #expect(raw[1].detail?.contains("Event ID: 2") == true)
        #expect(raw[1].detail?.contains("needle") == true)
    }

    @Test(arguments: [
        (#"{"command":"rg 'git commit' src"}"#, LogToolCategory.readSearch),
        (#"{"command":"/bin/bash -lc 'sed -n 1,20p file'"}"#, .readSearch),
        (#"{"command":"npm run test:mutations"}"#, .checks),
        (#"{"command":"pnpm lint"}"#, .checks),
        (#"{"argv":["npx","pnpm","typecheck"]}"#, .checks),
        (#"{"command":"git commit -m 'run npm test'"}"#, .git),
        (#"{"argv":["/bin/bash","-lc","git status"]}"#, .git),
        (#"{"command":"echo 'rg file; git status'"}"#, .shell),
        (#"{"command":"/bin/bash -lc 'git status && npm test'"}"#, .shell),
        (#"{"command":"rg \"$(git status)\""}"#, .shell),
        (#"{"command":"rg --pre=script text"}"#, .shell),
    ]) func shellClassification(input: String, expected: LogToolCategory) throws {
        #expect(LogToolCategory.classify(try logTool(1, "Bash", input)) == expected)
    }
}

func logTool(_ id: Int, _ name: String, _ input: String, output: String? = nil) throws -> AgentEvent {
    AgentEvent(
        id: id, timestamp: Date(timeIntervalSince1970: 1_800_000_000 + Double(id)),
        type: .toolUse, summary: name, toolName: name,
        toolInput: try JSONDecoder().decode(AnyCodable.self, from: Data(input.utf8)), toolOutput: output
    )
}
