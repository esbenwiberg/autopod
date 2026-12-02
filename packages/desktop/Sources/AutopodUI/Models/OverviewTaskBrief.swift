enum OverviewTaskBrief {
    static func text(task: String, planSummary: String?) -> String {
        let limit = 200
        if let planSummary {
            let brief = compact(planSummary)
            if !brief.isEmpty, brief.count <= limit { return brief }
        }

        let explicitTask = TaskMarkdownParser.parse(task).sections.first { $0.kind == .task && $0.level > 0 }
        let excerpt = compact(explicitTask?.body ?? task)
        if excerpt.isEmpty { return "No task brief available." }
        guard excerpt.count > limit else { return excerpt }
        let prefix = excerpt.prefix(limit - 1)
        return (prefix.last == " " ? String(prefix.dropLast()) : String(prefix)) + "…"
    }

    private static func compact(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}
