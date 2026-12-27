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
- **One customer, many providers.** Billing (Stripe, Guru) and helpdesk (Re:amaze, Airys) are adapters with references back to a single customer record.
- **Idempotent integrations.** Every webhook goes through one entry point guarded by a unique constraint.
- **Root-cause incidents.** Every operational cost (oversell, refund, reship, ticket, cancellation) is tagged with where it *surfaced* and where it *originated*. Reports show which sector generates cost, not which one receives complaints.

## Try it

Demo: **https://bookclub-api.eitikobata.com** (no sign-in: pick a point of view). Anything you change there is kept for you only, for 24 hours, so the next visitor finds the demo as it was. Package actions (send, send again, swap) run against the real data and are then undone: you see exactly what would happen.

![Choosing a point of view, with three stories to try](docs/screens/landing.png)

Four stories, about two minutes each:

1. **A package never arrived.** As *Support (US)*, open the Support queue, click the customer and ask Logistics, with a deadline. Switch to *Logistics*: the ask is at the top of their work list; answer it. Back as Support, the answer is on the customer's record.
2. **An incomplete address is holding a shipment.** As *Registration*, open the problem and fix the address. The held shipment is released and every problem caused by that address closes. As *Management*, Registration now has nothing to fix.
3. **A patron's pack is missing a book.** As *Support*, search a patron (the plan with the club's released books and every add-on included). On Shipments, start a new package with the books in stock and leave out the one that is not: it goes in the next box when a copy arrives. On Books, swap a book that has not left; on a delivered package, send one damaged book again.
4. **Why are members leaving?** As *Commercial*, open "Catalog and members": reasons are split into what a team can act on and what it cannot. Pick a title for a cycle that has none.

![Management: where problems start and where they land](docs/screens/overview.png)

Each team opens on its own work list: what it has to fix, oldest first, and what other teams asked of it.

![A sector's work list](docs/screens/work-list.png)
![An ask from Support answered by Logistics](docs/screens/asks.png)

The console opens on search. A customer opens as a page with a tab per record: registration and plan, payments, books (subscription, add-on bought or bonus), packages with every step from the batch to the door, conversations and problems. One tab shows what the member sees in their own area, so the team's answer always matches the member's page.

![The member's view of the same customer](docs/screens/member-view.png)

## Environments

The same image runs as two deployments with separate databases. **Demo** runs the simulator, which writes a fictional company's history on its own calendar. **Live** turns the simulator off (`SIMULATOR_ENABLED=false`), runs on the real calendar and receives real Stripe test-mode events. Keeping them apart stops simulated days from batching or shipping cycles that real customers are owed. When both share one Redis, `QUEUE_PREFIX` keeps their job queues apart.

## Stack

NestJS 11 · Prisma 7 · PostgreSQL 16 · BullMQ + Redis · Stripe · Vitest (integration tests against real Postgres and Redis)

## Status

Done: domain model, concurrency-safe reservations, idempotent webhook ingestion, the Stripe billing adapter (paid and failed invoices, cancellations, test-mode price sync) and fulfillment (cycle opening, per-customer batches with frozen addresses, dispatch through a BullMQ queue, carrier tracking, reships charged to their root cause). A deterministic simulator runs the demo company day by day through the same services (signups, renewals, failed payments, cancellations, oversells, late batches, lost and returned packages, restocks), and its runs are tested against business invariants. A metrics API reports revenue, MRR, churn, charge failures, fulfillment quality, stock and incident cost by origin versus where it surfaced, and names the sector to act on; every timestamp comes from one business clock, so periods mean the same for real and simulated data. A support module turns helpdesk conversations into tickets (Re:amaze through its signed webhooks; Airys, which configures webhooks per contract, through an inbound contract defined here and signed with Standard Webhooks, replay-protected). Every delivery is applied as a snapshot of the conversation. The module classifies each ticket from what the system knows about the customer: a lost or returned package, an out-of-stock copy, an address that blocks shipping, a late batch or a failed charge. Agents can override the cause with a tag. A ticket with a cause is charged to the sector where the problem started, so the reports show how much of the support volume other sectors create. The catalog calendar (monthly cycles kept two months ahead, opened to yearly subscribers 20 days before they start) is shared: the simulator drives it on simulated days with its own curation, and the live environment runs it as a daily BullMQ job on the real date, leaving title choice to a person. People sign in with opaque, revocable sessions (scrypt-hashed passwords, lockout after repeated failures, temporary passwords that must be changed, deactivation that ends sessions at once). Roles follow the thesis: management sees every sector; staff see the incidents their sector caused or received, limited to their markets; the ticket queue belongs to support. Machine endpoints keep a separate key. The public demo has no sign-up or passwords: a role picker (DEMO_PERSONAS=true) opens a session as one of seven non-admin personas, so a visitor sees exactly what each role sees. The console (React, served by the API at /app/) opens each point of view with one sentence that answers its question, then two ledgers: what the sector started and what landed on it from elsewhere. Management sees a flow diagram of where problems start and where they land, weighted by cost. Every problem has an owner (the sector that caused it, or the one it landed on when a third party did), a status and a timeline; each sector opens on its own work list, and the customer card puts subscriptions, packages, payments, conversations and problems on one screen. The domain closes what it fixes by itself (a valid address, a restock, a charge that goes through). In the public demo a visitor's changes stay in their own sandbox for 24 hours, so the next visitor finds the demo intact. Teams ask each other for things through tracked asks with a deadline and a written answer, instead of chat threads. Logistics sees stock and packages, finance the money at risk, commercial the cycles still without a title, why members leave (split into what a team can act on and what it cannot) and where recurring revenue is heading; management compares each sector against the previous 30 days and gets a weekly summary in Slack (SLACK_WEBHOOK_URL). Any customer card can be switched to what the member sees in their own area.
