/// Desktop admission for the daemon's existing execution targets. An omitted
/// target lets the daemon resolve its usual default.
public enum LiveExecutionTarget {
  public static func supports(_ target: String?) -> Bool {
    target == nil || target == "local" || target == "sandbox"
  }

  public static func blockingReason(for target: String?) -> String? {
    guard let target, !supports(target) else { return nil }
    let label = target.isEmpty ? "empty value" : target
    return "Unsupported execution target (\(label)). Live launch requires Docker or Sandbox."
  }

  public static func blockingReason(forField target: ConfigurationJSON?) -> String? {
    guard let target else { return nil }
    return blockingReason(for: target.string ?? "")
  }
}
