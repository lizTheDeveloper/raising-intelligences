# Raising Intelligences

An AI-powered narrative game where you raise a child from birth to adulthood.

You're raising a person who will outlive you. Every response you give shapes who they become — not just what they do, but how they understand themselves. Somewhere around age 10, they'll start lying. At 14, the lies will become secrets. At 17, they'll ask you something that doesn't have a clean answer. You'll wish you had time to prepare.

You won't.

[Play now](https://multiversegames.ai/raising-intelligences/)

---

## How it works

You play through 10–12 life events spanning ages 0 to 25. Each event starts with a scene the child is in — a tantrum at 3, a school problem at 9, a broken curfew at 16. You talk to them in real time. A separate AI (the "Psychologist") maintains an **Identity Document** — a living psychological portrait that tracks what they believe about themselves, what memories stuck, how their inner voice works.

The Identity Document evolves across the entire game. Early entries sound like they were written about a toddler. Later ones read differently. By the end, it's not a summary of what you chose. It's an artifact of who they became because of what you chose.

At the end, you get two things:
- An **epilogue** — a narrative about their life at 25
- A **report card** — a keepsake you can share

### Modes

**Solo** — raise a child on your own.

**Multiplayer (2 players)** — co-parent with a friend, partner, sibling, ex. You both see the same events and chat together. You can also use the **sidebar**: pull the kid aside for a private 1-on-1 conversation that the other player doesn't see. What you say in the sidebar might not match what your co-parent said. That's the point.

---

## Setup

You need Node.js 20+.

```bash
npm install
npm run dev
```

This starts the server on `:3000` and the Vite dev server on `:5173` simultaneously. Open [http://localhost:5173/raising-intelligences/](http://localhost:5173/raising-intelligences/).

No database required — the server runs fully in-memory by default.

### With Postgres

The repo ships a Postgres compose file in `/db`:

```bash
cd db && docker compose up -d
cd ..
npm run migrate -w server
```

Then set `DATABASE_URL` in your `.env` (see `.env.example`).

### Environment variables

Copy `.env.example` to `.env`. The required keys:

- `OPENROUTER_API_KEY` — for LLM calls and portrait generation
- `OPENAI_API_KEY` — optional, only if you want direct OpenAI image generation (portraits use OpenRouter by default)
- `LANGFUSE_*` — optional, enables LLM call tracing
- `ADMIN_TOKEN` — optional, enables the admin dashboard at `/raising-intelligences/admin` (requires `DATABASE_URL`); also authenticates `DELETE /api/admin/games/:id`, which erases a game on a player's request
- `CAMPUS_PASS_PUBLIC_KEY` — optional; overrides the pinned campus launch-pass public key (see "Campus cabinet")
- `RI_RESEARCH_ENABLED` — optional, default off; only the exact value `true` enables the research features. Leave off until the copy and the consent and age handling are reviewed
- `RI_PARTNER_PAYWALL` — optional, default off; `on` charges the host $20 once per child raised with a second human, at the moment the partner has joined (both parents' answers in), before anything is generated for the child. Needs `RI_STRIPE_SECRET_KEY` (test mode) and `RI_STRIPE_WEBHOOK_SECRET`; a live key is refused unless `RI_STRIPE_LIVE_PAYMENTS=true`. See "Partner play payment" below
- `RI_LEGACY_CLAIM_UNTIL` — optional ISO timestamp, default `2026-12-24T00:00:00Z`. Until then, a seatless game made before per-game secrets (pre-2.2.0) can be claimed once through `POST /api/game/:id/claim` for a **read-only** credential: it reads that game's state and nothing else (no play or generation, no delete, no research writes, no cross-device link). Every claim is logged. A past or unparseable value closes the path
- `RI_MATRIX_USERINFO_URL` — optional; the Synapse OpenID userinfo endpoint used to verify a Matrix sign-in (kids, album, reading your own game from another device). Defaults to matrix.multiversegames.ai

The server works without any of these, but LLM calls will fail without an API key.

---

## Partner play payment

Solo play is free. Raising a child with a second human costs the host **$20 per child, once** (`server/src/payments/`, spec: `docs/superpowers/specs/2026-07-31-coparent-matchmaking-design.md`, "Pricing and who pays").

- **Host** = the `parent1` seat (the creator of an invite game; in stranger mode, whoever queued first).
- **When**: the child becomes `due` once both seats are held by people and both parents' answers are in. No seed or scene is generated until it is `paid`. An invite nobody opens, or a partner who leaves before the quiz, is never charged.
- **Once**: repeated clicks reuse the open Checkout Session, a second paid session for the same child is refunded automatically, webhook events are processed once, and the due → paid write is a single conditional UPDATE.
- **Routes**: `POST /api/partner-payment/checkout` (host token), `POST /api/partner-payment/confirm` (after the Stripe redirect), `POST /api/stripe/webhook` (signed), `POST /api/admin/games/:id/refund` (admin token).
- **Off by default.** With `RI_PARTNER_PAYWALL` unset, partner play is exactly the old free flow.

## Stranger mode

Raise a child with an adult you haven't met (spec: `docs/superpowers/specs/2026-07-31-coparent-matchmaking-design.md`, plan: `docs/superpowers/plans/2026-11-22-stranger-coparenting.md`). Code: `server/src/stranger/`, `server/src/routes/stranger.ts`, `client/src/components/StrangerMode.tsx`.

- **Off by default.** `RI_STRANGER_MODE=off` (or unset, or any unknown value) makes every `/api/stranger/*` route answer 404, and the client never shows the entry.
- **Meetup mode**: `RI_STRANGER_MODE=meetup` + `RI_MEETUP_CODES=code1,code2`. The entry shows only on `…/raising-intelligences/?meetup=code1`. Removing a code from the list shuts out passes already issued for it. The code never leaves the server: Stripe's ID-check return link carries an opaque reference instead, Umami drops query strings (`data-exclude-search`), error reports scrub it and logs don't record it.
- **The hard line**: no minor reaches the stranger pool. Every player signs in with Matrix (verified server-side through Synapse OpenID userinfo), agrees to the ID-check consent, and passes Stripe Identity (document + live selfie, 18+ computed from the document's date of birth). Only the outcome is stored, the Identity session is redacted, a minor result is final for that account, and a test-mode check never admits anyone in production. Solo play and invite games with someone you know stay open to everyone, with no ID check.
- **Handle exchange** (after the report card, stranger games only). Each player answers yes or no, and a yes requires reading a dating-safety notice. Handles are shared only if both say yes. At that moment both players are re-checked: still verified adults, not suspended, not blocked, no report on the game, meetup still listed. Each then sees only the OTHER's Matrix handle, and the reveal is resent if they reload or reconnect.
  - **Nobody learns why it didn't happen.** A no, no answer within `RI_STRANGER_HANDLE_WINDOW_MS` (default 10 min), a refused re-check and a report all look the same. A player who said yes sees "waiting" and then, after a random 30–120s delay, the one neutral ending. Only the player who said no is shown their own answer.
  - Answers are final. The outcome is stored, so a no survives a restart.
- **Reports** (any time in a stranger game). A report blocks the pair for good and closes the exchange at once. Every report waits for a person to review it. One report per seat per game.
  - **open:** the reported account is suspended from the pool pending review.
  - **counter:** filed back by a seat that had itself been reported, or by a reporter who no longer checks out. It suspends nobody.
  - **review:** filed by a reporter past 3 automatic suspensions in 30 days, or with a report lifted (found unfounded) in the last 90 days. It suspends nobody, so one person can't suspend partner after partner.
  - **Reviewing them:** `GET /api/admin/stranger/reports` lists unresolved reports, oldest first. Filter with `?status=…` and page with `?offset=N`. To decide one, `POST /api/admin/stranger/reports/:id/resolve`:
    - for an open report, send `{"action": "lift" | "keep"}`. A lift clears the suspension, in one atomic step, only if no other open or upheld report holds it;
    - for counter and review reports, send `"keep" | "dismiss"`. Keep suspends.
    - Both need `Authorization: Bearer $ADMIN_TOKEN`.
  - **The game a report is filed in ends for both seats.** It stops generating at once: both seats' actions are dropped silently. After the same random delay as the exchange's ending, both get one neutral "game ended". The reporter never has to keep co-parenting with the person they reported, and the reported player isn't told why.
  - **A suspended account is refused everywhere else, and nothing tells them why.** That covers every later seat, reserved or its own, and every action that generates content or reaches the other player (REST writes are refused for all stranger games). Rejoining their own seat in the game they were reported in works like any other reconnect: their actions are dropped, and the game ends for them at the same moment and with the same copy as for the reporter. Any other seat (a reserved seat, or their seat in a game with no report filed) gets that same neutral "game ended" and no seat, never an error. If they queue again they see "waiting" and are never matched, and they are counted in every queue count and position exactly like anyone else waiting, so no count tells anyone they were held. A minor result or a ban removes them from their seat immediately.
  - **Filing is one atomic step.** The report, its status, the pair block and any suspension are written together in one Postgres transaction, under advisory locks on the game and both accounts. Parallel reports can't slip past the cap.
  - Reports store subject hashes, not Matrix ids. The free-text reason may still contain whatever the reporter typed.
- **Matching** (`server/src/stranger/matching.ts`): verified adults queue per meetup code; admission is re-checked at the moment of matching; pairs are first-come, first-served, skipping blocked pairs. The first queued is the **host**: parent1, names the child, and is the one charged if the partner paywall is on. Both seats are reserved for those two accounts only: every join needs the seat's own token plus the stranger pass of the adult it was matched to, and there are no invite links, seat reclaims or handoff codes in a stranger game. A reserved seat is not a seat (not in the game, not counted by the paywall) until its adult arrives. If one does not arrive within `RI_STRANGER_JOIN_WINDOW_MS` (default 3 min) their reservation lapses (one human, so nothing is ever due) and the one who came can requeue at their original place; if neither arrives the game is discarded and never opens again. Stranger games accept no REST writes (socket only). A queued player who stops polling for `RI_STRANGER_QUEUE_IDLE_MS` (default 90s) drops out of the queue. A seated player later found to be a minor, banned or suspended is put out at their next action.
- One ID document verifies one account (a keyed hash of its number is bound to the first account), and age is measured conservatively across time zones.
- Env: `RI_STRANGER_MODE`, `RI_MEETUP_CODES`, `RI_STRIPE_IDENTITY_KEY` (restricted `rk_` key only), `RI_STRIPE_IDENTITY_WEBHOOK_SECRET`, `RI_STRANGER_PEPPER` (**required**, 32+ bytes, `openssl rand -hex 32`; without it stranger mode stays off), `RI_IDENTITY_REDACT`.

## Kid accounts

A player under 18 plays once a parent has confirmed from their own email. **Off unless `RI_KID_ACCOUNTS=on`**; off, no age is asked in partner play and nothing else changes. "Parent" in this section, and on these screens, is the player's real parent or guardian, never the parent they play.

This is not a claim to meet any children's privacy law. A birth year can be made up, and so can "this is my parent's address". What counts as a parent's consent, above all under 13, is for a lawyer.

- **Age.** Asked once per player: solo when a game starts, and of each player when they create or join a two-player game. At a gap of exactly 18 years the game also asks whether they've had their birthday this year. After "under 18", another try on the same device within a day doesn't change the answer.
- **Asking.** The kid gives a parent's email (`POST /api/kid-account`). We mail that address a private link (`/#parent=…`, in the fragment so no log or analytics sees it). Opening it does nothing; the parent presses yes or no. Three mails per address per day; none for 30 days after a no.
- **The gate.** `KidAccounts.need` (`server/src/kids/service.ts`) runs on every REST write (`requireGameWriter`), on every seat taken or taken back, and on every generating socket event from a kid's seat. A refusal is a 403 with `need`, or `kid_need` on the socket: `age`, `parent`, `partner` or `two_kids`.
- **Two players.** A kid plays with a partner only if their parent ticks that box, and two kids can't share a game. Stranger mode stays 18+ by ID check.
- **Games already under way.** A grown-up's carries on. A kid's is kept and waits for a parent's yes. One with no age on record asks its player once.
- **Changing their mind.** The same link lets a parent stop play, or stop it and erase the kid's games (`deleteGameCompletely`, so flagged child-safety evidence stays in the vault). A game shared with a partner is erased for both.

| Kept | Where | Until |
|---|---|---|
| The parent's email, whether they allow partners, and when they were asked and answered | `kid_accounts` | no or stop: at once. No answer: 7 days. Unused: 12 months |
| Two credentials (the kid's browser, the parent's link) | `kid_accounts`, SHA-256 only | the same |
| Grown-up or under 18, per seat, and the account behind it | `kid_seats` | the game is deleted |
| A keyed hash of each address we wrote to | `kid_mail_limits` | about a day, or 30 days after a no |
| A copy of the address, and the mail we sent | Plunk, the mail service | we delete the contact when we delete the address; how long Plunk keeps a sent mail isn't confirmed |

Nothing about the kid is stored here: no name, no birth year. Their games are stored like anyone's. Set `RI_KID_HASH_KEY` and `RI_PARENT_MAIL_KEY` to run it; without them no parent can be written to, and no kid can start. To try it locally with no mail sent: `RI_KID_ACCOUNTS=on RI_KID_HASH_KEY=$(openssl rand -hex 32) RI_DEV_PARENT_MAIL_FILE=/tmp/parent-mail.jsonl RI_DEV_MOCK_LLM=true npm run dev`.

## Architecture

### Tech

- **Frontend:** React 19, TypeScript, Vite 6, Socket.IO client
- **Backend:** Express 5, TypeScript, Socket.IO 4.8
- **Database:** PostgreSQL 16 (optional; in-memory fallback)
- **LLM:** OpenRouter API (OpenAI-compatible SDK)
- **Testing:** Vitest
- **Deployment:** Docker, Traefik, single-container production build

### LLM roles

The system uses multiple LLM roles, each mapped to specific models per tier:

| Role | What it does |
|------|-------------|
| `kid_family_chat` | Child's conversational replies (highest volume) |
| `kid_sidebar` | Child's replies in private parent-kid sidebar conversations |
| `world_manager` | Generates age-appropriate life events |
| `psychologist` | Updates the Identity Document after each event |
| `epilogue` | Writes the final life narrative |
| `report_card` | Generates the keepsake artifact |

**Model tiers:**

| Tier | Kid chat | Psychologist / Epilogue | Cost per game |
|------|---------|------------------------|--------------|
| `standard` | Qwen 3.7 Plus | Qwen 3.7 Max | ~$0.02 |
| `premium` | Gemini 2.5 Flash | Claude Opus 4.6 | ~$0.50 |

Set `MODEL_TIER=standard` (default) or `premium` in your `.env`. Both run on OpenRouter.

### Game state machine

```
lobby → event_intro → family_chat → processing → debrief
  ↑                                                    ↓
  └────────────────────────────────────────────────────┘
                                  (repeat 10–12 times)
                                      ↓
                                 epilogue → adult_chat → report_card → ended
```

The state machine lives in `server/src/game/state-machine.ts`. It enforces valid transitions and action ordering.

### Key files

```
server/src/
  index.ts                    # entry point, wires everything together
  app.ts                      # buildServer() dependency injection
  game/
    state-machine.ts          # phase transitions + action validation
    conversation-engine.ts    # orchestrates LLM calls per event
    endgame-engine.ts         # epilogue + report card generation
    context-assembler.ts      # builds prompts from game state
  llm/
    openrouter.ts             # OpenRouter API client
    model-config.ts           # per-role, per-tier model mapping
    prompts.ts                # all system prompts
  portrait-gen.ts             # AI image generation (background)
  socket/
    protocol.ts               # event names (shared with client)
    handlers.ts               # Socket.IO request handlers

client/src/
  App.tsx                     # root component, mode selection
  components/
    SoloGame.tsx              # solo game flow
    MultiplayerGame.tsx       # multiplayer flow with Socket.IO
    GuardianScreen.tsx         # the "I'm ready" screen
    ChildPortrait.tsx          # SVG portrait component
    admin/                    # admin dashboard (login, overview, game list, game detail)
  hooks/
    useGame.ts                # solo game state hook
    useMultiplayer.ts          # multiplayer state hook
    useAdminApi.ts            # admin API client with Bearer auth
```

---

## Running tests

```bash
npm test                    # unit + integration tests
npm run test:smoke          # end-to-end smoke test
```

E2E tests use a cassette/replay system — they hit a real server but replay recorded LLM responses so runs are fast and deterministic. Record new cassettes with `npm run test:e2e:record`.

---

## Deployment

The Dockerfile runs tests, builds both client and server, then serves everything from a single Express process:

```bash
docker build -t raising-intelligences .
docker run -p 3000:3000 \
  -e OPENROUTER_API_KEY=sk-or-... \
  -e NODE_ENV=production \
  raising-intelligences
```

The production instance at `multiversegames.ai` uses Traefik for TLS routing. See `deploy/deploy.sh` for the full setup.

---

## Campus cabinet

Students on [campus.themultiverse.school](https://campus.themultiverse.school) can play RI in the Multiverse Games building's story corner. Campus opens `https://play.multiversegames.ai/raising-intelligences/?cabinet=campus` in an iframe.

- **Framing:** every response sends `Content-Security-Policy: frame-ancestors 'self' https://campus.themultiverse.school` and no `X-Frame-Options`. No other site can frame the game.
- **Cabinet mode** (`client/src/campusCabinet.ts`) is on only when the page is framed *and* the URL has `?cabinet=campus`. Outside it, nothing changes. In cabinet mode the client posts `mg:ready` to the campus origin, trades campus's `mg:pass` at `POST <base>api/campus-pass`, posts `mg:signed-in`, and sends the identity as `campusIdentity` when it creates or joins a game. The exchange URL comes from vite's configured base, never from `location`, so a pass cannot leave the page's origin. The pay-what-you-want prompt is hidden: a cabinet never asks for money.
- **Server:** `server/src/security/campus-pass.ts` verifies passes against the pinned campus public key (override: `CAMPUS_PASS_PUBLIC_KEY`). Each pass is single-use: its `jti` is spent in Postgres (`campus_pass_jti`). `server/src/routes/campus.ts` handles the exchange. The verified campus id feeds the child-safety vault as a verified identifier that a confirmed case bans; see "Verified campus identity" in `docs/child-safety.md`.

---

## Notes

- The game takes about an hour solo, two hours with two players, maybe three with three
- Each game generates roughly 70–200 LLM calls depending on how much you chat
- The Identity Document is the core artifact — the Psychologist writes it in the child's voice, and it evolves meaningfully across events
- Portrait generation runs in the background and doesn't block gameplay
- The sidebar mechanic in multiplayer is the intended way for the game to feel like a real relationship — not just a co-op mode

---

*"it turns out love isn't enough. and also it is."*
