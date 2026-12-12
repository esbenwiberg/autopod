import { CLAUDE_DEFAULT_MODEL, type EffectiveLaunchConfig, type Pod } from '@autopod/shared';
import { configurationError } from './configuration-store.js';

// Public coding models with a priority (Fast) tier in the supported Codex catalogs.
// The native CLI still negotiates availability with the active provider account.
const codexFastModels = new Set([
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
]);
// Claude Code's headless settings opt-in works for supported Opus models. Fable requires
// a separate /fast command, and retired Fast models can turn the setting off or error.
const claudeFastModels = new Set(['claude-opus-5-5', 'claude-opus-5']);

export function assertWorkerFastMode(config: EffectiveLaunchConfig): void {
  if (!config.ai.mainFastMode) return;
  if (config.intent !== 'task' || config.workflow.agentMode !== 'auto')
    configurationError('Fast mode is only available for automatic Tasks', 'FAST_MODE_UNSUPPORTED');

  const { runtime, model, providerAccountId } = config.ai.main;
  const adapter = config.agentAccounts[providerAccountId]?.adapter;
  if (runtime === 'codex' && adapter === 'openai') {
    if (codexFastModels.has(model)) return;
    configurationError(
      'Fast mode requires an explicit OpenAI model with a Fast tier in Codex',
      'FAST_MODE_UNSUPPORTED',
    );
  }
  if (runtime === 'claude' && (adapter === 'anthropic' || adapter === 'max')) {
    if (claudeFastModels.has(model === 'opus' ? CLAUDE_DEFAULT_MODEL : model)) return;
    configurationError(
      'Fast mode in headless Claude Code requires Claude Opus 5.5 or Opus 5',
      'FAST_MODE_UNSUPPORTED',
    );
  }
  configurationError(
    'Fast mode requires a direct OpenAI account in Codex or a direct Anthropic account in Claude Code',
    'FAST_MODE_UNSUPPORTED',
  );
}

/** Only the exact frozen primary binding receives the opt-in, never a fallback or legacy pod. */
export function workerFastModeForPod(
  config: EffectiveLaunchConfig | null | undefined,
  pod: Pick<Pod, 'providerAccountIdSnapshot' | 'runtime' | 'model'>,
): boolean {
  if (!config?.ai.mainFastMode) return false;
  const main = config.ai.main;
  return (
    main.providerAccountId === pod.providerAccountIdSnapshot &&
    main.runtime === pod.runtime &&
    main.model === pod.model
  );
}
