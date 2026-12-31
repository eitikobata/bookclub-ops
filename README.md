# bookclub-ops

Integrated operations core for a **fictional** subscription book-club company: three clubs, two markets (US and BR), one source of truth.

## The problem

Subscription businesses often run on disconnected tools: one for billing, one for support, an internal panel for fulfillment, and spreadsheets to glue them together. The symptoms are familiar:

- more copies promised than exist in the warehouse
- stock in the system drifting from the physical count
- plans that promise one thing while customers receive another
- a single customer change (like an email) requiring work in several systems
- webhooks processed twice
- support taking the blame for problems that started somewhere else

## The approach

**The entitlement is the source of truth.** "Customer C is owed title T in cycle N" is the record that subscriptions, inventory, fulfillment, support and reporting all read from or write to.

- **Inventory as a ledger.** Stock on hand is the sum of movements, each with a reason and a reference, so every discrepancy can be traced.
- **Concurrency-safe reservations.** Reserving a copy locks the title row. When stock runs out the entitlement becomes a backorder and an `OVERSELL` incident is raised immediately.
- **Versioned plans.** Subscribers keep the plan version they were sold.
- **One customer, many providers.** Billing (Stripe, Guru) and helpdesk (Re:amaze, Airys) are adapters with references back to a single customer record. What each one does today, and how far it was verified, is in [Integrations](#integrations).
- **Idempotent integrations.** Every webhook goes through one entry point guarded by a unique constraint.
- **Root-cause incidents.** Every operational cost (oversell, refund, reship, ticket, cancellation) is tagged with where it *surfaced* and where it *originated*. Reports show which sector generates cost, not which one receives complaints.

## System design

```mermaid
flowchart TB
  subgraph Providers["Providers (webhooks in)"]
    direction LR
    STRIPE[Stripe<br/>US billing]
    GURU[Guru<br/>BR billing]
    REAMAZE[Re:amaze<br/>US helpdesk]
    AIRYS[Airys<br/>BR helpdesk]
  end

  subgraph Ingest["Ingestion"]
    direction LR
    HOOKS["Webhook controllers<br/>signature check"] --> INBOUND[("Inbound events<br/>one row per provider event")] --> ADAPTERS["Adapters<br/>payload → billing / ticket facts"]
  end

  subgraph Core["Core domain (NestJS + Prisma)"]
    direction LR
    BILLING[Billing<br/>subscriptions,<br/>plan versions] --> ENT[Entitlements<br/>who is owed<br/>which book]
    ENT --> FUL[Fulfillment<br/>cycles, batches,<br/>packages]
    ENT --> INV[Inventory<br/>ledger of<br/>movements]
    FUL --> INV
    SUP[Support<br/>tickets, replies,<br/>answer queue]
    INC[Problems<br/>origin, owner, cost]
  end

  WEB[React console] --> CONSOLE_API[Console API<br/>roles, markets, demo sandbox] --> Core
  Providers --> Ingest --> Core
  Core --> PG[(PostgreSQL)]

  subgraph Workers["BullMQ workers (Redis)"]
    direction LR
    CAL[Calendar<br/>cycles, batches, dispatch]
    SIM[Simulator<br/>demo only]
    ALERTS[Alerts and<br/>weekly report]
  end
  Workers --> Core
  SIM -. signed Guru deliveries .-> Ingest

  SUP -. replies, notes .-> OUT_RE[Re:amaze API]
  ALERTS -.-> SLACK[Slack]
```

**A problem, from where it surfaced to where it is fixed.** A ticket or an event lands in one sector; the cause decides who owns it; the domain closes it when the cause goes away.

```mermaid
flowchart LR
  E[Event<br/>carrier lost a package,<br/>charge declined,<br/>address incomplete] --> R[Recorded with a cause<br/>and the sector it surfaced in]
  T[Customer writes in] --> C[Ticket classified<br/>by the customer's recent problems] --> R
  R --> O{Cause started<br/>inside the company?}
  O -- yes --> OWN[Owned by the sector<br/>that caused it]
  O -- no, a third party --> LAND[Owned by the sector<br/>it landed on]
  OWN & LAND --> Q[Sector's work list,<br/>oldest first]
  Q --> FIX[Fixed by a person<br/>or closed by the domain:<br/>valid address, restock,<br/>charge goes through]
  FIX --> REP[Overview: cost by<br/>where it started]
```

## Try it

Demo: **https://bookclub-api.eitikobata.com** (no sign-in: pick a point of view). Anything you change there is kept for you only, for 24 hours, so the next visitor finds the demo as it was. Package actions (send, send again, swap) run against the real data and are then undone: you see exactly what would happen. Replies to customers are previewed, never sent.

![Choosing a point of view, with stories to try](docs/screens/landing.png)

Five stories, about two minutes each:

1. **Answer the queue.** As *Support*, open "Answer next": one conversation at a time, with the customer's message, what billing and fulfillment say about them, a reply already drafted for the situation the records point to (in three wordings, so the helpdesk does not flag repeated text), the policies that apply and what to check before sending. Anything the records cannot fill stays marked and blocks sending. Send, and the next one opens.
2. **A package never arrived.** As *Support (US)*, open the Support queue, click the customer and ask Logistics, with a deadline. Switch to *Logistics*: the ask is at the top of their work list; answer it. Back as Support, the answer is on the customer's record.
3. **An incomplete address is holding a shipment.** As *Registration*, open the problem and fix the address. The held shipment is released and every problem caused by that address closes. As *Management*, Registration now has nothing to fix.
4. **A patron's pack is missing a book.** As *Support*, search a patron (the plan with the club's released books and every add-on included). On Shipments, start a new package with the books in stock and leave out the one that is not: it goes in the next box when a copy arrives. On Books, swap a book that has not left; on a delivered package, send one damaged book again.
5. **Why are members leaving?** As *Commercial*, open "Catalog and members": reasons are split into what a team can act on and what it cannot. Pick a title for a cycle that has none.

![Answer next: one conversation at a time, with the reply drafted from the records](docs/screens/answer-next.png)

![Management: where problems start and where they land](docs/screens/overview.png)

Each team opens on its own work list: what it has to fix, oldest first, and what other teams asked of it.

![A sector's work list](docs/screens/work-list.png)

The console opens on search. A customer opens as a page with a tab per record: registration and plan, payments, books (subscription, add-on bought or bonus), packages with every step from the batch to the door, conversations and problems. One tab shows what the member sees in their own area, so the team's answer always matches the member's page.

![Search by e-mail, name, tracking code or provider id](docs/screens/search.png)
![A customer's page: registration, plan and subscriptions](docs/screens/customer.png)
![Every package, with each step from the batch to the door](docs/screens/shipments.png)

![The member's view of the same customer](docs/screens/member-view.png)

## Integrations

Every provider talks to the core through an adapter that turns its payloads into the same billing or ticket facts, behind one idempotent entry point (a unique key per provider event). Status, without rounding up:

| Provider | Direction | What it does | Verified against |
| --- | --- | --- | --- |
| **Stripe** (US billing) | in | Paid and failed invoices, cancellations with the portal's reason; plan prices created in Stripe from our catalog | A real Stripe account in test mode, on the live deployment |
| **Digital Manager Guru** (BR billing) | in | Subscription webhooks: paid cycle, overdue charge, cancellation with the member's reason, expiry after a failed charge. Signature checked with Standard Webhooks, 5-minute replay window, Guru's retry table respected (401/422 final, 500 retried) | Guru's public documentation and signed sample deliveries. Every simulated Brazilian subscription in the demo goes through this adapter. Not yet a live Guru account (paid plans only) |
| **Re:amaze** (US helpdesk) | in and out | Conversations become tickets classified by root cause; agents reply, leave internal notes and close the conversation from the console, as themselves | The documented API and webhooks, with a stand-in server in the tests |
| **Airys** (BR helpdesk) | in | Conversations become tickets through an inbound contract defined here (Standard Webhooks signature). Airys configures webhooks per contract and has no public API, so replies are kept in the console and sent from Airys | The contract in this repository |
| **Slack** | out | Monday summary for management; alerts for an urgent ask between teams, an ask past its deadline and a costly problem, each sent once, with links into the console | Slack incoming webhooks, with a stand-in server in the tests |

Configuration is by environment variable: `STRIPE_*`, `GURU_WEBHOOK_SECRET`, `REAMAZE_BRAND` + `REAMAZE_LOGIN_EMAIL` + `REAMAZE_API_TOKEN` (+ `REAMAZE_WEBHOOK_SECRET`), `AIRYS_WEBHOOK_SECRET`, `SLACK_WEBHOOK_URL` (+ `SLACK_ALERTS=off`, `APP_URL` for links). An adapter without its variables answers 503 and the rest of the system runs.

## Design decisions

- **Stock is a ledger, never a number.** On hand is the sum of movements, each with a reason and a reference. A discrepancy can always be traced to the movement that caused it.
- **The last copy cannot be sold twice.** A reservation locks the title row (`SELECT … FOR UPDATE`) inside the transaction that counts what is available. Running out is an event: a backorder and an `OVERSELL` problem, served first-come when stock arrives.
- **Every webhook is applied once.** A unique (provider, event id) row claims the event before the handler runs; a failed event keeps its error and is reprocessed on the provider's retry.
- **One business clock.** Every business timestamp comes from one clock, which the simulator pins to its simulated day, so reports by period mean the same for real and simulated data.
- **The demo is deterministic.** The simulator draws from seeded random streams keyed by what is being decided, so a run can be replayed and is tested against business invariants (stock never negative, one payment one cycle, every problem charged to the right sector).
- **A public demo that nobody can break.** Visitors' changes live in a 24-hour sandbox; actions that touch shipments run for real inside a transaction that is then rolled back, so the visitor sees the real outcome, including the real errors.
- **Problems are owned by where they started.** The owner is the sector that caused a problem, or the one it landed on when a third party did; the domain closes what it fixes by itself (a valid address, a restock, a charge that goes through).

## Where to look in the code

- `src/entitlements/entitlements.service.ts`: the reservation and its lock.
- `src/integrations/inbound-events.service.ts` and `src/integrations/guru/`: idempotent ingestion and a full adapter, signature to billing facts.
- `src/fulfillment/shipment-ops.service.ts`: support's package actions, including the guest rollback.
- `src/support/assist.service.ts`: the answer queue: which situation the records point to, the draft, and the checks.
- `src/simulator/simulator.service.ts` and `test/simulator.spec.ts`: the simulated company and the invariants it is tested against.
- `src/incidents/incidents.service.ts`: how a problem gets its origin, owner and cost.

## Environments

The same image runs as two deployments with separate databases. **Demo** runs the simulator, which writes a fictional company's history on its own calendar. **Live** turns the simulator off (`SIMULATOR_ENABLED=false`), runs on the real calendar and receives real Stripe test-mode events. Keeping them apart stops simulated days from batching or shipping cycles that real customers are owed. When both share one Redis, `QUEUE_PREFIX` keeps their job queues apart.

## Stack

NestJS 11 · Prisma 7 · PostgreSQL 16 · BullMQ + Redis · Stripe · Vitest (integration tests against real Postgres and Redis)

## Status

Done and deployed: subscriptions and versioned plans (monthly, yearly, two and three years, patron), entitlements, inventory, fulfillment (cycles, batches, dispatch, tracking, replacements), support's package actions, the answer queue with drafted replies and a searchable playbook, root-cause problems with owners and work lists, asks between teams, sector boards, the search-first console with a page per customer, sign-in with roles and markets, the deterministic simulator, and the integrations above. Next: a live Guru account and a Re:amaze account to verify those two adapters end to end, then the member-facing site.
