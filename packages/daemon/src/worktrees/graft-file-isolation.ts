/**
 * Daemon Git ignores legacy grafts by pointing `GIT_GRAFT_FILE` at `/dev/null`.
 * Git can open that path, so it prints its graft deprecation advice on stderr.
 * A background `gc --auto` started by fetch stores that stderr in `gc.log`, and
 * Git then refuses automatic gc until the log expires: packs accumulate
 * unbounded. Every environment that sets `GIT_GRAFT_FILE` must also apply this
 * setting.
 */
export const GRAFT_ADVICE_CONFIG_KEY = 'advice.graftFileDeprecated';
export const GRAFT_ADVICE_CONFIG_VALUE = 'false';

/**
 * Graft isolation for an environment that owns no other `GIT_CONFIG_*` slot.
 * Callers must first remove inherited `GIT_*` variables.
 */
export const IGNORED_GRAFT_FILE_ENV: Readonly<Record<string, string>> = {
  GIT_GRAFT_FILE: '/dev/null',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: GRAFT_ADVICE_CONFIG_KEY,
  GIT_CONFIG_VALUE_0: GRAFT_ADVICE_CONFIG_VALUE,
};
