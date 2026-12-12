# Current coding model choices

Updated 2026-12-12 for GPT-6.3 Astra.

Claude choices are Opus 5.5, Sonnet 5.5, Fable 5.2 and Haiku 5.5. Workers
remain Opus-first and reviewers Sonnet-first. Codex choices are Auto,
GPT-6.2 Sol, GPT-6.3 Astra, GPT-6.1 Terra and GPT-6 Luna. Saved GPT-6.2
Astra selections remain available as legacy values.
Mythos 5.2 is verification-gated and is excluded from default coding choices.

Sources: [OpenAI models](https://developers.openai.com/api/docs/models),
[Codex models](https://developers.openai.com/codex/models/), and
[Claude model overview](https://platform.claude.com/docs/en/about-claude/models/overview).
Availability depends on the account, provider authorization and installed client.
GPT-6.3 Astra requires Codex 0.177.3 or later. This
[Codex release](https://github.com/openai/codex/releases/tag/rust-v0.177.3)
also makes GPT-6.3 Astra the bundled default for `auto`; account-side defaults
can differ. The image recipe update does not replace existing pinned images.
Rebuild the affected bases and their derived images, qualify the exact deployed
image and provider account, then switch the saved AI preset routes. See
[base image staging](composable-configuration.md#access-and-goals).
Existing frozen launches and explicit GPT-6.2 Sol routes are unaffected by
preset changes.

New standard USD rates per million input / cached input / output tokens:

| Model | Input | Cached | Output |
| --- | ---: | ---: | ---: |
| [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra), from | 8 | 0.40 | 40 |
| [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) | 2 | 0.10 | 10 |
| [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) | 1 | 0.05 | 5 |
| [Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview) | 8 | 0.20 | 40 |
| [Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview), from | 0.10 | 0.01 | 0.50 |

Haiku 5.5 base rates apply to prompts up to and including 100,000 tokens.
Above 100k, input / cached input / output rates are $0.50 / $0.05 / $2.50.
GPT-6.3 Astra requests above 272,000 input tokens use $16 / $0.80 / $60
across the whole request at Standard rates. The shared flat-rate schema and
aggregate token counts cannot apply per-request tiers or Fast rates; these
calculations are base estimates and can understate actual bills. Desktop
pricing shows the context thresholds. Reported provider costs remain
preferred where available. Historical prices and short alias mappings are unchanged.

Known saved models outside the curated lists remain selectable with a Legacy
label; arbitrary compatible custom IDs are retained without that label. Profile,
reviewer and failover pickers and Podsitter use the central options. The composable
launch AI/failover editor accepts an explicit model string and starts empty;
it has no stale model fallback to replace. New profile
constructors, response defaults and mapper missing-value fallbacks retain
Opus 5.5 / Sonnet 5.5. Existing profiles, pods and frozen launches are not migrated.
Pi's stale offline examples are removed: Auto remains the fallback and explicit
choices continue to come from the existing authorized active provider catalog.
No provider manifest, authentication or authorization rules are expanded.

The portable source-contract script checks curated lists and wiring only;
Swift behavioral tests and `scripts/test-desktop.sh` require Mac/CI execution.
