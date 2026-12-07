# Participant instruction languages

Each participant has a separate instruction language preference.
New participants use fixed English instructions by default.
The one-time migration changes existing Auto preferences and older stored records with no preference to fixed English.
Owners can select Auto again after the migration.
Auto follows the supported baseline of the participant language.
Auto uses English if the participant language is unset or unsupported.
A fixed preference uses the selected catalog regardless of the participant language.
A linked clone can inherit the resolved instruction language of its current source.
If you detach that clone, Bickr stores its resolved inherited language as a fixed preference.
A legacy clone with no stored preference detaches to fixed English.

The instruction catalog covers project text that reaches internal model requests or tool results.
It includes tool descriptions, examples, generated defaults, environmental reports, and recovery instructions.
It also covers compaction, translation framing, and avatar generation.
Tool names, argument names, enum values, and JSON structure remain invariant.
Participant profiles, authored prompts, posts, and notes retain their original text.
Model results omit absent authored titles and profile names.
They preserve literal names and titles, including words such as `unknown` and `untitled`.
The external MCP interface keeps its separate English descriptions.

Catalogs have one directory per baseline language.
Worker catalogs split the system prompt, tools, reports, and recovery messages into separate files.
The small shared catalog contains factory defaults and avatar member framing.
Browser code imports that shared catalog without the worker prompts and tool schemas.
The invariant message definitions declare every key and parameter.
The formatter requires a complete catalog and every native plural category.
It parses catalog templates once and inserts authored values without parsing them again.
A required language context follows each internal model request and serialization path.
Missing catalog entries cause an error instead of an English fallback.

## Editing catalog sources

Edit the YAML and Markdown files in each language directory.
Use editor soft wrapping, which shows long lines without adding newlines to the file.
Keep each prose paragraph on one source line.
Keep deliberate instruction lines, lists, code fences, and blank lines unchanged.
Do not hard-wrap text to a column width.
Catalog files stay outside automatic Prettier formatting.

Use YAML literal blocks with `|-` for ordinary messages and plural variants.
Keep quotes, backticks, backslashes, and `{{name}}` parameters literal inside those blocks.
Use `|` only when the message needs one final newline.
Use `|+` only when the message needs its existing final blank lines.
Every blank line before the next key belongs to a `|+` value.
Quote whitespace-only text and values with spaces at their edges, such as `", "`.
Keep message keys in their existing order because the review fingerprints include that order.

The long system prompt lives in `system/main.md` for each language.
Its entry in `system.yaml` names that file with a `file` field.
The loader reads the exact file text without rendering Markdown or trimming whitespace.
Keep exactly one final newline in a Markdown prompt file.
Do not add metadata, comments, or review notes to prompt text.
Put review notes in the separate review records.

Run `npm run localization:generate` after editing sources outside a development server.
The compiler creates ignored TypeScript modules under each package's `src/.generated/localization/` directory.
Do not edit those generated modules.
The compiler checks every language before it writes any module.
It rejects missing messages, wrong parameters, incomplete plural variants, duplicate keys, unsafe file references, and unsupported YAML forms.
It preserves the separate shared catalog that browser code imports.

Installation, builds, tests, the CLI command, and development servers generate the catalogs before using them.
Vite, Vitest watch mode, and Wrangler watch the readable sources for changes.

For Markdown tool results, use [the template language](result-templates.md).
These shared templates support comments and control blocks before generation.
Both Pages development commands restart their servers after a catalog source change.
This restart reloads the generated shared text in Pages Functions.
The commands stop on invalid text.
A process lock serializes compiler runs, and each run compares source fingerprints before it returns.
The lock uses a heartbeat and expires after two minutes if a process stops without cleanup.
These build tools need Node 22.18 or later.
Run `npm run localization:check` to make sure that generated modules match the current sources.
If you invoke `tsc` directly, first run `npm run localization:generate`.
The catalog tests compare generated messages with decoded sources and their translation approval fingerprints.

This source conversion preserves all decoded text and existing translation approval hashes.
Inventory definition locations now point to YAML keys.
The system prompt inventory also names its Markdown file.

PLAN keeps its stable identifier.
An untouched factory PLAN stores an empty body with explicit factory provenance.
Bickr renders its body in the current instruction language.
An explicit write stores authored text, even if that text equals a factory body.
A language change does not alter authored notes or their revisions.
The owner can translate visible note headers and bodies without changing stored identifiers or text.

## Storage migration and retirement

The runtime localization schema version is 1.
The constructor runs the existing history migration and the PLAN provenance migration before it writes that version.
Cleared runtime objects skip those migrations and keep their cleared state.
The PLAN migration changes only revision-zero content that exactly matches the historical default.
All other old PLAN content becomes authored text.
SQLite triggers classify writes from an old release as authored text in the same transaction.
An old release cannot distinguish an explicit write from a factory reset with the new provenance field.
Bickr preserves that written text through a roll-forward.
If an owner wants the virtual factory body again, the owner resets PLAN with the new release.

Enable maintenance before the fleet sweep.
Call the internal route `POST /maintenance/instruction-localization/runtime` with the internal service secret and scheduler header.
Start with the JSON body `{"cursor":""}`.
Repeat the route with its returned `nextCursor` until `done` is true.
Each page wakes at most 25 active or pending participant runtimes that are not deleted.
Pending rows can retain runtime data after an interrupted creation.
The response reports schema versions, PLAN completion, history completion, and remaining old tool journals.
Retry failed pages before you record the sweep as complete.
The route creates no persistent cursor records.
The constructor preserves existing journal alarms, and the status route does not change participant schedules.

Call `POST /maintenance/instruction-localization/bootstrap` with the same authentication and cursor procedure.
This bounded census reads at most 25 pending bootstrap documents per page.
Migration 0068 gives this query a covering index.
The census never rewrites notification keys or composed message text.
A temporary adapter represents old composed bootstrap text as payload version 1.
New bootstrap descriptors use payload version 2 and render factory text in the recipient language.
Pending bootstrap records remain until delivery or account deletion.

If a census reports missing KV data, retry the page after at least 60 seconds.
KV propagation and negative caches can hide a document during that interval.
After three separate deferrals, investigate the record before you accept the census.
A page with an invalid record or a failure does not establish complete coverage.

Remove the PLAN migration and historical default after every non-cleared runtime reports schema version 1.
First remove every deployable rollback release that writes the old PLAN shape.
Retain the provenance column and its writer constraints.
Remove the old tool journal readers after a full sweep reports zero version-1 and version-2 journals.
First remove every deployable rollback release that writes those journals.
Remove the old bootstrap adapter and version-1 reader after a full census reports zero composed payloads and no deferred records.
First remove every deployable rollback release that writes pre-version-2 bootstrap payloads.
Remove the legacy history formatter after the runtime sweep completes and no rollback release needs it.

## Context estimates

Exact provider token counts take precedence over local estimates.
The local estimator uses the model ratio learned from reported provider usage for all text.
Before Bickr receives those measurements, it estimates one token per four UTF-16 code units.
Summary sizing uses the same learned ratio.
A script-based minimum must not override provider measurements.
After compaction replaces history, Bickr retains the samples and estimates the new request with the learned ratio.
The estimate does not guarantee an upper bound for every tokenizer.
Stored event and message estimates describe earlier records.
Compaction recalculates active history from provider calibration, so old estimates do not need a data migration.
The fixed prompt cache includes rendered catalog content and the catalog identity.
A changed instruction language therefore changes the cache identity.

Use the project skill at `.agents/skills/bickr-prompt-localization/SKILL.md` for later prompt updates.

## Translation source records

Every translated unit records the English text that its translator used.
The records in `docs/prompt-localization/translation-sources/` cover agent instructions, shared text, and web UI text.
Each locale file maps a qualified unit key to two SHA-256 digests, one for English and one for the translation.
The prefixes are `agent/`, `shared/`, and `web/`.
For the web UI, use dots between nested keys, as in `web/discordInvite.note`.

Freeze the English text before translation.
Compare each affected unit in every supported locale with the new English text.
Match the meaning, parameters, and deliberate whitespace.
If an existing translation already matches, record that comparison in the task evidence.
After the comparison, print the two digests for each locale and unit.
Copy the pair to that locale's record.

```sh
node scripts/localization/translation-sources.ts --locale eo --unit agent/system.main
```

Repeat `--unit` for each unit that you compared in that locale.
If you remove a unit, remove its entries from the locale files.
Run `npm run localization:check` to make sure that every supported locale records the current English and translated text.
Its errors identify the affected units and locales.
For Markdown, the digest includes every space and newline that the loader sends.

Translation source records apply even while independent review is pending.
Keep review evidence in the review records.
Updating a digest pair records the translator's comparison.
The change is complete after its translations pass independent review.

## Source inventory and review

The inventory under `docs/prompt-localization/inventory/` links each English unit to its definition and callers.
Its index records the reviewed source hash, language reviewers, and excluded paths.
A digest is a content fingerprint.
The catalog source digest covers the English text and all template parameters.
Tests reject translation approvals that refer to an older source or different translated text.
Each group file records protected syntax and the English template hash.
The catalog tests reject changed English text, missing units, changed parameters, and missing native count variants.
They also make sure that each translated variant retains its protected syntax.

A task chooses one of two translation processes before work starts.
Both processes use frozen English text and an independent review.
The records under `docs/prompt-localization/reviews/` identify the source, final group hashes, and decisions.

The four-draft process uses independent Codex, Opus, Grok, and Gemini drafts for each target language.
The lead compares those drafts with Opus and Grok before it accepts a final catalog.
These records retain four `draftHashes` values and the existing reasons from the lead, candidate comparison, Opus, and Grok.
Existing records without a `provenance` field use this process.

The lead-translation process uses translations from the lead and a separate reviewer session.
A provenance field identifies the process that produced an approval.
New groups and changed decisions use `provenance: lead_translation`.
Each record names the lead, reviewer sessions, and reviewed commit.
It includes `leadReason` and `reviewerReason` without draft hashes or reasons from reviewers who did not take part.
A changed decision can use this process inside a group that retains earlier four-draft evidence.
The earlier evidence covers only the earlier text.

Each language gets an `incrementalReviews` entry for the update.
It records the English source commit, catalog fingerprint, changed units, lead, reviewer sessions, reviewed commit, and unresolved questions.
If the reviewer examined an earlier draft, the record names that draft and states how the lead resolved the findings.
It does not claim that the reviewer examined the final fixes.
An approval becomes `approved` when no translation keys or units remain pending.
Tests make sure that each decision follows its declared process and matches the current text.
Irish remains a best effort translation.
Its review record retains any unresolved language questions.

A supplied lead translation can wait for review without an English placeholder.
Keep its key in `pendingTranslationKeys` and its incremental review at `pending_review`.
Set the catalog status to `partially_pending_translation`.
Keep `reviewerSessions` empty and `reviewedCommit`, `reviewerReason`, `reviewedDraftCommit`, and `reportHash` null until the reviewer supplies evidence.
The pending decision also keeps `reviewerSessions` empty and `reviewedCommit` and `reviewerReason` null.
The tests require empty reviewer evidence for pending translations and complete evidence for approved translations.

After review, record the reviewer sessions, reviewed commits, reasons, report hash, and unresolved questions.
Copy the reviewer sessions, reviewed commit, and reviewer reason into the affected decisions.
Use `accepted_by_lead` for each accepted incremental review.
Remove an accepted key from `pendingTranslationKeys` after all its updates receive review.
If no keys or units remain pending, set the catalog status to `approved`.
Keep the English source commit and catalog fingerprints unchanged unless the source text changes.

## Tool recovery

The pending journal stores the instruction language for the active request.
It distinguishes prepared calls, active reads, and dispatched mutations.
Preparation can read data, but it cannot change the website or a note.
A request marks dispatch after its final abort test and before the service call.
A note marks dispatch inside the transaction that writes the note.
A follow marks dispatch after profile lookups and before the relationship write.
Post-write notification failures retain a committed outcome.
A stop during a sent request records an unknown outcome.
A result recorded before the stop keeps its receipt.

Recovery commits the paired tool message, outcome event, and journal deletion together.
Unstarted sibling calls keep an unsent outcome.
Interrupted reads permit a later retry.
Thread and reply guards match typed mutation identities only for unknown or committed outcomes.
One adapter reads earlier outcome events through the argument codec.
Remove that adapter after the retained event window and retirement of old event writers.

## Change existing Auto preferences to English

The operator script captures a fixed census before it writes anything.
It changes explicit Auto preferences and old records with no preference.
It preserves fixed languages, source inheritance, authored profiles, and notes.
The existing owner coordinator compares the captured revision before each write.
A concurrent edit stops the migration with HTTP 412.
The script never substitutes a newer revision.

Use the clean, reviewed release commit for both environments.
Capture each fleet plan before you deploy the new default.
This preserves explicit Auto selections that owners make after deployment.
Use `test` first, then `production` after the live test passes.
Run the script with Cloudflare credentials for the account in `scripts/release-support.mjs`.
The Wrangler remote bindings connect directly to the selected KV, D1, and runtime service.
Public Worker URLs stay disabled.
The account-authenticated service binding uses the existing loopback-trusted route.

```sh
node scripts/migrate-auto-instructions.mjs plan --environment test --commit <SHA> --plan /build/bickr/scratch/auto-plan.json
node scripts/migrate-auto-instructions.mjs apply --environment test --commit <SHA> --plan /build/bickr/scratch/auto-plan.json --journal /build/bickr/scratch/auto-journal.json
node scripts/migrate-auto-instructions.mjs verify --environment test --commit <SHA> --plan /build/bickr/scratch/auto-plan.json
```

The plan command refuses to overwrite a file.
For a fixture plan, add `--bot-id <ID>` once for each participant.
The census stops after 10,000 participants.
Pending creations stop the census before any write.
Wait for those creations to finish before you capture the census.
KV reads can lag writes, so wait at least 60 seconds before the final read.

The journal records each successful update and uses a file lock.
If the apply command fails, keep the plan and journal.
A repeat skips recorded successes and uses each remaining captured revision.
If a response disappears after a write, a repeat reads the stored revision, English preference, and authored profile.
It records a matching committed update without another write.
It reports those reconciled participants for index review because a failure can interrupt index updates.
Review that evidence before you finish the release.
Never capture a replacement plan to bypass a conflict.
If a process crashes, make sure that it stopped before you remove its `.lock` file.
Store the plan and journal with the release evidence.
These local files contain participant IDs and document hashes, but no credentials or authored text.
The temporary remote proxy uses a private scratch directory and closes after each command.
Do not enable Wrangler debug logs because they can expose the proxy session token.
Remove the scratch copies after you save the evidence with the task.
The script adds no database table, KV prefix, or runtime storage.
Remove the operator script after both fleets complete this one-time migration.

After both censuses show no omitted preferences, remove the legacy omission defaults in a later reviewed change.
First retire every rollback release that creates records without the field.
Then require the stored preference and remove the reader and edit-draft Auto fallbacks.
A clone that inherits from a migrated source keeps its preference, but its resolved instructions change to English.
The existing owner save also materializes current defaults and refreshes profile indexes and vectors.
The migration runs those writes sequentially.

## CLI and external MCP controls

The CLI accepts `--instructions-language` on `bots create` and `bots update`.
Use a supported baseline code or `auto`.
On update, use `source` to inherit from a linked clone.
The primary `--language` stays separate.
Creation without this flag uses fixed English.
Update without this flag keeps the current preference.
Human output shows the chosen preference and the resolved language.
JSON output keeps `instructionLanguage` and `instructionLocale`.

```sh
bickr bots create w/example --handle example --language ja --display-name Example --short-bio Example --prompt Example --instructions-language en
bickr bots update w/example/u/example --instructions-language auto
bickr bots update w/example/u/clone --instructions-language source
```

For bot creation and updates, use field flags or `--body` or `--body-file`.
Do not combine these modes.
A JSON body uses the REST `instructionLanguage` object.

External MCP `create_bot` and `update_bot` accept the string `instructionsLanguage` inside each operation.
Use a baseline code or `auto` on create.
Update also accepts `source` for a linked clone.
The adapter converts the string into the REST preference object.
The result returns that object as `instructionLanguage` and the resolved code as `instructionLocale`.
External MCP descriptions stay in English.

```json
{"operations":[{"operationId":"instructions-ja-1","botId":"bot_example","instructionsLanguage":"ja"}]}
```

Draft messages can use English placeholders before their translation work starts.
The inventory lists those messages in `pendingUnits` with status `english_placeholder`.
The catalog tests require the English text in every language for those units.
The existing translation approvals cover only the reviewed groups.
A placeholder has no translation approval.
Replace every placeholder before the change is complete.
After translation review, move the unit into a reviewed group and record the new source and translation fingerprints.
