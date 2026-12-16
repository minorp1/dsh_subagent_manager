# Subagent manager

A Plugins-view page that lists the subagent providers this profile installs — Codex, Claude Code, SmartWork, or any other provider bundle — together with the model and the non-interactive permission mode each one runs its children with, and writes your edits back onto those provider rows.

## Three modes, one Session

The model selector is the switch:

- **Native** — keep the harness model. It answers directly with every tool available.
- **Single route** — pick **Codex (agent)** or **Claude Code (agent)**. Every model request in that Session is answered by that local agent; the harness model never receives the turn, so it cannot answer instead.
- **Team** — keep the harness model and restrict which subagent tools it may delegate to. It orchestrates, carrying the context it writes into each task brief.

The composer button under the input switches modes without touching the model selector, and the transcript is shared across all three. Switching the model by hand has the same effect, because a single-route Session *is* a Session whose selected model is that agent.

## Local Codex gateway

When `~/.codex/config.toml` names an `openai_base_url` and `~/.codex/auth.json`
holds an access token, the route spawns its app-server as a `model_providers`
gateway instead of the ChatGPT account. That is what makes gateway-only models
(and models hidden from the account catalogue, such as `gpt-6.2-sol`) work.
While a gateway is active the selector also offers the ids the gateway serves but
hides from its catalogue (`gpt-6.2-sol`, `gpt-6.2-astra`), because the account
route would reject them.

Detection is automatic and fail-safe: no `~/.codex`, no access token, an
unreachable address, or a `model_provider` the user already declared all leave
the route on the account default, so a machine without a gateway behaves the
same as before. The token is re-read every minute.

## Resident Codex threads

A Session that selects a Codex route keeps one app-server process and thread
warm, so a follow-up turn submits only the new user message instead of the whole
transcript. The thread is dropped and re-seeded from the transcript when the
Session changes model, working directory, or approval mode, after a turn fails,
or after 20 idle minutes.

`/tmp/codex-usage.log` records each turn's input, cached input, and output
tokens (coalesced, at most one write every couple of seconds), so the saving
is measurable rather than assumed.

## Session modes

A Session keeps one of three modes, stored in this plugin's own storage domain
(`subagent_session_mode`, never in the Session log):

| Mode | Meaning |
|---|---|
| `native` | Nothing is forced; the harness model answers and every tool is available. |
| `single` | One subagent route owns the Session: its replies, no harness model request. |
| `multi` | The harness model orchestrates, delegating to the chosen subagents. |

Leaving `single` restores the model the Session had before the route took over:
`/agents single` snapshots the current selection, `/agents native` replays it.

Set or inspect it from any Session with the `/agents` command:

```
/agents                                   → mode=native
/agents single codex gpt-6-astra          → every turn answered by Codex
/agents single codex gpt-6-astra high     → … with reasoning effort `high`
/agents single claude-code                → every turn answered by Claude Code
/agents multi codex,claude-code           → main model delegates to those two
/agents native                            → back to the normal Session
```

## Where it lives

Two entries open the same page:

- the **Subagents** glyph in the left sidebar's panel list — one click, always available;
- **Plugins** → the **Subagents** card in the official plugin configuration group, after the shipped pages.

Each card shows one provider: its profile row id, an editable model, and — for Codex and Claude Code — the permission mode. Cards sit in a grid that fills two or three columns on a wide panel.

In-process `spawn` and `fork` providers appear as read-only cards: their composition and model come from the agent preset.

## How a save works

Saving writes one volatile settings section of this plugin row, which is the page's only write channel. The host half notices the change within about a second and applies it to the provider's own row in the profile patch; that row restarts, so the next delegation uses the new values. Leave a model empty to keep the provider default (native Codex or Claude Code settings).

The host half never writes a value that already matches what the provider runs with, so visiting the page and saving does not add redundant overrides to the profile.

## Candidate models

Each provider's list has up to three sources, merged in this order:

1. **The provider's own live catalogue.** SmartWork and other rows that declare `modelProvider` list the models the mounted DSH adapters advertise (`ctx.llm.listProviders()` / `listModels()`, cached 2 min). Codex asks its app-server (`model/list`) once per ten minutes — through the gateway when one is active, so the list matches what the turns use — and Claude Code asks the Agent SDK (`supportedModels()`) the same way. Both spawn one short-lived CLI process and cache the answer, including a failed lookup, so a broken login cannot respawn it on every tick.
2. **Names already stored** for that provider, so anything you add keeps working.
3. **The model in force**, so the current choice is always selectable.

Anything not covered by a catalogue (for example a Claude alias you know works but the SDK omits) can still be typed through **Custom…**. The `candidates` field of this plugin's `providers` section holds the list in `cordis.patch.yml`; the host merges rather than replaces it.

## Discovery

The page lists every active plugin whose resolved config declares a `providerName` — the shape every subagent provider bundle uses — plus the delegation tool that selects it. A provider package without that field is not listed, and a provider that is disabled disappears on the next tick.

## Limits

- Rows are discovered, not declared: there is no way to add a provider from this page.
- A row edited by hand in `cordis.patch.yml` is reflected on the next boot, because the stored section is refreshed from the rows then.
- The write path runs outside the hot-reload queue; while the profile is reloading, a save can land a moment later.
- Enabling, disabling, or removing a provider bundle stays in the Plugins list.

## Install on another machine

The bundle is plain JavaScript: no build step, no dependencies, no native code.

1. Copy this directory to the other machine (archive, AirDrop, internal drive, or the Git repository it lives in).
2. In the client, open **Plugins**, use the arrow beside **Add plugin**, choose **Install a third-party plugin**, and enter either the absolute path of the copied directory or, when this repository is published, its Git address — `package.json` sits at the repository root, so no subdirectory suffix is needed.
3. Pick **Enable now** when the install finishes, then refresh the page (Cmd/Ctrl+R) so the browser half loads.
4. The left sidebar gains a Subagents glyph, and the same page appears as a card in the official configuration group.

The providers it lists are the ones that machine actually installs. Requirements: the same DSH release this was built against (0.2.2-rc.5), and a Codex or Claude Code provider bundle for those cards to show up. The live model catalogues are read from that machine's own CLIs; when a CLI is missing the card falls back to the model it already uses.

### Keeping two machines in sync

Installed from Git, the Plugins page offers **Update** for this bundle: push a new commit on the host, then refresh the bundle's entry. Pin a release by installing `git+https://<host>/<org>/dsh_subagent_manager.git#v<tag>` (see `git tag` in the repository) instead of the branch head, so the two machines run the same tree.
