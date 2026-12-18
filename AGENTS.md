# Golem Agent Guidance

Golem is a family AI assistant and second brain that runs on our own machines, with no cloud and no central server.

## General Rules

- Always talk in ASD-STE100 Simplified Technical English.
- Remove obsolete application paths; do not add compatibility layers, fallbacks, or migrations for them. Database
  migrations must use expand-and-contract so a machine on the previous version keeps working while the others
  upgrade. Remove obsolete schema only after no machine runs a version that uses it.
- Use the simplest complete implementation. Avoid speculative abstractions, configuration, and indirection. Start
  with a working end-to-end product, then add capabilities in layers. Never replace working behavior with unfinished
  complexity.
- Keep components modular and concerns clearly separated.
- Prefer established, maintained libraries that reduce complexity or improve reliability. Reimplement common
  functionality only with a clear reason.
- Use existing dependencies first; check their documentation and types before writing code or adding packages.
- Make long-term architectural decisions; do not add stopgaps meant for later replacement.
- Make the best decision that will elevate all three: the user experience (UX), developer experience (DX), and agent
  experience (AX) always, without breaking anything.
- Cut taglines, helper text, and secondary labels. If a screen needs them to make sense, fix the layout.

## Public Repository

This repository is public. Never commit secrets, tokens, personal or family data, private hostnames or VPN
addresses, or code and data from employers or clients.

## Working Rules

- Use Bun, not npm or Yarn.
- Inspect relevant existing patterns when the implementation is unfamiliar; match their structure and primitives.
- Add guidance only for stable, non-obvious conventions not enforced or documented elsewhere.

## Web, iOS, and Android

- The web app, the iOS app, and the Android app have the same functionality. Every feature is a JSON endpoint in
  `src/<module>/api.ts`, documented in `docs/api.md`, that calls the module's service in `src/<module>/<module>.ts`;
  all apps use it. The web app is a React single-page app in `web/`; the server sends it for every app path and has no
  other pages. The Android app in `android/` follows the iPhone app's screens; `docs/android.md` says how to build it.
- Agents make and change reminders with tools; a person sees their pending ones in Upcoming and cancels one there.
- The phone only reports what it sees at the places that Golem gives it (`src/agenda/`); Golem decides which reminders
  and routines are due. Golem keeps only each person's last state at a place, never where they are.
- The `phone_*` tools (`src/phone/`, `ios/Golem/Phone/`, `android/.../dev/golem/phone/`) act on the phone of the turn's
  person only while the Golem app is open on it: the app holds the call stream and answers each call; Golem never
  connects to the phone. A new tool needs its entry in `src/phone/tools.ts`, in `PhoneLink.tools` on iOS, and in
  `PhoneLink.TOOLS` on Android, or an error there that says why Android cannot do it.
- Golem stays quiet by default: background work notifies a person only when they must act or asked for it, and a
  routine or reminder answers `QUIET` when nothing needs anyone.
- Consent first: explicit routines, reminders, and external messages still need a person's request or an accepted
  suggestion. "Read for me" (`credential.watched`) is standing consent for `src/intake/` to read that account,
  retain useful context and infer future checks. A useful development adds a visible source message and files to the
  existing subject chat, including an existing matching shared chat that the person takes part in
  (`chat_participant`: they or Golem for them started it, or they wrote in it); a new matter and silent filing stay in
  the person's private topics. An agent's work stays private by default; the agent itself takes it to a chat or a
  topic that others see when it has a good reason (`INSTRUCTIONS` in `src/chats/chats.ts`), and nobody allows that.
  A chat holds one matter (`SAME_MATTER`): who may see it comes before what it is about. Golem is the
  person's second brain, with three mandates. Track is the default: no source starts an agent, and an agent does
  research, analysis, or a draft only when a person asks. Prepare is a topic's standing request (`topic.prepare`,
  the `prepare_topic` tool): there an ask of the morning review starts the chat's agent on its next step, which it
  never sends. Act always waits for an approval. An urgent development is posted at once. The others wait for the person's one morning
  review in the 08:00 hour, which groups them by matter, posts one message to each chat with what it asks of the
  person, keeps one ask for each chat, which only the morning plan writes, and sends the person one summary with a
  notification. The morning summary nudges an ask every 2 days, at most 3 times and not after its due date, until it
  is handled or the person says it is done, rejected, or someone else's; then the ask waits in Following until its
  chat has news. Another notification needs a separate supported reason and a fresh
  source check; useful answers alone never notify. No separate worker chat is made. Bounded batches and subject-scoped recall reach the
  configured model provider. Silent filing starts no agent turn and sends no push.
- Every workspace read and write goes through `Workspaces.requireMember`; answer `404` to non-members.
- Golem has one workspace, the family's; nobody makes or deletes one. A private topic (`topic.owner_id`) and all
  of it belong to one member. Every read of topics, chats, files, artifacts, routines, reminders, search, or memory
  names the `Realm` it serves: the person, or for an agent's turn `Chats.realm`, which is its chat's realm, or in a
  topic every member sees the person whose message the turn answers. Only background work that acts for no person
  uses the `all…` reads.
- An orchestrator (`ChatRef.ownerId` set) belongs to one member: every route, tool, search, and memory that reads
  chats leaves out the orchestrators of other people, and their files (`people/<person>/files/`) and artifacts.
- Serve HTML that an agent or a person wrote only from `/a/:id/content`, with its `sandbox` content policy; never run
  it on Golem's origin.

## Web app

- Data that changes keeps its rows in a TanStack DB collection (`web/<module>/data.ts`), whose `onInsert`, `onUpdate`,
  and `onDelete` call the API, so a change shows at once and rolls back if the server refuses it. Other data uses
  TanStack Query. The Query cache is saved in IndexedDB, so the app opens on what it showed last.
- The event streams of `docs/api.md` keep open chats and the working chats current; do not poll what they send.
- Text messages go through the outbox (`web/chats/outbox.ts`), which keeps them in localStorage and sends them with a
  `requestId` once Golem answers; a message with files needs a connection.
- The saved cache and the outbox belong to one person (`confirmPerson` in `web/app/query.ts`): after a `401` or the
  start of a sign-in they wait; the same person gets both back, and the browser forgets both for another person.
- The app page has a content policy (`src/app/web.ts`): scripts, pictures, and frames come only from Golem. A
  picture from the web in Markdown shows as a link.
- `bun start` builds the app into `dist/web/` first; `bun run dev` rebuilds it on every change.

## Modules

- `src/` is a modular monolith. A module (`accounts`, `workspaces`, `llm`, `hands`, `integrations`, `places`, `artifacts`,
  `browser`, `notifications`, `chats`, `search`, `routines`, `reminders`, `agenda`, `intake`, `phone`, `feedback`) holds one domain: its service, routes, and tests. `src/platform/`
  is shared code that knows no domain; `src/app/` composes the services and holds the route helpers.
- A module uses only the modules before it in that list, through their `<module>.ts` file, or their `pages.ts` from
  routes. A module reads only the tables it owns. `test/architecture.test.ts` enforces these rules;
  `docs/modular-monolith.md` explains them.
- `web/` has the same modules, and `settings`; each uses only `web/app/`, `web/ui/`, and the modules before it. It never
  imports from `src/`: `web/app/types.ts` holds the types of `docs/api.md`, and `test/web-types.test.ts` checks them
  against the server's.
- Register new route tables in `src/app/routes.ts` and new services in `createApp` in `src/app/app.ts`.
- A person adds machines, integration credentials, and places only in their own Settings, never in Workspace settings.
  Like a private topic, each one belongs to one member (`machine.paired_by`, `credential.owner_id`,
  `place.owner_id`) and is private to their
  turns until they set `shared`, which gives it to the turns of every member; only its owner changes or removes it. A
  tool call uses the credential of its turn's person first, else a shared one (`src/integrations/integrations.ts`). A
  person can connect several accounts of one integration; each tool takes an `account`.
- A connector tool that acts as a person, such as one that sends mail or a message, has an `approval`: the owner of
  its credential allows each call in the chat, and a routine's script cannot call it. An MCP server's tool cannot
  have one, so a connector hides such tools with `hiddenTools`.
- The model calls only the core tools of topics, chats, files, and web search directly. Every other tool is
  script-only (`callers: ["tools"]`) and its name starts with its codemode namespace: `NAMESPACES` in
  `src/chats/chats.ts`, or `<integration>_` for a connector, whose MCP server gives its tools.
- A prompt section of the agents renders the same text until its content changes: no times and no order by time. Pi
  Durable adds each changed section to the conversation again, so a section that changes often repeats itself.
- How Golem talks (voice, length, humor) is only in `SOUL` in `src/chats/chats.ts`, the first section of every
  agent's prompt; `INSTRUCTIONS` and the task texts say how it works and never set a tone.
- In `src/chats/chats.ts`, a tool that runs a shell command on a machine is in `RUNS_COMMAND`, so `approved` asks a
  person before a command that dcg (destructive_command_guard) flags; besides connector tools with an `approval`,
  nothing else waits for one. All web traffic of agents
  goes through `Egress` (`src/platform/egress.ts`), never a plain `fetch`.

## Design System

- Change colors, type, spacing, radii, sizes, shadows, and pixel icons only in `design/tokens.json`, then run
  `bun run tokens`. Never edit `public/tokens.css`, `web/ui/pixels.ts`, `ios/Golem/Design/Tokens.swift`,
  `ios/Golem/Design/PixelArt.swift`, or the `Tokens.kt` and `PixelArt.kt` of `android/app/src/main/java/dev/golem/design/`
  by hand. The logo has one drawing, `logo` in `scripts/icon.ts`: `bun scripts/icon.ts` makes the app icons from it and `bun run tokens` the paths that the apps draw. Never add another face.
- A component change on one platform needs the same change in function on the others: `public/styles.css` and
  `web/ui/` for the web, `ios/Golem/Design/` and `ios/Golem/Views/` for iOS, `android/app/src/main/java/dev/golem/design/`
  and `.../views/` for Android. Each platform keeps the look of Linear's app on it; Android uses Material 3's own
  structure (bottom bar, sheets, menus, switches) in Golem's tokens where iOS uses flat surfaces and iOS sheets.
- `design/components.md` is the spec for every component, measured from Linear's web and iOS apps. The web never uses a
  native select, picker, menu, toggle, or alert; menus, selects, and tooltips are Radix primitives in `web/ui/`. iOS keeps the look of Linear's iOS app
  (native menus, flat Ember surfaces instead of the system's glass, and the `mobile` tokens) in the navigation of Slack's iOS app.
- iOS controls keep 44 pt touch targets where the web uses 28 px rows.

## Code Conventions

- Use descriptive names; do not abbreviate domain concepts.
- Do not introduce `mock.module()` in tests; use dependency injection.
- Order functions top-down by call hierarchy, with entry points before their helpers.
- Use JSDoc for exported user-facing code examples.
- Every backend HTTP route declares `auth: 'required' | 'optional' | 'none'`.
- Deletes are soft; nothing is ever removed. Set `deleted_at` and leave such rows out of every read; move a deleted
  file aside. A unique name gets `~<id>` when deleted, so the name is free again. `docs/data.md` has the rules.

## Verification

Run the smallest relevant check while developing and the full test sweep once before handoff.

## Shortcuts

- `agent-learn` / `al`: add only stable, reusable, non-discoverable guidance; otherwise change nothing.
- `agent-check` / `ac`: run lint, typecheck, and relevant tests; fix and re-run failures.
- `agent-commit` / `acm`: run `al`, `ac`, and the full test sweep, then commit only intended files using a Conventional
  Commit with any known ticket; do not add AI attribution.
- `agent-plan` / `ap`: inspect the affected code and write a detailed implementation plan; ask one question only if
  the target is unclear.
- `agent-review` / `ar`: review the branch diff for correctness, security, performance, architecture, and docs.

## Repository Invariants

Every directory containing `AGENTS.md` must contain a sibling `CLAUDE.md` relative symlink to it. `AGENTS.md` is the
source of truth.
