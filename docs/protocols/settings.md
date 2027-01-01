# Shared settings

`GET /v1/settings` and local `settings.get` return `{settings: ...}`. HTTP PATCH and
local `settings.set` accept partial changes. Reads require `projects:read`; HTTP writes
require `projects:write`. The local socket uses its existing app authorization.

Implemented sections:

- `milestones`: `off`, `50`, `25-50-75`, or `every-10`.
- `notifications.mac`: event-type → boolean overrides for Mac notifications.
- `notifications.devices`: device ID → event-type → boolean saved phone preferences.
- `general`: optional `openAtLogin`, `showInDock`, and `keepAwake` booleans, and `autoUpdateMcps`.
- `general.autoUpdateMcps`: "Keep printer software up to date" (Settings → Printers). The companion's own
  choice, not the Mac's: it is `true` in every response unless the person turned it off (a new install and a settings
  file from before the key both read `true`), and `false` stays `false`. Off means the printer MCPs change only when
  the person presses Update or Move. On: Counterpart's own copies and its npx pins are updated in place, and a printer
  on a global npm install is moved to Counterpart's own copy (the global install is never changed). A copy the person
  manages (a git checkout, a global install reached through ssh), one on another computer, or one Counterpart can't tell
  is never changed by itself.

The companion serializes load/merge/validate/write, deep-merges nested partial patches,
retains explicit false values and unknown top-level stored sections, and emits
`settings.changed` after a successful save. Invalid saved preferences are not replaced
with defaults. An old milestones-only client can continue reading and writing milestones.

Empty notification maps mean the documented defaults in `SettingsSchema`, not all off.
General starts with only `autoUpdateMcps: true`: the Mac supplies its actual current login, Dock and awake choices
before the phone offers those controls. The Mac then applies changes made on either
client. Existing Mac overrides migrate on the first supported read. Older phone keys
`CounterpartNotify.*` migrate into its device map without turning an already saved false
into true; the legacy Live Activity choice is retained as `live-activity`.

## Delivery limits

Mac per-event switches control the existing Mac notification relay. Phone per-device/type
switches remain unavailable: CloudKit query subscriptions are shared by the Apple Account,
and this build cannot selectively suppress their delivery to one device. Persisting a
phone opt-out does **not** filter an already existing shared push. The UI states that limit
and directs users to system notification settings for that device.

The phone enables existing visible subscriptions, including `ev-ready`, only after a
supported settings response and with no saved local or device-map opt-outs. Missing older
fields or a saved opt-out never delete shared subscriptions or enable new visible ones;
existing shared alerts retain their configuration. Silent project reconciliation remains
available. No APNs credentials, entitlements or relay targeting change in this patch.

Apple documents subscriptions as per-user in [QA1917](https://developer.apple.com/library/archive/qa/qa1917/_index.html).
Apple's [notification-filtering entitlement](https://developer.apple.com/documentation/BundleResources/Entitlements/com.apple.developer.usernotifications.filtering)
requires permission before an extension may silence delivered pushes. This app does not
have that entitlement. The implementation conclusion is therefore specific to the current
architecture: deleting an account subscription is not a safe per-device preference, and
ordinary extension enrichment cannot be presented as per-device suppression. Sources checked
2026-11-02; actual delivery also depends on system permission and container configuration.

For login launch, an explicit existing preference takes priority over the initial system
snapshot, while a saved companion opt-out stays off. A registered service awaiting approval
keeps its requested state; unknown status does not request registration. Apple's
[Service Management status documentation](https://developer.apple.com/documentation/servicemanagement/smappservice/status-swift.enum)
distinguishes registration from permission. Counterpart reports required system approval
without changing that permission.

## AI and Fusion runtime bridge

`ai` projects the existing ModelAccessService revision, choice metadata and check result,
with `scope: "model-jobs"`. The same persisted choice controls project designs, corrections,
published-model retrieval, title/completion helpers and capture cleanup. Each admitted job
captures its selection before waiting or preparing inputs; changes affect subsequent jobs.
`none` refuses new project model jobs and leaves deterministic capture repair available.
A paired device can select a login, Automatic or Off. The computer keeps the credentials.
An explicit Test submits a small model request. Saving a login never starts a test.

### Automatic model selection (#896)

The companion owns the ordered `LOGIN_MODELS` list in
[`packages/contracts/src/model-access.ts`](../../packages/contracts/src/model-access.ts).
As of December 11, 2026 the order is Codex (GPT-6.3 Astra at xhigh), Antigravity
(Gemini 4 Neon at high), then Claude Code (Opus 5.5 at high). To change priority,
reorder the list and adjust the expected order in the policy test and fixtures.
Mac, Linux, Android, iPhone and iPad show the order the companion returns.

A new installation with a model worker starts in Automatic. On launch, or when
someone chooses Automatic, the computer tries local sign-in and availability checks
in order. It stops at the first eligible login. If none qualifies it returns
`automatic: true` and `choice.kind: "none"`. After signing in, check for logins again.
Each job keeps the resolved provider it started with, including on a quota error.
A pinned login stays pinned on restart. On first run, Continue keeps a selected login
without a test prompt. Continue without AI saves Off. API keys and custom endpoints
require explicit setup.

`GET /v1/settings` includes `ai.logins[]` with `kind`, `provider`, `model`, and `label`.
The resolved login supplies `modelLabel`. Send a PATCH with the current
`ai.expectedRevision` and `ai.choice.kind` set to `automatic`, an advertised login
or `none` (optionally with `reasoningEffort`: `low`, `medium`, `high`, or `xhigh`),
or send `{expectedRevision, reasoningEffort}` (`null` resets to provider default)
to update reasoning level on any active choice—including Anthropic, OpenAI, or
OpenRouter API keys and custom endpoints—without touching credentials. The server
answers with a new settings snapshot. An older computer without `logins` accepts
the original two logins and Off.
`POST /v1/settings/ai/test` accepts the saved revision.

### Printer identity, precision and safety

Counterpart uses the printer serial number when available to associate measurements with the machine that produced the specimen. This supports precision, accuracy, material integrity and safety. Two printers of the same model can produce different clearances, stiffness and layer adhesion. A calibration from the wrong machine can make a part seem stronger or tighter than it is.

If no serial is available, Counterpart uses the configured printer identity. Check it after a machine swap, especially when reusing a network address. Match the physical spool, nozzle, process, orientation, conditioning and load history before relying on a reading. Repeat measurements show precision. Checking a known reference helps assess accuracy. Validate critical parts under their actual service conditions.

A hosted AI provider may receive printer identifiers, including serial numbers, in tool results, diagnostic text or project context. **If your organization restricts retention of printer serial numbers, use a provider and project approved for Zero Data Retention (ZDR).** Confirm coverage for the model, endpoint, tools and logging path you use. A subscription alone does not establish ZDR. A provider still processes requests under ZDR. If it must never receive a serial, use a fully local model with local tools and no cloud fallback, or remove identifiers before transmission.

Check [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data/) and [Anthropic commercial retention terms](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data) for eligibility and exceptions. See [NIST on measurement traceability](https://www.nist.gov/metrology/metrological-traceability) for calibration and uncertainty.

### Antigravity

Antigravity runs Google's installed `agy acp --stdio` via the Agent Client Protocol.
An explicit `SCAN_TO_MAKE_ANTIGRAVITY_PATH` takes priority, followed by the installed
CLI or T3 Code's active managed binary. The worker creates a private, short-lived
profile with personal OAuth and [credit overages disabled](https://antigravity.google/docs/cli-credits/).
Google manages the signed-in plan's usage limits. No API key is supplied and no
account setting is changed. Discovery opens an ACP session and checks model
availability without sending a prompt. A design pass gets its filtered MCP tools.
The worker rejects permanent permission grants and terminal requests. A sealed
scan attempt can edit regular files inside its own workspace. The worker removes
its profile and stops its dedicated process group on completion or cancellation.

`fusion` is ephemeral Mac-reported installation/running state, not a saved assertion that
a connection still works. Passive settings refresh never launches an MCP or Fusion and
never reads a design. The last explicit setup result is labeled as such. Reports expire
after 90 seconds; an absent Mac reports unavailable.

`POST /v1/settings/fusion/setup` requires projects:write and a recent installed-Fusion report.
It creates one pending request and emits settings.changed. The signed Mac claims it through
local `fusion.claimSetup {claimantId}` (one immutable UUID per app coordinator), runs the existing FusionSetup installer/check asynchronously,
and completes through local `fusion.setupDone` with that exact request ID. A transient
socket failure retains the result for retry; an explicit stale conflict clears it without
rerunning the installer. Passive reports emit settings.changed only when their public
state/message changes, never for heartbeat timestamps alone. The callback
sends controlled words, not arbitrary diagnostic text. A lost claim response can be replayed by that same claimant; another app instance cannot
take an active claim. The coordinator guards prevent replay from reinstalling;
a request expires after ten minutes and old completions cannot settle a newer request.
A companion restart discards pending requests. Restarting only the Mac app creates a new
claimant; it cannot take over active work and must wait for the ten-minute expiry, then
accept a new explicit setup request. No lease or automatic takeover is introduced. Neither HTTP nor a phone can report or
complete GUI work. Manual and phone setup share the existing Mac install operation guard.

The phone shows Set Up Again for an installed but unchecked setup, and preserves the exact
failure message when setup needs attention. Transport/unit tests do not establish live
provider login, live Fusion setup, or native phone acceptance.


## Filament library

Settings → Printers → Filament Library (Mac, iPhone, iPad, Android and Linux) keeps up to 256 spare spools in the companion’s local settings document. Local clients use `filaments.list`, `filaments.save` and `filaments.remove`; paired phones and tablets use `GET /v1/filaments` (`projects:read`), `POST` or `PUT /v1/filaments` (`projects:write`) and `DELETE /v1/filaments/<id>` (`projects:write`) when `/healthz` advertises `capabilities.filamentLibrary`. A spool has a UUID, a material of up to 48 characters, a `#RRGGBB` colour and an optional name of up to 80 characters. A save without an ID creates a new UUID. Updating or removing an unknown ID fails. Every successful save or removal emits `settings.changed` with `keys: ["spareFilaments"]`. After an uncertain save, reload before submitting again.

Design passes receive the latest spare colours grouped by material and product name. The library has no physical slot assignments. Choosing a material for printing still requires a fresh check of the selected printer.

## The code design engine (`cad`)

`cad` is the printer MCP's code design engine, as the companion reads it from the MCP's own `cad_status`
on the printer MCP it runs (after any Update or Move override): `{state, message, server?, seconds?, result?, canSetUp, canTakeOut?}`.
The words are the companion's, from `cad_status`'s `ready` and `configured`, plus a `size` line from its `storage`
(expected download and installed size before Set Up, the measured size after). A finished Set Up shows the MCP's own
`message`; a refused one its `message` and `suggestion`, with the structured refusal passed through as `result.refusal`
(never branched on). `GET /v1/settings` carries only the last answer and never starts the
printer MCP; the row reads fresh with `cad.status` (control socket) or `GET /v1/settings/cad` (READ), which ask
`cad_status` again when the last answer is older than 30 s and announce a change with `settings.changed`
(`keys: ["cad"]`). Set Up (`cad.setup`, or `POST /v1/settings/cad/setup` from a phone) starts `cad_setup {install: true}` in the
background and returns at once: an install can take minutes. It shows `setting-up` with the seconds since it started,
from the MCP's progress notifications, and is refused while a code pass runs (passes and Set Up take the same turn,
because the MCP runs one engine job at a time). It runs on the computer, so the phone needs no Mac GUI for it, unlike
Fusion. An MCP without `cad_status` reads `unavailable` ("Update *MCP* in Settings → Printers…").

The engine is in by default. A little after a printer MCP first connects, and whenever the row is read, the companion
sets an engine that isn't there up by itself: once per start, only with an MCP that can also take it out
(`cad_setup` takes `remove`), and never while a design runs. A design that finds no engine sets it up first and goes on.
Take Out (`canTakeOut`; `cad.setup {remove: true}`, or the same body on `POST /v1/settings/cad/setup`) frees its space and
keeps saved designs. The row then says so, designs are refused with the way back, and only Set Up puts it back.

### Model execution boundary

`model-access.json` is authoritative for new work, including phone changes. The signed
`--model-worker project <private-request-file>` helper resolves API credentials in Keychain.
It receives metadata on stdin; credentials never appear in arguments, request files or
companion environment. MCP children start through a private-file trampoline with an explicit, minimal
environment and their printer configuration; printer secrets also stay out of arguments. Native CLI environments exclude inherited API keys. Codex gets a private
HOME/config, a temporary copy of its login, and only the pass MCP. Refreshed login tokens
use the existing compare-and-swap writeback before the temporary home is removed.

Claude Code retains the existing isolated worker. Codex uses native `exec` with MCP and
image tools. Project API jobs use Anthropic Messages or OpenAI Chat Completions (including
compatible endpoints) with actual MCP tool/result turns and image content. Unsupported
models fail with capability guidance; they never fall back to Claude. Provider errors,
progress and final summaries are redacted. Published sites needing a signed-in browser
may require the person to add the original file when using a provider without Claude's
Chrome integration. Title and completion helpers use the same selected provider, with
MCP/browser/file tools disabled and short deadlines.

Capture cleanup uses sealed ai-tweak attempts. Antigravity runs through ACP, Claude
and Anthropic through Claude Code, Codex and compatible Responses endpoints
through Codex. It snapshots the
choice at queue admission. Compatible servers must support Responses for this capture
pipeline and Chat Completions for project jobs, with tools and images in both. A failed
AI cleanup keeps the captured scan and records the fallback; it never substitutes Claude.

An existing saved preference, including Off, stays in effect unless the person
chooses Automatic. Older saved records do not distinguish a once-inferred provider
from an explicit selection. Existing users can opt in under AI model jobs.
An older host without a model worker retains its legacy initialization.

## Paired-device presence

`GET /v1/devices` (ISO timestamps) and local `devices.list` (milliseconds) expose the same `lastSeenAt`: the companion's most recent authenticated request from that device. Credential `lastRefreshedAt` is not presence. A non-legacy device is shown connected only when `0 <= now - lastSeenAt < 5 minutes`; missing, invalid or future evidence is not connected. Without request evidence, show “Not seen yet”, not the credential refresh time. Mac and iPhone use `DeviceConnection` in CounterpartKit; Linux uses the same rule in `device-presence.ts`. Android does not display other paired devices' presence. Its computer reachability check (like the iPhone's own connection state) is a separate live request.
