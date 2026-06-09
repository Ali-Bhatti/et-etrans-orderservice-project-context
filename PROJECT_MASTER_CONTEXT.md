# OrderService — Project Master Context

> **Canonical architectural source of truth for OrderService async processing modernization.**  
> Future Cursor sessions, engineers, and architects should read this document first before making design or implementation changes.

| Field | Value |
|-------|-------|
| **Project** | FleetGO OrderService (`orderservice`) |
| **Solution** | `ETransOrderService.sln` |
| **Last updated** | 2026-06-08 (Phase 4 marked Done; ADR-025 fully implemented Decisions 1–11; status sync Section 1/3/4/15/16/20) |
| **Status** | Architecture approved (pragmatic MVP). **Phase 1 Done**, **Phase 4 Done** (consumer — TASK-3.1/3.2/3.4 / ADR-025). **Phase 2 In Progress** — Delete accept + consumer done; **poll (OS-105) pending**. **Not production-ready end-to-end** until OS-105 + Phase 6 validation (OS-150 canary/E2E). See Section 16. |
| **Baseline verb** | **Delete** (async pattern reference); Create/Update/Patch follow later |

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Original Business Problem](#2-original-business-problem)
3. [Current System Architecture (As-Is)](#3-current-system-architecture-as-is)
4. [Current Production Risks](#4-current-production-risks)
5. [Failure Scenarios](#5-failure-scenarios)
6. [Architectural Decisions (ADR Log)](#6-architectural-decisions-adr-log)
7. [Target Architecture (Approved)](#7-target-architecture-approved)
8. [Target Architecture (Original — Superseded Reference)](#8-target-architecture-original--superseded-reference)
9. [Data Model Design](#9-data-model-design)
10. [Messaging Design](#10-messaging-design)
11. [Azure Function Design](#11-azure-function-design)
12. [Security & Reliability](#12-security--reliability)
13. [Observability](#13-observability)
14. [Implementation Roadmap](#14-implementation-roadmap)
15. [Jira / Story Backlog Reference](#15-jira--story-backlog-reference)
16. [Current Implementation Status](#16-current-implementation-status)
17. [Coding Standards & Architectural Constraints](#17-coding-standards--architectural-constraints)
18. [Open Questions](#18-open-questions)
19. [How Future Cursor Chats Should Work](#19-how-future-cursor-chats-should-work)
20. [Decision Status Index](#20-decision-status-index)

---

## 1. Executive Summary

OrderService exposes order CRUD via ASP.NET Core API with **dual execution modes**:

- **Sync (`InRequest`)**: Handler → `IOrderService` → `IOrderRepository` → SQL Server → **200 OK**
- **Async (`Queued`)**: Triggered by `Prefer: respond-async` → publish to Azure Service Bus → **202 Accepted** + `ResponseKey` → client polls `GET /orders/operations/{responseKey}`

The async path is **not production-ready end-to-end**. **Delete** queued **accept** and **consumer** are **implemented** (`AcceptAsync` durable row + publish-after-commit, ADR-024; `ProcessAsync` inbox claim, terminal states, `ExceptionClassifier`, ADR-025). Gaps remain: **poll still reads `GroupageOrder.Identifier`** (OS-105); **Create/Update/Patch** lack durable accept and real consumer dispatch (OS-180 — consumer stubs return `NOT_IMPLEMENTED`); **Phase 0/6 rollout** (prod kill switch, canary, OS-150 SB-trigger E2E) pending.

### Approved direction (pragmatic MVP)

Build a **minimal, production-safe async foundation** using:

| Choice | Decision |
|--------|----------|
| **Database** | **Existing SQL Server** (`dbo` schema) — **not** Cosmos DB |
| **Tables** | **Single `OrderOperation` table** (outbox/inbox/tracking merged). The separate `OrderOperationInbox` was evaluated and dropped — see ADR-019 |
| **Baseline endpoint** | **Delete** — other verbs reuse same infrastructure later |
| **Consumer** | **Standard Azure Function** + Service Bus — **not** Durable Functions |
| **Ordering** | Service Bus **sessions** (`{CompanyId}:{OrderId}`) |
| **Idempotency** | Server-computed time-bucketed fingerprint `SHA256(CompanyId:OperationType:IntegratorKey/OrderId:payload):bucket` stored in `IdempotencyKey`; unique point lookup `(CompanyId, IdempotencyKey)`; no client key required (ADR-008) |
| **Poll source of truth** | `OrderOperation` table — not `GroupageOrder.Identifier` alone |
| **Timeline** | ~**3 sprints (6–8 weeks)** for Delete E2E + canary |

### Evolution of this document

This conversation produced:

1. **Initial deep review** — comprehensive enterprise design (multi-table, full ops tooling)
2. **First Jira epic** — ~100+ granular tickets (intentionally **superseded** as over-engineered)
3. **Revised pragmatic scope** — ~26 stories, single-table bias, Delete baseline
4. **Cosmos DB evaluation** — **rejected** for operation/inbox data; SQL Server chosen

Both original and revised designs are preserved below. **Implement the Approved Target (Section 7)** unless explicitly re-opened via ADR.

---

## 2. Original Business Problem

### Why this initiative started

OrderService supports sync and async order operations for integrators. Async was introduced to:

- Decouple long-running or high-latency work from HTTP request threads
- Allow integrators to receive fast **202 Accepted** responses and poll for completion
- Scale processing via Azure Service Bus + Azure Functions

The team recognized the current implementation is **incomplete for production-scale distributed systems** and lacks:

- Message processing status (durable)
- Idempotency (API and consumer)
- Concurrency control
- Duplicate message handling
- Transactional consistency between DB and messaging
- Proper retry / DLQ behavior
- Ordering and update-before-create handling
- Operational visibility and recovery

### Stated critical issue (from stakeholders)

> `_publisher.PublishAsync` failures are swallowed; exception is logged; API still returns success; event is permanently lost.

**Codebase verification (2026-05-26):** In the **current repository**, `ServiceBusPublisher` does **not** swallow exceptions. `BaseCommandHandler.ExecuteCommandAsync` catches exceptions and returns `ResultStatus.Error` → **HTTP 500**.  

**However**, the following remain **equally or more severe**:

| Issue | Severity |
|-------|----------|
| **202 returned without durable operation record** | Critical |
| **Function completes messages without processing** | Critical |
| **No outbox** — publish and accept are not atomically coupled | Critical |
| **Client retry creates new `ResponseKey`** → duplicate operations | High |
| **Immediate DLQ on any Function exception** | High |
| **Poll does not return `Failed`** | High |

### Existing operational limitations

- No replay/reprocessing tooling (MVP: simple DLQ script only)
- No dashboards for async funnel (MVP: 3 alerts + structured logs)
- Integration tests use `NoOpServiceBusPublisher` — false confidence
- Function DI incomplete (`ServiceBusClient` only)
- Shared legacy SQL schema with triggers — DBA coordination required for `RowVersion`

---

## 3. Current System Architecture (As-Is)

> **Historical baseline.** Sections 3.1–3.8 capture architecture at initiative start. **Do not treat §3.7 consumer behavior as current.** Implemented state: Section 16, ADR-024 (Delete accept), ADR-025 (consumer / `ProcessAsync`).

### 3.1 High-level as-is diagram

```mermaid
flowchart TB
  subgraph sync [Sync - InRequest]
    C1[Client] --> API1[OrderController]
    API1 --> M1[MediatR Handler]
    M1 --> OS[IOrderService]
    OS --> REPO[IOrderRepository]
    REPO --> DB[(SQL Server dbo.GroupageOrder)]
    API1 -->|200| C1
  end

  subgraph async [Async - Queued - INCOMPLETE]
    C2[Client + Prefer respond-async] --> API2[OrderController]
    API2 --> M2[MediatR Handler]
    M2 --> ENQ[OrderEnqueuePublisher]
    ENQ --> SB[Service Bus Topic sbt-orderevent]
    M2 -->|202 + ResponseKey - no OrderOperation row| C2
    SB --> FN[OrderProcessor]
    FN --> OMH[OrderMessageHandler]
    OMH --> OS3[IOrderService - executes CRUD]
    OS3 --> DB
    FN -->|CompleteMessage - no OrderOperation state update| X[Message removed]
    C2 --> POLL[GET operations/responseKey]
    POLL --> OS2[GetProcessedOrderAsync]
    OS2 -->|Identifier lookup - no OrderOperation read| DB
  end
```

### 3.2 API Layer

**Base route:** `api/order` (`ApiControllerBase`)

| Method | Route | Sync/Async | Notes |
|--------|-------|------------|-------|
| `POST` | `api/order` | Both | `Prefer: respond-async` → 202 |
| `PUT` | `api/order/{orderId}` | Both | Same |
| `PATCH` | `api/order/{orderId}` | Both | Same |
| `DELETE` | `api/order/{orderId}` | Both | Same — **baseline for new pattern** |
| `GET` | `api/order/operations/{responseKey}` | Sync poll | Status endpoint |
| `POST` | `api/order/{orderId}/split-configuration/apply` | Sync only | No `Prefer` |
| `GET` | `api/health` | Sync | Health check |

**Required headers:** `X-Company-Id`, `X-Customer-Id`, `X-User-Id`, `X-ETrans-Env`

**Async selection:**

```csharp
// Api/Extensions/PreferHeaderExtensions.cs
prefer.RespondAsync ? ExecutionMode.Queued : ExecutionMode.InRequest
```

**HTTP mapping:** `CommandResultExtensions.ToActionResult` — Queued + Success → **202** with `Location`, `Preference-Applied`, `Retry-After: 2`

**Key files:**

- `Api/Controllers/OrderController.cs`
- `Api/Extensions/CommandResultExtensions.cs`
- `Api/Extensions/PreferHeaderExtensions.cs`
- `Api/Middleware/ETransHeaderMiddleware.cs`

### 3.3 Request lifecycle (as-is async)

> **Delete path today (ADR-024/025):** accept creates `OrderOperation`, consumer runs `ProcessAsync`. Steps 5–8 below describe the **original** flow (still true for Create/Update/Patch accept; poll unchanged for all verbs).

1. Client sends CRUD + `Prefer: respond-async`
2. Controller sets `ExecutionMode.Queued`
3. Handler generates **new** `Guid responseKey`
4. `IOrderEnqueuePublisher.PublishQueuedAsync` → `IServiceBusPublisher.PublishAsync`
5. Returns **202** with `ResponseKey` (**Delete:** after `OrderOperation` commit — ADR-024; **other verbs:** no row)
6. Client polls `GET operations/{responseKey}`
7. `GetProcessedOrderAsync` looks up `GroupageOrder.Identifier == responseKey` (**poll not yet on `OrderOperation` — OS-105**)
8. **Historical:** Function processed via `OrderMessageHandler` without updating `OrderOperation` state

### 3.4 Service Layer

| Component | Path | Responsibility |
|-----------|------|----------------|
| `IOrderService` / `OrderService` | `Shared/Application.Services/Services/OrderService.cs` | CRUD orchestration, maps DTOs, assigns `Identifier` on sync add/update/patch |
| `IOrderEnqueuePublisher` | `Application/Services/OrderEnqueuePublisher.cs` | Builds `EventEnvelope<T>`, publishes to topic |
| `IServiceBusPublisher` | `Application/Services/ServiceBusPublisher.cs` | Serializes envelope, sets MessageId/CorrelationId/app properties |
| MediatR handlers | `Application/Features/Order/Commands/*` | Sync vs queued branch per command |
| `BaseCommandHandler` | `Application/Common/Commands/BaseCommandHandler.cs` | Exception → CommandResult |

**Queued handler pattern (all CRUD including Delete):**

```csharp
var responseKey = Guid.NewGuid();
await _enqueuePublisher.PublishQueuedAsync(OperationType.*, request, responseKey, ct);
return Success("... queued", new *Response { ResponseKey = responseKey });
```

**Enqueue payload:** Forces `ExecutionMode.InRequest` on message body for downstream sync execution.

### 3.5 Persistence Layer

| Aspect | Current state |
|--------|---------------|
| DbContext | `OrderWriteDb`, `OrderReadDb` extend `DataContext` |
| Pattern | CQRS-style read/write contexts |
| Unit of Work | **No `IUnitOfWork`** — `SaveChangesAsync` + `ExecuteInTransactionAsync` on `DataContext` |
| Repository | Single `IOrderRepository` / `OrderRepository` |
| Migrations | **None in repo** — database-first, shared ETrans schema |
| Concurrency | **No `RowVersion`** on `GroupageOrder` |
| ResponseKey storage | `GroupageOrder.Identifier` (`Guid?`) on sync add/update/patch only |
| Delete | Returns `ResponseKey` but **does not set** `Identifier` on order |

**Transaction usage:**

- Most CRUD: single `SaveChangesAsync`
- `DeleteOrderAsync`: `ExecuteInTransactionAsync` with multiple saves (soft delete, audit, trip cleanup)

**Key files:**

- `Persistence/Context/DataContext.cs`
- `Persistence/Repositories/OrderRepository.cs`
- `Persistence/Context/Configurations/GroupageOrderConfiguration.cs`

### 3.6 Messaging Layer

| Aspect | Value |
|--------|-------|
| Broker | Azure Service Bus **Topic** (no queues in code) |
| Topic | `sbt-orderevent` |
| Subscription | `sbs-orderprocessor` |
| Namespace | `et-etrans-servicebus-{env}` |
| Duplicate detection | Topic: `requiresDuplicateDetection: true`; `duplicateDetectionHistoryTimeWindow: PT10M` (set explicitly in `infra/templates/ServiceBusTopics.bicep` — Azure default made intentional; bounds the safe republish/retry window, ADR-020) |
| MessageId | `responseKey` (GUID string) |
| CorrelationId | Same as MessageId |
| Sessions | **Not enabled** |
| TTL | 14 days |
| maxDeliveryCount | 10 |
| lockDuration | PT1M |

**Envelope:** `Application/Common/Models/EventEnvelop.cs` — `EventEnvelope<T>` with `OperationType`, `EntityType`, `Source`, `Version`, `Data` (command)

**Application properties:** `operationType`, `entityType`, `source`, `version`, `timestampUtc`, `backendEnvironment`, `companyId` (added ADR-025)

**DI:** `Application/ConfigureServices.cs` — `ServiceBusClient`, `ServiceBusPublisher`, `OrderEnqueuePublisher` (singleton)

### 3.7 Consumer Layer (OrderProcessor) — historical baseline

| Aspect | State at initiative start |
|--------|---------------------------|
| Project | `OrderProcessor` |
| Trigger | `ServiceBusTrigger` on topic + subscription (no sessions) |
| Processing | Deserialized `EventEnvelope<T>` via **`OrderMessageHandler`** (removed ADR-025); called `IOrderService` for all four CRUD verbs; then `CompleteMessageAsync` |
| On exception | **Immediate `DeadLetterMessageAsync`** — no abandon, no classification |
| DI | `AddPersistenceServices` + `AddApplicationServices` |

**Implemented state (2026-06-08 — ADR-025, see Section 16):** `OrderProcessor` injects `IOrderOperationService.ProcessAsync` only. `MessageId` = `ResponseKey`; `companyId` + `backendEnvironment` from application properties. Disposition: Complete / Abandon / DeadLetter via `MessageDisposition`. Delete dispatch live; Create/Update/Patch → `NOT_IMPLEMENTED` stub until OS-180. **`OrderMessageHandler` deleted.**

**Key files:** `OrderProcessor/Functions/OrderProcessor.cs`, `Application/Services/OrderOperationService.cs`, `Application/Common/ExceptionClassifier.cs`

### 3.8 GetProcessedOrder (as-is)

- Route: `GET api/order/operations/{responseKey:guid}`
- Handler: `GetProcessedOrderQuery` → `IOrderService.GetProcessedOrderAsync`
- Logic: `GetOrdersByIdentifiersAsync` — match `GroupageOrder.Identifier`
- Returns: `Succeeded` if row found, else `Pending`
- **`OperationState.Failed` never returned**
- **No `CompanyId` filter** on identifier lookup (tenant isolation gap)
- Contract fields (`IntegratorKey`, `RequestAction`, dates) **not populated**

---

## 4. Current Production Risks

| ID | Risk | Severity | MVP mitigation |
|----|------|----------|----------------|
| R1 | Consumer not integrated with `OrderOperation` | **Critical** | **Mitigated for Delete** (OS-108/OS-109 done — ADR-025). **Open:** poll still broken (OS-105); Create/Update/Patch not on inbox path (OS-180) |
| R2 | 202 without durable `OrderOperation` row | **Critical** | **Resolved for Delete** (ADR-024). **Open for Create/Update/Patch** (OS-180) |
| R3 | No consumer idempotency — duplicate delivery re-executes `IOrderService` | **Critical** | **Mitigated for Delete** — `TryClaimProcessingAsync` + terminal `Completed`/`Failed` short-circuit (ADR-025) |
| R4 | No outbox — dual-write gap if process crashes between DB commit and SB publish | **High** | Outbox columns retained; sweeper deferred (ADR-020); MVP: 500 on publish fail |
| R5 | Client retry → new ResponseKey → duplicate operations | **High** | Server-side idempotency fingerprint for Delete accept (ADR-008); other verbs OS-180 |
| R6 | Immediate DLQ on all exceptions | **High** | **Mitigated** — `ExceptionClassifier`; transient → `ResetToPendingAsync` + Abandon; permanent → `MarkFailed` + Complete (OS-109 / ADR-021/025) |
| R7 | Poll incomplete / no Failed | **High** | OS-105 real poll |
| R8 | No ordering | **High** | SB sessions (OS-111) |
| R9 | Delete poll broken (Identifier not set) | **High** | Poll from `OrderOperation` |
| R10 | Cross-tenant poll | **Medium** | CompanyId filter |
| R11 | No RowVersion on orders | **Medium** | Deferred (OS-181) |
| R12 | Integration tests noop publisher | **Medium** | OS-150 real SB tests |
| R13 | Patch stub / GetOrder not implemented | **Medium** | Technical debt |

---

## 5. Failure Scenarios

### 5.1 Publish / accept failures

#### Scenario: Service Bus publish fails (current code)
| | |
|--|--|
| **Current behavior** | Exception propagates → `SystemFail` → **HTTP 500** |
| **Business impact** | Client knows failure; may retry |
| **Technical impact** | No operation record; client may retry with **new** ResponseKey |
| **Proposed mitigation** | Accept to `OrderOperation` first; outbox publisher retries publish; failed publish → `Failed` visible in poll |

#### Scenario: DB fails during accept (target)
| | |
|--|--|
| **Current behavior** | N/A (no accept txn) |
| **Business impact** | Client should not receive 202 |
| **Technical impact** | No partial state |
| **Proposed mitigation** | Single SQL transaction; rollback → **500** |

#### Scenario: Publish succeeds, API crashes before 202 response
| | |
|--|--|
| **Current behavior** | Message in SB; client unaware of ResponseKey |
| **Business impact** | Unknown operation; client retries → duplicate |
| **Technical impact** | Orphan message with unknown key |
| **Proposed mitigation** | Server-side idempotency fingerprint returns same operation; MessageId = OperationId |

#### Scenario: DB succeeds, message publish failed (no outbox — current)
| | |
|--|--|
| **Current behavior** | Direct publish — if fail, 500 (no 202) |
| **Business impact** | No silent 202 on publish fail today |
| **Technical impact** | Reverse (202 without DB) possible once accept exists if mis-implemented |
| **Proposed mitigation** | **202 only after OrderOperation commit**; publish async via outbox |

### 5.2 Duplicate requests and messages

#### Scenario: Client HTTP retry with new ResponseKey
| | |
|--|--|
| **Current behavior** | New GUID → duplicate message → duplicate side effects (when worker exists) |
| **Business impact** | Duplicate orders/deletes |
| **Technical impact** | Broker dedup only within window + same MessageId |
| **Proposed mitigation** | Server-side fingerprint + unique `(CompanyId, IdempotencyKey)` |

#### Scenario: Duplicate Service Bus delivery
| | |
|--|--|
| **Current behavior** | Would re-execute (stub completes harmlessly but loses work) |
| **Business impact** | Double processing |
| **Technical impact** | Inbox via `OrderOperation.Status == Completed` → skip |
| **Proposed mitigation** | Check status before work; complete message without re-processing |

#### Scenario: Duplicate Create (same IntegratorKey)
| | |
|--|--|
| **Current behavior** | Two orders |
| **Business impact** | Billing/data corruption |
| **Proposed mitigation** | Idempotency key; optional business rule on IntegratorKey (deferred product decision) |

### 5.3 Ordering and dependency

#### Scenario: Update before Create
| | |
|--|--|
| **Current behavior** | Not handled |
| **Business impact** | Failed or inconsistent state |
| **Proposed mitigation** | SB sessions per entity; `Deferred` status + retry; Delete baseline fails fast if order missing |

#### Scenario: Out-of-order events (same entity)
| | |
|--|--|
| **Current behavior** | Parallel delivery possible |
| **Proposed mitigation** | Service Bus sessions `{CompanyId}:{OrderId}` |

#### Scenario: Concurrent updates same order
| | |
|--|--|
| **Current behavior** | Last-write-wins |
| **Proposed mitigation** | Sessions serialize; `RowVersion` deferred |

### 5.4 Consumer and retry failures

#### Scenario: Consumer executes IOrderService but does not update OrderOperation (CURRENT — CRITICAL)
| | |
|--|--|
| **Current behavior** | Message processed (order mutated in DB) but no `OrderOperation` row created or updated; poll returns `Pending` forever; client has no confirmation |
| **Business impact** | Order is processed but client observes `Pending` indefinitely; retry may cause duplicates |
| **Proposed mitigation** | `IOrderOperationService` creates `OrderOperation` row on accept; consumer claims `Processing` and sets terminal state after `IOrderService` call (OS-108) |

#### Scenario: DB fails after business work, before complete
| | |
|--|--|
| **Current behavior** | N/A |
| **Proposed mitigation** | Transaction: work + status update commit; then CompleteMessage; redelivery safe via idempotency |

#### Scenario: Commit OK, CompleteMessage fails
| | |
|--|--|
| **Proposed mitigation** | Redelivery → inbox sees Completed → complete without re-work |

#### Scenario: Transient SQL timeout in Function
| | |
|--|--|
| **Current behavior** | Immediate DLQ |
| **Proposed mitigation** | `AbandonMessageAsync`; increment DeliveryCount; retry |

#### Scenario: Permanent validation error
| | |
|--|--|
| **Current behavior** | DLQ |
| **Proposed mitigation** | Mark `OrderOperation` Failed; complete or DLQ with reason (avoid infinite retry) |

#### Scenario: Message lock expiration (long processing)
| | |
|--|--|
| **Current behavior** | lockDuration PT1M; max function 5 min — mismatch |
| **Proposed mitigation** | Increase lock to PT5M; `maxAutoLockRenewDuration`; tune timeout |

#### Scenario: Poison message / infinite retry
| | |
|--|--|
| **Proposed mitigation** | maxDeliveryCount 10; permanent → Failed + DLQ; alert on DLQ > 0 |

#### Scenario: Retry storm
| | |
|--|--|
| **Proposed mitigation** | Exponential backoff on outbox; abandon not tight-loop; MVP circuit breaker deferred |

### 5.5 Message loss and visibility

#### Scenario: Message TTL expiry (14 days)
| | |
|--|--|
| **Current behavior** | Dead-letter on expiration |
| **Proposed mitigation** | Operation row shows Failed/Pending; alert; replay script |

#### Scenario: Lost event (publish never happened)
| | |
|--|--|
| **Proposed mitigation** | Outbox pending visible; alert on outbox age |

#### Scenario: Poll shows Pending forever
| | |
|--|--|
| **Current behavior** | Common (stub consumer) |
| **Proposed mitigation** | Operation expiry policy; Failed/PublishFailed states |

### 5.6 Correlation and partial processing

#### Scenario: No HTTP correlation ID
| | |
|--|--|
| **Current behavior** | ResponseKey on bus only |
| **Proposed mitigation** | `X-Correlation-Id` middleware (should-have) |

#### Scenario: Partial transaction (delete multi-save)
| | |
|--|--|
| **Current behavior** | Wrapped in `ExecuteInTransactionAsync` |
| **Proposed mitigation** | Keep; ensure async delete uses same path |

#### Scenario: Multi-instance Function race
| | |
|--|--|
| **Proposed mitigation** | Optimistic `RowVersion` on `OrderOperation`; session per entity |

---

## 6. Architectural Decisions (ADR Log)

### ADR-001: Transactional Outbox Pattern

| | |
|--|--|
| **Status** | **Superseded-for-MVP by ADR-020** (outbox worker deferred; direct publish after commit). Outbox *columns* retained on `OrderOperation`. |
| **Context** | Must not return 202 unless intent is durable; must not lose events on publish failure |
| **Alternatives** | (A) Direct publish (current); (B) Outbox in SQL; (C) Cosmos outbox; (D) 2PC / MS DTC |
| **Chosen** | **Transactional outbox in SQL Server** — outbox state on `OrderOperation` (MVP) |
| **Why** | Same DB as `GroupageOrder`; no distributed transactions; team already on EF/SQL |
| **Tradeoffs** | Outbox polling latency (seconds); SQL write load |
| **Consequences** | Requires background publisher (`BackgroundService` in API for MVP) — **deferred** by ADR-020; the MVP publishes directly after commit and keeps the outbox columns as a future hook |

### ADR-002: Inbox / Consumer Idempotency

| | |
|--|--|
| **Status** | **Accepted** (simplified); optional inbox table **dropped by ADR-019** |
| **Context** | At-least-once delivery from Service Bus |
| **Alternatives** | (A) Separate `InboxMessage` table; (B) Status on `OrderOperation`; (C) Broker dedup only |
| **Chosen** | **State-based dedup on `OrderOperation`** (the atomic `Pending/Deferred → Processing` claim) is the canonical and only mechanism — no separate inbox table (ADR-019) |
| **Rejected** | Broker dedup only — window too short; separate inbox table — redundant given MessageId = ResponseKey = OperationId (ADR-019) |
| **Why** | Minimal tables; MessageId = OperationId |

### ADR-003: Database — SQL Server vs Cosmos DB

| | |
|--|--|
| **Status** | **Accepted** |
| **Context** | Where to store OrderOperation / Inbox |
| **Alternatives** | Azure Cosmos DB vs existing SQL Server |
| **Chosen** | **SQL Server** (`ordersvc` schema) |
| **Rejected** | Cosmos — no cross-store transactions with GroupageOrder; new ops stack; unnecessary for MVP scale |
| **Why** | Accept + process + complete must align with SQL order mutations |
| **Deferred** | Revisit Cosmos only if SQL proven bottleneck after MVP |

### ADR-004: Minimal Table Strategy

| | |
|--|--|
| **Status** | **Accepted** |
| **Context** | Avoid table explosion from initial enterprise proposal |
| **Alternatives** | 10+ tables (History, RetryTracking, DeadLetterTracking, DistributedLock, etc.) vs 1–2 tables |
| **Chosen** | **Single `OrderOperation` table** carrying lifecycle + outbox + idempotency + dedupe; the optional `OrderOperationInbox` was dropped (ADR-019) |
| **Rejected** | Separate history, retry, DLQ, lock, inbox tables for MVP |
| **Deferred** | Separate outbox table if publish hot-spot proven (OS-183) |

### ADR-005: Baseline Endpoint — Delete First

| | |
|--|--|
| **Status** | **Accepted** |
| **Context** | Avoid per-endpoint ticket explosion |
| **Chosen** | Implement full async pipeline for **Delete**; Create/Update/Patch reuse same `IOrderOperationService` later |
| **Why** | Delete validates accept → publish → consume → poll without IntegratorKey create complexity |

### ADR-006: Azure Functions — Standard (Not Durable)

| | |
|--|--|
| **Status** | **Accepted** |
| **Alternatives** | Durable Functions orchestration |
| **Rejected** | Durable Functions — unnecessary orchestration complexity for CRUD dispatch |
| **Chosen** | Standard Function + Service Bus trigger + shared DI (`Persistence` + `Application`) |

### ADR-007: Function DI — Reference Application/Persistence Directly

| | |
|--|--|
| **Status** | **Accepted** |
| **Context** | Function must call same `IOrderService` as API |
| **Chosen** | `AddPersistenceServices` + `AddApplicationServices` in Function — no extra abstraction layer |
| **Why** | Operational simplicity; single processing codebase |

### ADR-008: Idempotency Strategy

| | |
|--|--|
| **Status** | **Accepted** (revised — server-side only, no client key) |
| **Principle** | An idempotency key identifies a **request instance, not a resource.** It must collapse a *retry* (same intended request re-sent) while allowing a *distinct* request targeting the same order (e.g. A→B, then B→A). |
| **Decision** | The server computes a **time-bucketed content fingerprint** on every accept call and stores it in the `IdempotencyKey` column. No client-provided header is required or accepted. `IdempotencyKey = "{SHA256(CompanyId:OperationType:IntegratorKey/OrderId:payloadJson)}:{bucket}"` where `bucket = floor(UtcNow.TotalMinutes / 10)`. |
| **Fingerprint inputs** | `CompanyId`, `OperationType`, `IntegratorKey` (preferred) or `OrderId` as fallback, `payloadJson`. Inputs joined with null-byte separators to prevent cross-field collisions. |
| **Serialization contract** | `payloadJson` passed to `AcceptAsync` **must** be serialized using `SerializationOptions.Deterministic` (`Application/Common/Constants/SerializationOptions.cs`). Using any other `JsonSerializerOptions` breaks idempotency silently. |
| **Dedup query** | `TryGetByIdempotencyAsync(companyId, idempotencyKey)` — exact point lookup on `UX_OrderOperation_Idempotency (CompanyId, IdempotencyKey) WHERE IdempotencyKey IS NOT NULL`. Replaces the old range scan on `(CompanyId, RequestHash, CreationDate)`. |
| **10-minute bucket** | Baked into the key — replaces the old `WHERE CreationDate >= windowStart` range scan. Same payload in the same bucket → dedup. Same payload in a different bucket → new operation. Covers all realistic retry backoff sequences. |
| **A→B→A safety** | Payload A and payload B produce different fingerprints → different keys → always treated as distinct operations regardless of bucket. |
| **Discriminator (required)** | The fingerprint must distinguish genuinely different requests. `AcceptAsync` rejects a request when **both** `integratorKey` and `orderId` are absent: Create has no `OrderId` yet, so an `IntegratorKey` is mandatory; mutating verbs supply `OrderId`. Without either, two distinct same-payload requests would collide into one operation. |
| **Concurrency safety** | Check-then-insert is not atomic. Two concurrent requests with the same fingerprint+bucket can both miss the read and both insert; the filtered unique index `UX_OrderOperation_Idempotency` rejects the loser with a `DbUpdateException`. `AcceptAsync` catches it, re-queries by the same key, and returns the winning row as `IsNew=false`. If the re-query finds nothing the violation was unrelated and is rethrown. |
| **Not idempotency** | Ordering of distinct same-order updates is handled by Service Bus **sessions** (`SessionKey`); lost-update protection by `RowVersion` — both orthogonal to dedupe. |
| **Rejected** | Client `Idempotency-Key` header (callers cannot provide it); `RequestHash` with range scan (slower, window enforced in SQL); resource-id-only key for mutating verbs (collapses distinct updates); permanent unique on content hash without bucket (breaks A→B→A). |

### ADR-009: Ordering Strategy

| | |
|--|--|
| **Status** | **Accepted** |
| **Chosen** | **Service Bus sessions** — `SessionId = "{companyId}:{orderId}"` |
| **Rejected** | Custom `DistributedLock` table for MVP |
| **Deferred** | Distributed lock table (OS-183 / original design) |

### ADR-010: DLQ and Retry Strategy

| | |
|--|--|
| **Status** | **Accepted** |
| **Context** | Function currently DLQs on any exception |
| **Chosen** | **Transient** → `AbandonMessageAsync`; **Permanent** → update `Failed`, complete or DLQ; outbox exponential backoff |
| **Subscription** | Keep `maxDeliveryCount: 10`; increase `lockDuration` to PT5M |

### ADR-011: GetProcessedOrder as Source of Truth

| | |
|--|--|
| **Status** | **Accepted** |
| **Chosen** | Poll reads `OrderOperation` — not `GroupageOrder.Identifier` |
| **States** | `Pending`, `Processing`, `Completed`, `Failed`, `Deferred` |
| **Note** | Shared contract may use `Succeeded` — map to `Completed` (OS-125) |

### ADR-012: Deferred Processing (Update-before-Create)

| | |
|--|--|
| **Status** | **Accepted** (pattern); **Delete fails fast** |
| **Chosen** | `Deferred` status + `DeferredUntilUtc` for dependency waits; Delete requires existing order |

### ADR-013: Observability MVP

| | |
|--|--|
| **Status** | **Accepted** |
| **Chosen** | Structured logs + **3 alerts** (outbox backlog, DLQ > 0, failed rate) |
| **Rejected** | Full dashboard program, extensive admin APIs for MVP |
| **Deferred** | Admin portal, full replay API (OS-182, OS-184) |

### ADR-014: Replay Tooling

| | |
|--|--|
| **Status** | **Accepted** (minimal) |
| **Chosen** | CLI/script for DLQ replay (OS-122) |
| **Rejected** | DeadLetterTracking table + admin UI for MVP |

### ADR-015: Publish Failure Swallowing

| | |
|--|--|
| **Status** | **Clarified** |
| **Finding** | **Not present in current repo** — failures return 500 |
| **Rule** | Never regress to swallow; never 202 without DB accept |

### ADR-016: No Distributed Transactions

| | |
|--|--|
| **Status** | **Accepted** |
| **Rule** | Avoid MS DTC; use outbox + idempotent consumer |

### ADR-017: Optimistic Concurrency on GroupageOrder

| | |
|--|--|
| **Status** | **Deferred** |
| **Context** | Legacy shared table + triggers |
| **Deferred to** | OS-181 after DBA approval |

### ADR-018: Refined OrderOperation Physical Model (TASK-1.1)

| | |
|--|--|
| **Status** | **Accepted** |
| **Context** | Implementation of Section 9.1 required concrete SQL Server typing, EF mapping, and alignment with existing ETrans table conventions. |
| **Refinements vs. original 9.1** | (1) Surrogate clustered identity PK `OrderOperationID` (bigint) added; `ResponseKey` becomes a UNIQUE non-clustered GUID — better insert/clustering for a high-churn outbox table while preserving rule #6 (`ResponseKey` = MessageId = single correlation). (2) `OperationType` and `State` stored as **tinyint** (enum-backed) instead of varchar. (3) `Status`→`State`, `EntityId`→`OrderID`, `SessionId`→`SessionKey(200)`, `*AtUtc`→`*Utc` (datetime2(7)). (4) `StatusReason` split into `ErrorCode`/`ErrorMessage`/`IsRetryable`. (5) Added `StartedUtc`, `PublishedUtc`, `ReadCount`. (6) Dropped `PublishStatus` (orthogonal publish state machine) — unpublished is now `PublishedUtc IS NULL`. (7) Dropped `DeferredUntilUtc`/`CorrelationId`/`UpdatedAtUtc`; `NextPublishUtc` is reused for both publish backoff and deferred-retry scheduling; `ModificationDate` replaces `UpdatedAtUtc`. (8) Standard ETrans audit columns (`CompanyID`, `CreationDate`, `ModificationDate`, `CreatorID`, `EditorID`) added to both tables. |
| **Why** | Consistency with existing schema conventions (PascalCase, `ID` suffix, audit columns); compact tinyint state machine; minimal-table outbox semantics without a separate publish-status column. |
| **Enum** | New `Domain.Enums.OrderOperationState` (Pending=0, Processing=1, Completed=2, Failed=3, Deferred=4); maps to shared `OperationState` Succeeded↔Completed (ADR-011). `OperationType` kept in `Application.Common.Enums` and persisted as its byte value to preserve Domain-layer independence. |
| **Delivery** | Idempotent SQL scripts under `Scripts/` (manual DBA execution; not EF migrations). |
| **Consequences** | Section 9.1/9.2 tables below updated to match. |

### ADR-019: Drop `OrderOperationInbox` — State-based dedupe is canonical

| | |
|--|--|
| **Status** | **Accepted** (supersedes the "optional inbox" wording in ADR-002/ADR-004) |
| **Context** | The initial design allowed an optional second table for consumer dedupe. In this system `MessageId == ResponseKey == OperationId` (1:1), so a delivered message maps to exactly one `OrderOperation` row. |
| **Decision** | Remove the `OrderOperationInbox` entity, EF config, DbSet, SQL table/indexes, and `IOrderOperationRepository.TryInsertInboxAsync`. Consumer dedupe is provided by the `OrderOperation.State` machine plus the atomic `TryClaimProcessingAsync` claim (`Pending/Deferred → Processing` with a row-count check): the first delivery wins the claim; duplicate/redelivered messages observe a non-`Pending` state and skip side effects. |
| **Why** | A separate inbox keyed by `MessageId` would only ever hold the same 1:1 correlation already enforced by `UQ_OrderOperation_ResponseKey`. The claim transition already gives at-most-once side effects, so the inbox added a table, a write, and a failure mode with no extra safety. |
| **Consequences** | One fewer table/write on the hot path. Section 9.2 is retained as a tombstone pointing here. Hard rule #5 (idempotent consumer) is now satisfied by the State claim, not an inbox row. |

### ADR-020: Direct publish for MVP; outbox worker deferred; retry ownership

| | |
|--|--|
| **Status** | **Accepted** (supersedes-for-MVP ADR-001 and hard rule #8) |
| **Context** | A full transactional-outbox `BackgroundService` adds operational surface (hosting, leasing, backoff, monitoring) before there is any background-job infrastructure. The MVP only needs: accept → durable row → publish → Function processes. |
| **Decision** | The API commits the `OrderOperation` row (T1) and then publishes to Service Bus directly. No background publisher is built for the MVP. The outbox columns (`PublishedUtc`, `PublishAttempts`, `NextPublishUtc`) and the filtered index `IX_OrderOperation_Outbox` are **retained** so a thin "stuck-`Pending`" sweeper can be added later **without a schema change**. |
| **Retry ownership** | **Consumer/processing retries are owned by Service Bus** (`maxDeliveryCount` → DLQ), not the table. The new `DeliveryCount` column only *mirrors* `ServiceBusReceivedMessage.DeliveryCount` for observability and to cap a future stale-`Processing` reclaim. **Publish retries** (when a sweeper exists) are owned by the table (`PublishAttempts`/`NextPublishUtc`); in the current MVP a publish failure surfaces to the caller, who may retry — the server-side fingerprint ensures the retry is deduped correctly. |
| **Idempotency** | Server computes a time-bucketed fingerprint on every accept call; stored in `IdempotencyKey`; deduped via point lookup on `UX_OrderOperation_Idempotency`. No client header required. See **ADR-008** (revised). |
| **Tradeoff (dual-write gap)** | If the process crashes between the DB commit and the SB publish, the row stays `Pending` and unpublished. This is **visible** (alert on old `Pending` / `PublishedUtc IS NULL`) and **recoverable** (manual/scripted republish, or the future sweeper). Accepted for MVP scale; revisit if the gap is observed in practice. |
| **Dedup-window dependency** | A second, subtler gap: if publish **succeeds** but `MarkPublishedAsync` **fails** (the flag never flips), a caller retry republishes the same `MessageId` (= `ResponseKey`). Service Bus duplicate detection absorbs this **only inside `duplicateDetectionHistoryTimeWindow` (PT10M, set explicitly in bicep)**. A retry *outside* that window delivers a duplicate — which, until consumer idempotency lands (OS-108), double-executes. The window must therefore stay **≥ realistic caller retry latency**; raise it in bicep if clients retry on a longer horizon. The handler logs a warning when `MarkPublishedAsync` reports 0 rows so this state is observable (ADR-024 observability note). |
| **Consequences** | No worker to build/operate now; clear upgrade path to a sweeper via retained columns. `Deferred`/scheduler remain unused for Delete (ADR-012 fails fast). |

### ADR-021: Consumer disposition & exception classification

| | |
|--|--|
| **Status** | **Accepted** (pending implementation in OS-109) |
| **Context** | The consumer currently calls `DeadLetterMessageAsync` on any exception. This wastes all 10 SB delivery attempts on permanent failures (e.g. validation error), and kills transient failures (SQL timeout, SB lock lost) that should be retried via natural redelivery. Lessons from the `etranspi` audit confirm TOCTOU races and silent failure patterns when exceptions are not classified. |
| **Decision** | Classify every exception at the consumer boundary into one of two categories: **Transient** (e.g. `SqlException` timeout, `ServiceBusException` with `IsTransient`, `HttpRequestException`) → `AbandonMessageAsync` so Service Bus redelivers naturally; **Permanent** (e.g. `ValidationException`, `InvalidOperationException` for business rule violations, unknown `operationType`) → `IOrderOperationRepository.MarkFailedAsync(isRetryable: false)` + `CompleteMessageAsync` (or `DeadLetterMessageAsync` with explicit reason). The `IsRetryable` flag on `OrderOperation` mirrors this classification for client visibility. |
| **Why** | Transient failures need automatic recovery without manual DLQ intervention. Permanent failures should be marked `Failed` so the poll endpoint returns a meaningful status, and the SB delivery count is not wasted. |
| **Not in scope** | Custom retry backoff timers within the consumer (handled via SB redelivery + `AbandonMessageAsync`). Application-level scheduled re-drive belongs to ADR-022. |
| **Consequences** | Requires an `IExceptionClassifier` (or simple type-switch) in the consumer. `MarkFailedAsync` must be called before `CompleteMessageAsync` to ensure the state is durable. |

### ADR-022: Capped application-level re-drive (AttemptCount)

| | |
|--|--|
| **Status** | **Accepted** (column addition planned; implementation in consumer wiring sprint) |
| **Context** | SB `maxDeliveryCount: 10` is a blunt instrument — it counts all delivery attempts including those from `AbandonMessageAsync` for transient failures, `Deferred` re-drives, and `Processing` reclaims. There is no way to tell from `DeliveryCount` alone how many times a consumer intentionally deferred an operation vs. how many times it transiently failed. The `tourprocessor` `ServiceBusRetryHandler` (scheduled re-enqueue with `ScheduledEnqueueTime` + `RetryCount` app-property) is the proven pattern in this codebase. |
| **Decision** | Add an `AttemptCount INT NOT NULL DEFAULT 0` column to `dbo.OrderOperation`. `MarkDeferredAsync` increments `AttemptCount` atomically. The consumer reads `AttemptCount` and compares it against a configuration value (e.g. `DeferredMaxAttempts: 5`). When the cap is reached: call `MarkFailedAsync(isRetryable: false)` and `CompleteMessageAsync` (stop re-drive). Deferred re-drive is implemented by publishing a **new** SB message with `ScheduledEnqueueTime = NextPublishUtc` and `SessionId` set — no background worker needed. |
| **Why** | Separates deferred-retry count (app-controlled, visible, cappable) from SB delivery count (broker-controlled). Prevents infinite deferred loops. Provides a visible cap in `OrderOperation` for operational diagnosis. |
| **Schema impact** | `AttemptCount INT NOT NULL DEFAULT 0` — one column, no FK. Script must be idempotent. EF config: `.HasDefaultValue(0)`. |
| **Consequences** | `AttemptCount` is a **planned column** — not yet in entity, EF config, or SQL scripts. Add before consumer wiring sprint. `IOrderOperationRepository.MarkDeferredAsync` signature must atomically increment `AttemptCount`. |

### ADR-023: Out-of-order delivery & update-before-create (SourceSequence)

| | |
|--|--|
| **Status** | **Accepted** (column addition planned; implementation in session / ordering sprint) |
| **Context** | The `etranspi` audit identified a recurring anti-pattern: an Update message arrives before the Create message, the Create is absent, and the consumer silently drops the update or — worse — applies it to a wrong row. SB sessions serialize per-entity (`{CompanyId}:{OrderId}`) but only once sessions are enabled; even then, a burst of rapid updates sent out-of-order by the API will arrive in SB-send order, not logical event order. |
| **Decision** | Add a `SourceSequence BIGINT NULL` column to `dbo.OrderOperation`. The API populates it from a monotonic counter supplied by the caller (e.g. a client-side timestamp in milliseconds or a sequence number). The consumer, before applying an Update/Patch, queries `GetMaxAppliedSourceSequenceAsync(companyId, orderId)` to find the highest already-committed sequence for that order. If the current message sequence is lower, the update is stale → `AbandonMessageAsync` (allow SB redelivery if still within window) or `MarkFailedAsync(isRetryable: false)` with error code `STALE_UPDATE`. For update-before-create: order row not found → `MarkDeferredAsync` + scheduled re-drive (ADR-022). |
| **Why** | Prevents silent data loss from out-of-order application of state changes, which is a known production failure mode in high-throughput integrator scenarios (confirmed by `etranspi` audit). |
| **Not in scope for Delete** | Delete has no ordering dependency (`OrderID` is always known and the create is a prerequisite the validator checks). `SourceSequence` primarily applies to Update/Patch. |
| **Schema impact** | `SourceSequence BIGINT NULL` + `IX_OrderOperation_SourceSequence` on `(CompanyID, OrderID, SourceSequence) WHERE SourceSequence IS NOT NULL`. |
| **Consequences** | `SourceSequence` is a **planned column** — not yet in entity, EF config, or SQL scripts. `IOrderOperationRepository` needs `GetMaxAppliedSourceSequenceAsync`. Add before Create/Update/Patch async sprint (OS-180). |

### ADR-024: Delete accept path wired without a feature flag; payload stored as-received

| | |
|--|--|
| **Status** | **Accepted** (implemented 2026-06-08 — TASK-2.2 / OS-104) |
| **Context** | Wiring the queued Delete handler to `IOrderOperationService.AcceptAsync`. The original task batch (TASK-2.4) proposed a feature-flag dual path (`LegacyOrderEnqueuePublisher` + `TransactionalOrderEnqueuePublisher`) for safe rollback, and stored the message payload with `ExecutionMode` normalized to `InRequest`. |
| **Decision 1 — no feature flag** | TASK-2.4 is **dropped**. The accept-then-publish path is the **only** queued Delete behavior; there is no legacy/dual branch and no rollback toggle. Rationale: rule #13 (operational simplicity) — a strategy-pattern dual publisher was over-engineered for the MVP, the synchronous (`InRequest`) path is untouched, and `AcceptAsync` is implemented and unit-tested. |
| **Decision 2 — store payload as-received (`Queued`)** | `DeleteOrderCommandHandler.HandleQueuedAsync` serializes the command **as received** (`ExecutionMode.Queued`) into `PayloadJson`. Normalizing to `InRequest` is the **publisher's** responsibility — `OrderEnqueuePublisher.PublishQueuedAsync` flips the wire message to `InRequest`. The stored payload stays a faithful record and feeds the idempotency fingerprint (`SerializationOptions.Deterministic`, rule #17). The **consumer** reads `PayloadJson` from `OrderOperation` via `ProcessAsync` (ADR-025) — not the SB message body. |
| **Decision 3 — accept-then-publish ordering** | `AcceptAsync` commits the `OrderOperation` (T1) → return **202** (rule #2) → publish to Service Bus → `MarkPublishedAsync` sets `PublishedUtc`. On idempotency hit (`IsNew=false`) the existing `ResponseKey` is returned; publish is skipped when `PublishedUtc` is already set. A crash between commit and publish leaves the row `Pending`/`PublishedUtc IS NULL`; the caller's retry re-publishes (deduped via `MessageId`) — the accepted ADR-020 dual-write trade-off. |
| **Testing note** | The production `OrderOperationRepository` uses `ExecuteUpdateAsync` (e.g. `MarkPublishedAsync`), which the EF Core **InMemory** provider does not support. Integration tests register an InMemory-safe double, `Api.IntegrationTests/Mocks/InMemoryOrderOperationRepository.cs` (tracked-entity updates with the same semantics), mirroring the existing `NoOpServiceBusPublisher` swap. Production code is unchanged. |
| **Observability (post-review hardening)** | `HandleQueuedAsync` no longer discards `MarkPublishedAsync`'s `bool`: a `false` (0 rows — concurrent publish or vanished row) emits a `LogWarning` with `ResponseKey`/`OrderId`; the publish leg and the idempotency-hit branch emit `LogInformation`. This closes the silent-failure gap on the durable write path (rule #13 / ADR-013 OperationId+State logging). |
| **Null `OrderId` (reviewed, no change)** | A theoretical 500 was flagged: `AcceptAsync` throws `ArgumentException` when both `integratorKey` and `orderId` are null. Confirmed unreachable — `DeleteOrderCommandValidator` runs in the MediatR `ValidationBehavior` and enforces `RuleFor(x => x.OrderId).NotNull()` plus an order-existence rule, so a null/missing `OrderId` is a **400** before the handler. The `AcceptAsync` guard remains as defense-in-depth. |
| **Scope boundary** | This wires only the **accept** half of async Delete. The flow is **not observable end-to-end** until the consumer updates `OrderOperation` state (OS-108) and the poll reads it (OS-105) — both still pending. |
| **Consequences** | Queued Delete now produces a durable, idempotent, published `OrderOperation` row; no rollback flag exists; the stored `PayloadJson` carries `ExecutionMode.Queued`. |

---

### ADR-025: Consumer wiring — ProcessAsync in IOrderOperationService; MessageDisposition pattern; companyId as application property

| | |
|--|--|
| **Status** | **Accepted** (fully implemented 2026-06-08 — TASK-3.1/3.2/3.4; Decisions 1–11) |
| **Decision 1 — ProcessAsync in IOrderOperationService** | Consumer processing logic (`ProcessAsync`) is added to the existing `IOrderOperationService` / `OrderOperationService` rather than a new `IOrderOperationProcessor` class. Section 7.2 already assigns "process lifecycle" to `IOrderOperationService`. A separate processor class would add an abstraction without an architectural mandate. `OrderOperationService` gains `IOrderService` as a constructor dependency. One interface, one class, one DI registration — no new files. |
| **Decision 2 — MessageDisposition return type** | `ProcessAsync` returns `MessageDisposition { Action: Complete \| Abandon \| DeadLetter, Reason?: string }`. `ServiceBusMessageActions` (a `Microsoft.Azure.Functions.Worker` type) is never passed into the Application layer. The Function (`OrderProcessor.cs`) applies message actions based on the returned disposition. This keeps the Application layer fully SDK-agnostic. |
| **Decision 3 — companyId as Service Bus application property** | `IOrderOperationRepository.GetByResponseKeyAsync` requires `companyId` (hard rule #7). The Function must supply it before calling `ProcessAsync`. `OrderEnqueuePublisher.PublishQueuedAsync` sets `EventEnvelope<T>.CompanyId`, and `ServiceBusPublisher.PublishAsync` promotes it to `ApplicationProperties["companyId"]`. State-mutation methods (`TryClaimProcessingAsync`, `ResetToPendingAsync`, `MarkCompletedAsync`, `MarkFailedAsync`) take only `responseKey` — safe because `UQ_OrderOperation_ResponseKey` is unique. **Read-path coercion** (Decision 8) accepts wider wire types defensively. |
| **Decision 4 — IOrderService signature unchanged (TASK-3.3 dropped)** | `IOrderService.DeleteOrderAsync` is not modified. The consumer uses `MessageId` as `ResponseKey` for all `IOrderOperationRepository` state calls and reads `DeleteOrderResponse.OrderID` for `ResultOrderID`. No `responseKey` parameter is needed on `IOrderService`. Breaking the shared interface is rejected per hard rule #15. TASK-3.3 removed. |
| **Decision 5 — No legacy-handler flag (TASK-3.5 dropped)** | The "legacy path" (`OrderMessageHandler` → `IOrderService` with no state machine) is the broken behavior being corrected. A runtime toggle to restore it would re-introduce Critical risk R1 (hard rule #3 violation). The `AsyncProcessing:Enabled=false` Phase 0 kill switch is the correct rollback. Same principle as ADR-024 which dropped the dual publisher. TASK-3.5 removed. |
| **Open Q2 resolved (for TASK-3.2)** | On permanent failure, `ProcessAsync` calls `MarkFailedAsync` then returns `MessageDisposition.Complete` (option A). Rationale: stops Service Bus retry counter burning; failure is surfaced through `OrderOperation.State=Failed` + `ErrorCode` in the DB, which is the canonical failure signal. DLQ reserved for truly unrecoverable wire-level failures (missing `companyId`, invalid `MessageId`, invalid `backendEnvironment`) that occur before `ProcessAsync` is called. |
| **Decision 6 — Failed terminal redelivery short-circuit** | `ProcessAsync` treats `State=Failed` like `State=Completed` for Service Bus ack: duplicate delivery → `MessageDisposition.Complete` with no claim, no `IOrderService` call. Rationale: if `MarkFailedAsync` committed but `CompleteMessageAsync` failed (or the function crashed between them), redelivery must not loop through `Abandon` until SB max delivery. The DB row is the failure source of truth; SB ack is idempotent cleanup. Complements Open Q2 option A (ADR-025). |
| **Decision 7 — Stale `Processing` reclaim (crash recovery)** | `TryClaimProcessingAsync` accepts an optional `staleProcessingBeforeUtc`. When set, a row in `Processing` with `StartedUtc` before that instant may be reclaimed (refreshes `StartedUtc`, mirrors `deliveryCount`). `OrderOperationService` passes `UtcNow - StaleProcessingMinutes` from config (`OrderOperation:StaleProcessingMinutes`, default **10**; `0` disables stale reclaim). Rationale: worker crash after claim but before `MarkCompleted`/`MarkFailed` left rows stuck in `Processing` with no reclaim path. Fresh `Processing` (another active worker) still fails claim → `Abandon`. Threshold must exceed p99 processing time to avoid double-execution on slow workers. |
| **Decision 8 — `companyId` application-property coercion** | `OrderProcessor` reads `companyId` via `ServiceBusMessageProperties.TryParseCompanyId` (`Application/Common/`), accepting `short`, `byte`, in-range `int`/`long`, or parseable string — not strict `is short` pattern match. Rationale: Service Bus clients often deserialize numeric application properties as wider integer types; strict typing caused false `MissingCompanyId` DLQ on otherwise valid messages. Publisher still sets `short`; coercion is defensive on the consumer read path only. |
| **Decision 9 — ResetToPending before Abandon (transient retry path)** | After a successful claim (`Pending→Processing`), a **transient** exception must not leave the row in fresh `Processing` (which blocks reclaim until `StaleProcessingMinutes` and causes Abandon-only loops without re-dispatch). `IOrderOperationRepository.ResetToPendingAsync(responseKey)` reverts `Processing→Pending` and clears `StartedUtc` before `ProcessAsync` returns `MessageDisposition.Abandon`. Rationale: SB redelivery intervals (seconds) are far shorter than stale-reclaim threshold (minutes); without reset, `TryClaimProcessingAsync` fails on every retry and business logic never re-runs. Option A (explicit reset) chosen over delivery-count-based reclaim for clearer poll UX (`State=Pending` during retry). |
| **Decision 10 — Verify terminal mark transitions** | `MarkCompletedAsync` and `MarkFailedAsync` return `bool`; `ProcessAsync` must not return `Complete` when the mark updated 0 rows. On `false`: log error, call `ResetToPendingAsync`, return `Abandon`. Rationale: side effect may have succeeded (e.g. Delete) while DB state stuck in `Processing` — reset allows idempotent retry to complete the state transition; if side effect did not run, retry re-executes dispatch. Prevents SB ack with poll still showing `Processing`. |
| **Decision 11 — OrderProcessor disposition safety net** | `OrderProcessor` wraps the `MessageDisposition` → `ServiceBusMessageActions` switch in try/catch: log disposition + `MessageId` on failure, then **rethrow** so the Functions runtime retries the invocation. Rationale: infra faults on `CompleteMessageAsync`/`AbandonMessageAsync`/`DeadLetterMessageAsync` should not fail silently; inbox dedup limits duplicate side effects on retry. |
| **Consequences** | `OrderOperationService` is now the single lifecycle owner for Accept, Process, and Status. `OrderProcessor.cs` Function is a thin adapter: extract `backendEnvironment` + `companyId` → call `ProcessAsync` → apply `MessageDisposition` (with disposition try/catch). `ExceptionClassifier` static class (`Application/Common/`) classifies transient/permanent exceptions (ADR-021). `OrderMessageHandler` removed — dispatch lives in `ProcessAsync` (Delete implemented; Create/Update/Patch stubs return `NOT_IMPLEMENTED` until OS-180). Config: `OrderOperation:StaleProcessingMinutes` via `OrderOperationConsumerSettings` (registered in `AddApplicationServices`; default **10** on the property; optional override through `IConfiguration` e.g. Azure Function App Settings). Repository adds `ResetToPendingAsync`. |

---

## 7. Target Architecture (Approved)

> **MVP delta (ADR-019 + ADR-020):** The flows in 7.2–7.9 describe the full evolved design. For the **current MVP**: (1) there is **no `OrderOperationInbox`** — consumer dedupe is the `State` + atomic claim (ADR-019); (2) there is **no outbox `BackgroundService`** — the API publishes directly after the T1 commit and the outbox columns are a future hook (ADR-020); (3) `PublishStatus` is **not a column** — "unpublished" is `PublishedUtc IS NULL` (ADR-018). Read references to "outbox worker", "inbox", and "PublishStatus" below as the deferred target, not today's code.

### 7.1 High-level target diagram

```mermaid
sequenceDiagram
    participant C as Client
    participant API as Order API
    participant DB as OrderOperation SQL
    participant Pub as Outbox BackgroundService
    participant SB as Service Bus Session
    participant Fn as OrderProcessor
    participant OS as IOrderService
    participant GRO as GroupageOrder SQL

    C->>API: DELETE Prefer respond-async
    API->>DB: BEGIN TRAN INSERT OrderOperation Pending
    API->>DB: COMMIT
    API-->>C: 202 ResponseKey equals OperationId
    Pub->>DB: claim Pending publish
    Pub->>SB: SendMessage SessionId
    Note over Pub,SB: MVP: API publishes directly after accept (ADR-020) — no BackgroundService yet
    Pub->>DB: Published
    SB->>Fn: deliver
    Fn->>DB: Pending to Processing dedup
    Fn->>OS: DeleteOrderAsync
    OS->>GRO: soft delete txn
    Fn->>DB: Completed
    Fn->>SB: CompleteMessage
    C->>API: GET operations ResponseKey
    API->>DB: return Completed
```

### 7.2 Components

| Component | Responsibility |
|-----------|----------------|
| `IOrderOperationService` | Accept, publish claim, process lifecycle, poll |
| `OrderOperation` (SQL) | Durable operation + outbox payload + idempotency |
| Outbox `BackgroundService` | Poll and publish to Service Bus |
| `OrderProcessor` Function | Extract `responseKey`/`companyId`/`backendEnvironment` → `IOrderOperationService.ProcessAsync` → apply `MessageDisposition` (ADR-025) |
| `GetProcessedOrder` | Read `OrderOperation` by OperationId + CompanyId |
| `IServiceBusPublisher` | Unchanged send primitive; used only by outbox publisher |

### 7.3 Request lifecycle (async — target)

1. Validate command; server computes idempotency key (SHA256 fingerprint + 10-min bucket)
2. If duplicate (point lookup on `UX_OrderOperation_Idempotency` hits) → return existing 202
3. `BEGIN TRAN` → insert `OrderOperation` (`Status=Pending`, `PublishStatus=Pending`, `PayloadJson`)
4. `COMMIT` → return **202** (`ResponseKey = OperationId`)
5. Client polls until `Completed` / `Failed` / `Deferred`

### 7.4 Processing lifecycle

| Step | Actor | Action |
|------|-------|--------|
| 1 | Outbox worker | Claim row → send SB → `PublishStatus=Published` |
| 2 | Function | Receive message |
| 3 | Function | If `Completed` → complete SB, exit |
| 4 | Function | `Pending/Deferred` → `Processing` |
| 5 | Function | Execute `IOrderService` (Delete first) |
| 6 | Function | `Completed` or `Failed` or `Deferred` |
| 7 | Function | `CompleteMessageAsync` (after DB commit) |

### 7.5 Message lifecycle

```
Created (outbox) → Published (SB) → Delivered → Processing → Completed (ack)
                                      ↓ retry/abandon
                                    DLQ (after maxDeliveryCount or permanent fail)
```

### 7.6 Recovery lifecycle

| Failure | Recovery |
|---------|----------|
| Outbox pending | Publisher retries with backoff |
| Publish exhausted | `Failed`; ops alert; manual fix + replay |
| Transient consume fail | Abandon → redelivery |
| DLQ | OS-122 script replay |
| SQL lost | Standard SQL PITR; outbox republish from `OrderOperation` rows |

### 7.7 Replay lifecycle (MVP)

1. Identify `OperationId` or DLQ message
2. Verify `OrderOperation` status
3. DLQ script resubmits to topic with same `MessageId` OR reset publish status
4. Inbox dedup prevents double side effects if already `Completed` or `Failed` (ADR-025 Decision 6)

### 7.8 State machine — OrderOperation.Status

```mermaid
stateDiagram-v2
    [*] --> Pending: API accept
    Pending --> Processing: Function start
    Processing --> Completed: success
    Processing --> Failed: permanent error
    Processing --> Pending: ResetToPending (transient / mark failure)
    Processing --> Deferred: dependency wait
    Processing --> Processing: stale reclaim (StartedUtc expired)
    Deferred --> Processing: retry ready
    Pending --> Failed: publish failed max retries
```

**Consumer redelivery (ADR-025 Decisions 6–11):**

- **`Completed` or `Failed` redelivery** → `ProcessAsync` returns `MessageDisposition.Complete` immediately (no side effects, no claim). SB message is ack'd idempotently.
- **Transient failure after claim** → `ResetToPendingAsync` then `Abandon` (Decision 9). Next delivery re-claims from `Pending` and re-runs dispatch.
- **Stale `Processing`** → `TryClaimProcessingAsync` may reclaim when `StartedUtc` is older than `OrderOperation:StaleProcessingMinutes` (default 10 from `OrderOperationConsumerSettings`). Refreshes `StartedUtc` and re-executes dispatch. Optional override via `IConfiguration` section `OrderOperation` (e.g. Azure Function App Settings `OrderOperation__StaleProcessingMinutes`).
- **Fresh `Processing`** (another worker active) → claim fails → `Abandon` until stale threshold or worker completes.
- **`MarkCompleted`/`MarkFailed` returns false** → `ResetToPendingAsync` then `Abandon` (Decision 10); do not ack SB as Complete.
- **SB disposition infra failure** → `OrderProcessor` logs and rethrows (Decision 11); Functions runtime retries; inbox dedup prevents duplicate side effects when terminal state already committed.

**PublishStatus** (orthogonal): `Pending` → `Publishing` → `Published` | `Failed`

### 7.9 Transaction boundaries

| Boundary | Operations |
|----------|------------|
| **T1 — Accept** | Insert `OrderOperation` |
| **T2 — Publish** | Update publish columns + SB send (update after send or idempotent send) |
| **T3 — Process** | Update order + update `OrderOperation` + inbox status |
| **T4 — Ack** | Service Bus complete (after T3 commit) |

### 7.10 Consistency guarantees

| Guarantee | Mechanism |
|-----------|-----------|
| No 202 without durable intent | T1 commit before response |
| At-least-once delivery | Service Bus |
| At-most-once side effects | Inbox/status dedup |
| Ordering per order | Sessions |
| Eventual publish | Outbox worker |

### 7.11 Reliability guarantees

- No silent message loss (Phase 0 + process before complete)
- Failed operations visible to clients
- Recoverable outbox backlog
- DLQ alerting

### 7.12 Scalability characteristics

- Horizontal scale: multiple API instances (outbox claim via RowVersion/UPDLOCK)
- Horizontal scale: multiple Function instances (session-limited per entity)
- SQL: single `dbo.OrderOperation` table adequate for MVP; index tuning if contention
- Bottleneck watch: outbox poll, session hot keys

### 7.13 SQL Server performance considerations

The existing SQL Server is a known intermittent bottleneck. Adding `OrderOperation` is safe at moderate volume but has five structural risks that must be understood before production load.

#### Risk 1 — `nvarchar(max)` PayloadJson causes LOB page I/O

`PayloadJson` is typed `nvarchar(max)` with a 1 MB guard. SQL Server stores `nvarchar(max)` as LOB (row overflow) pages once a value exceeds 8,000 bytes. Even at typical payload sizes of 5–50 KB, overflow storage applies. Every query that returns a full `OrderOperation` row — including the poll path and the outbox worker — reads LOB pages in addition to the main data page. This multiplies I/O per query. **Resolved for the poll path:** `GetStatusAsync` now uses `GetStatusProjectionAsync`, which projects into `OrderOperationStatus` and selects only status columns, so the poll path no longer touches the LOB. The outbox worker still reads the full row by design (it needs the payload to process).

#### Risk 2 — `IncrementReadCount` fires a write on every poll call

`GetStatusAsync` calls `IncrementReadCountAsync` unconditionally on every invocation. If a client polls every 2 seconds while waiting for a 30-second operation that is 15 UPDATE statements per operation purely for an observability counter. Under concurrent polling this creates write contention on otherwise-idle rows.

#### Risk 3 — No purge job means unbounded table growth

90-day retention is documented but not implemented. Without a purge job the table grows indefinitely, degrading range-scan performance on `IX_OrderOperation_State_CreationDate` and increasing index maintenance time. The filtered outbox index (`WHERE PublishedUtc IS NULL`) stays small by design; the main table does not.

#### Risk 4 — 6 indexes maintained on every INSERT and state transition

Every INSERT updates 6 index B-trees. Every state transition (3–4 per request lifecycle) updates at least `IX_OrderOperation_State_CreationDate`. The 3 filtered indexes remain sparse, which is good; the non-filtered indexes grow with the table.

#### Risk 5 — Full-row read in the poll path includes PayloadJson unnecessarily

`GetByResponseKeyAsync` returns the complete `OrderOperation` entity. The poll endpoint (`GetStatusAsync`) only needs `State`, `CompletedUtc`, `ErrorCode`, `ErrorMessage`, and `ResultOrderId`. Reading the full row on every poll call includes up to 1 MB of JSON that the client never sees.

#### Mitigations

| Risk | Mitigation | Priority |
|------|------------|----------|
| PayloadJson in poll path | Add a DTO projection query to `IOrderOperationRepository` that selects only status columns; wire it into `GetStatusAsync` before production | **Must-have before production** |
| `IncrementReadCount` on every poll | Make fire-and-forget (not awaited) or drop entirely if `ReadCount` is observability-only; consider batch-increment | Should-have |
| No purge job | Implement SQL Agent job or `IHostedService` sweeper early — do not wait until the table is large; target 90-day retention for terminal rows | Must-have before production |
| Table growth without partitioning | Plan a `CreationDate`-based partition scheme now even if not applied at MVP; apply when monthly row count exceeds 500 K | Plan now, apply later |
| PayloadJson column type | Consider capping at `nvarchar(4000)` for typical payloads — keeps all data on the main data page; make the 1 MB check a validation concern only | Should-have |

#### Overall verdict

The design is not dangerous at moderate volume — all query paths are indexed and state transitions are narrow single-row operations. The concern is not query design but two cumulative issues: reading a `nvarchar(max)` column far more often than necessary, and issuing a write on every poll call. Together these could materially increase I/O on an already-stressed server as concurrent async traffic grows.

**The single most impactful change before going to production: do not read `PayloadJson` in the poll path.** The poll endpoint needs only five columns; returning the full entity including up to 1 MB of JSON on every client poll call is pure wasted I/O. Implementing a DTO projection in `IOrderOperationRepository` removes this LOB read entirely from the status poll hotpath.

---

## 8. Target Architecture (Original — Superseded Reference)

> **Status: Superseded by Section 7.** Preserved for context and future scaling.

The initial review proposed:

- **Separate tables:** `OutboxMessage`, `InboxMessage`, `ProcessingHistory`, `RetryTracking`, `DeadLetterTracking`, `IdempotencyRecord`, `DistributedLock`
- **6+ sprint program** with extensive ops tooling, admin APIs, dashboards per metric
- **~100+ Jira tickets** — rejected as over-engineered for current scope
- **Full replay admin API** — deferred
- **Chaos testing program** — deferred
- **Rate limiting / backpressure** — deferred

**Why superseded:** Team constraint — minimum complexity, minimum tables, Delete baseline, 3-sprint MVP.

**When to revisit:** SQL outbox contention, need compliance audit trail, multi-region, or dedicated ops team requiring DLQ tracking table.

---

## 9. Data Model Design

### 9.1 Approved MVP: `dbo.OrderOperation`

#### Purpose
Single source of truth for: request tracking, outbox, consumer dedup, idempotency, poll status, retry visibility.

#### Columns (implemented model — see ADR-018)

| Column | Type | Purpose |
|--------|------|---------|
| `OrderOperationID` | `bigint` IDENTITY PK | Surrogate clustered key |
| `CompanyID` | `smallint` | Tenant (audit) |
| `CreationDate` | `datetime` default `getutcdate()` | Audit |
| `ModificationDate` | `datetime` null | Audit |
| `CreatorID` | `bigint` null | Audit |
| `EditorID` | `bigint` null | Audit |
| `ResponseKey` | `uniqueidentifier` UNIQUE | ResponseKey / MessageId / correlation |
| `CustomerID` | `int` | Tenant |
| `UserID` | `bigint` | Actor |
| `OperationType` | `tinyint` | Create=0, Update=1, Delete=2, Patch=3 |
| `State` | `tinyint` | Pending=0, Processing=1, Completed=2, Failed=3, Deferred=4 |
| `IdempotencyKey` | `nvarchar(128)` null | Server-computed `SHA256(CompanyId:OperationType:IntegratorKey/OrderId:payload):timeBucket`; 10-min dedup window baked into key; filtered unique `(CompanyId, IdempotencyKey)` |
| `SessionKey` | `nvarchar(200)` null | `{companyId}:{orderId}` |
| `IntegratorKey` | `nvarchar(100)` null | External key |
| `OrderID` | `int` null | Target order for Update/Delete/Patch |
| `PayloadJson` | `nvarchar(max)` | Outbox envelope body (max-length guarded). **Production rule:** poll/status queries must never read this column — use a DTO projection that selects only `State`, `CompletedUtc`, `ErrorCode`, `ErrorMessage`, `ResultOrderId`. Reading the full row on every poll call causes LOB page I/O for data the client never needs. See section 7.13. |
| `ResultOrderID` | `int` null | Outcome |
| `ErrorCode` | `nvarchar(50)` null | Failure code |
| `ErrorMessage` | `nvarchar(2000)` null | Failure detail |
| `IsRetryable` | `bit` null | Failed retry hint |
| `StartedUtc` | `datetime2(7)` null | Processing start |
| `CompletedUtc` | `datetime2(7)` null | Terminal time |
| `PublishedUtc` | `datetime2(7)` null | Outbox publish time (`NULL` = unpublished) |
| `PublishAttempts` | `int` default 0 | Publish retries |
| `NextPublishUtc` | `datetime2(7)` null | Publish backoff + deferred retry schedule |
| `ReadCount` | `int` default 0 | Poll count (observability) |
| `DeliveryCount` | `int` default 0 | Service Bus delivery count mirrored on the latest claim (observability + future stale-`Processing` reclaim cap). SB owns the actual retry/DLQ (ADR-020) |
| `RowVersion` | `rowversion` | Optimistic concurrency |

#### Keys & constraints

- PK (clustered): `OrderOperationID`
- UNIQUE: `ResponseKey` (`UQ_OrderOperation_ResponseKey`)
- UNIQUE (filtered): `(CompanyID, IdempotencyKey)` WHERE `IdempotencyKey IS NOT NULL` (`UX_OrderOperation_Idempotency`)

#### Indexes

- `IX_OrderOperation_Outbox` on `(NextPublishUtc)` WHERE `PublishedUtc IS NULL`
- `IX_OrderOperation_Company_ResponseKey` on `(CompanyID, ResponseKey)`
- `IX_OrderOperation_State_CreationDate` on `(State, CreationDate)`

#### Planned additions (not yet in entity / config / scripts)

The following columns are **documented and decided** but have not been added to the codebase yet. Each has its own ADR below. Add them in a future task before the consumer wiring sprint.

| Column | Type | ADR | Purpose |
|--------|------|-----|---------|
| `AttemptCount` | `int` default 0 | ADR-022 | App-level defer/re-drive counter. `MarkDeferredAsync` increments it; consumer compares against a configured cap (e.g. 5) and transitions to `Failed` when exceeded. Prevents infinite deferred loops independently of `DeliveryCount`. Requires a new non-clustered index for scheduled re-drive queries. |
| `SourceSequence` | `bigint` null | ADR-023 | Client-provided event sequence number for stale-update guarding. Consumer reads `GetMaxAppliedSourceSequenceAsync(companyId, orderId)` before applying; lower sequence → skip. Guards against out-of-order delivery without sessions. |

Associated indexes (planned):
- `IX_OrderOperation_SourceSequence` on `(CompanyID, OrderID, SourceSequence)` WHERE `SourceSequence IS NOT NULL`

#### Retention

- Completed: purge/archive after **90 days** (OS-123)
- Failed: retain 90 days minimum for support

#### Relationships

- Logical link to `dbo.GroupageOrder` via `OrderID` + `CompanyID` — no FK required for MVP

### 9.2 ~~Optional: `dbo.OrderOperationInbox`~~ — REMOVED (ADR-019)

This table was implemented and then **removed**. Consumer dedupe is provided entirely by the
`OrderOperation.State` machine + the atomic `TryClaimProcessingAsync` claim, because
`MessageId == ResponseKey == OperationId` (1:1). The `DeliveryCount` the inbox used to track now
lives on `OrderOperation`. See **ADR-019** for the rationale and removal scope.

### 9.3 Superseded multi-table designs (reference only)

| Table | Original purpose | MVP status |
|-------|------------------|------------|
| `OutboxMessage` | Separate outbox | **Merged** into OrderOperation (columns retained; worker deferred — ADR-020) |
| `InboxMessage` | Consumer dedup | **Removed** — State-based dedupe (ADR-019) |
| `ProcessingHistory` | Audit trail | **Deferred** — use logs + StatusReason |
| `RetryTracking` | Retry audit | **Deferred** — columns on OrderOperation |
| `DeadLetterTracking` | DLQ mirror | **Deferred** — script + logs |
| `IdempotencyRecord` | Cached HTTP response | **Merged** into OrderOperation or cache columns |
| `DistributedLock` | Custom locking | **Rejected** for MVP |
| RequestTracking | Operation lifecycle | **Merged** into OrderOperation |

### 9.4 EF Core

- Entities in `Domain/Entities/OrderOperation.cs` (+ `Domain/Enums/OrderOperationState.cs`)
- Configured in `Persistence/Context/Configurations/OrderOperationConfiguration.cs`
- `DbSet<OrderOperation>` exposed on `IDbContext` / `DataContext` and the read/write context abstractions
- Schema delivered via idempotent scripts under `Scripts/` (DBA-managed; not EF migrations)

### 9.5 Future capabilities & in-place hooks

The single-table MVP is deliberately built so the following can be added **without a schema change** —
each capability already has its backing columns/indexes in place:

| Future capability | Backing hooks already present | What still needs building |
|-------------------|-------------------------------|---------------------------|
| **Outbox sweeper** (recover the dual-write gap; ADR-020) | `PublishedUtc`, `PublishAttempts`, `NextPublishUtc`, filtered `IX_OrderOperation_Outbox` (`WHERE PublishedUtc IS NULL`), `GetUnpublishedBatchAsync` + `MarkPublishedAsync` | A `BackgroundService`/Function timer that claims and republishes |
| **Deferred / update-before-create scheduler** | `State=Deferred`, `NextPublishUtc` (retry time), `MarkDeferredAsync`, claim accepts `Deferred → Processing` | A scheduler that re-drives due `Deferred` rows (not used by Delete — ADR-012 fails fast) |
| **Capped application-level re-drive** (ADR-022) | `State=Deferred`, `MarkDeferredAsync`, `NextPublishUtc` | Add `AttemptCount` column (planned — see Section 9.1); increment on each defer; cap against config; `MarkFailedAsync` when exceeded |
| **Ordering for bursts of updates** | `SessionKey` (`{CompanyId}:{OrderId}`) persisted; Service Bus sessions enforce per-order FIFO | Enable sessions on the subscription (OS-111) |
| **Stale-`Processing` reclaim** (crash mid-processing) | `StartedUtc`, `DeliveryCount`, `TryClaimProcessingAsync(staleProcessingBeforeUtc)`, `OrderOperationConsumerSettings.StaleProcessingMinutes` | **Implemented** (ADR-025 Decision 7). Optional `ResetToPendingAsync` for transient/mark-failure retry (Decision 9/10) |
| **Out-of-order / stale-update guard** (ADR-023) | `OrderID` persisted; `IX_OrderOperation_State_CreationDate` | Add `SourceSequence` column (planned — see Section 9.1); `GetMaxAppliedSourceSequenceAsync`; skip lower sequences |
| **Consumer exception classification** (ADR-021) | `IsRetryable`, `ErrorCode`/`ErrorMessage`, `MarkFailedAsync`, `ResetToPendingAsync` | **Implemented** — `ExceptionClassifier`, `MessageDisposition`, `OrderProcessor` disposition routing (ADR-025) |
| **Retention / purge** | `IX_OrderOperation_State_CreationDate` | Purge/archive job (OS-123) |
| **Create / Update / Patch verbs** | `OperationType` (tinyint), generic `PayloadJson`, `OrderID`/`ResultOrderID` | Reuse the same `IOrderOperationService` + handlers per verb (OS-180) |

Retry ownership summary: **Service Bus owns consumer retries** (`maxDeliveryCount` → DLQ); **the table owns publish retries** (only once the sweeper exists). The two never overlap.

---

## 10. Messaging Design

### 10.1 Service Bus configuration (target)

| Setting | Current | Target |
|---------|---------|--------|
| Topic | `sbt-orderevent` | Same |
| Subscription | `sbs-orderprocessor` | Same or `sbs-orderprocessor-v2` if sessions migration |
| Duplicate detection | true | true |
| Sessions | false | **true** |
| TTL | P14D | P14D |
| maxDeliveryCount | 10 | 10 |
| lockDuration | PT1M | **PT5M** |
| deadLetteringOnMessageExpiration | true | true |

### 10.2 Message contract (unchanged)

`EventEnvelope<T>` — `MessageId`, `CorrelationId`, `OperationType`, `EntityType`, `Source`, `Version`, `TimestampUtc`, `Data`

**Delete envelope:** `OperationType=Delete`, `Data=DeleteOrderCommand` with `ExecutionMode=InRequest`

### 10.3 Session usage

```
SessionId = "{CompanyId}:{EntityId}"
```

For Delete, `EntityId` = `OrderId` (always known).

### 10.4 Duplicate detection

- Broker: `MessageId = OperationId` (GUID)
- Application: `OrderOperation` status Completed

### 10.5 Retry strategy

| Layer | Behavior |
|-------|----------|
| Outbox | Exponential backoff, max attempts → PublishStatus Failed |
| Function transient | AbandonMessageAsync |
| Function permanent | Failed status + complete/DLQ |
| Subscription | 10 deliveries before DLQ |

### 10.6 DLQ strategy

- Alert on DLQ depth > 0
- OS-122 manual replay script
- Do not immediate DLQ all exceptions (fix current bug)

### 10.7 Ordering strategy

Sessions per order — no custom lock table for MVP.

### 10.8 Message versioning

- Envelope `Version = v1` (default)
- Invalid version → permanent fail

### 10.9 Correlation strategy

- `OperationId` = `MessageId` = `CorrelationId` (initial)
- Add `X-Correlation-Id` HTTP propagation (should-have)

### 10.10 Throughput

- Scale Function instances; sessions limit per-order parallelism
- Outbox batch publish (configurable batch size)
- Prefetch 0–1 initially

---

## 11. Azure Function Design

### 11.1 Concurrency (target host.json)

```json
{
  "version": "2.0",
  "functionTimeout": "00:10:00",
  "extensions": {
    "serviceBus": {
      "maxConcurrentCalls": 16,
      "maxConcurrentSessions": 8,
      "prefetchCount": 0,
      "autoCompleteMessages": false,
      "maxAutoLockRenewDuration": "00:09:00"
    }
  },
  "logging": {
    "applicationInsights": {
      "samplingSettings": {
        "isEnabled": true,
        "excludedTypes": ""
      }
    }
  }
}
```

Start conservative in UAT; tune upward.

### 11.2 Retry policies

- Rely on SB redelivery + application classification
- No Durable Functions retry orchestration

### 11.3 Poison message handling

- Permanent errors → `OrderOperation.Failed`
- Complete message to stop infinite loop OR DLQ with explicit reason

### 11.4 Observability / telemetry

- Application Insights on Function
- Log OperationId, MessageId, CompanyId, Status on every invocation
- **Remove** Exception exclusion from sampling

### 11.5 Scaling

- Consumption or Premium based on VNet/SQL latency
- Scale on active messages + CPU

### 11.6 Resource consumption

- Session concurrency × instances ≤ planned throughput
- SQL connection pooling — align with API

---

## 12. Security & Reliability

| Area | Strategy |
|------|----------|
| **Data integrity** | Transactional accept; process-before-complete |
| **Replay protection** | Idempotency keys; auth on future admin endpoints |
| **Duplicate protection** | Idempotency + inbox status + broker dedup |
| **Auditability** | OrderOperation rows + structured logs (MVP) |
| **Failure isolation** | Failed operations don't block others (non-session) |
| **Recovery** | Outbox retry, DLQ script, SQL PITR |
| **Disaster recovery** | Same as SQL + SB namespace backup; document replay from OrderOperation |
| **Tenant isolation** | CompanyId on all operation queries |

---

## 13. Observability

### 13.1 MVP (required)

| Item | Implementation |
|------|----------------|
| Structured logging | OperationId, MessageId, CompanyId, OperationType, Status |
| Alerts | Outbox pending > 5 min; DLQ > 0; Failed rate spike |
| Health | SQL + optional SB check |

### 13.2 Should-have

| Item | Implementation |
|------|----------------|
| Correlation middleware | X-Correlation-Id |
| Single Azure dashboard | 4 tiles: accepted, completed, failed, outbox lag |
| OpenTelemetry spans | Accept, Publish, Process |

### 13.3 Deferred

- Admin portal
- DeadLetterTracking table sync
- Full chaos program
- Per-panel dashboard tickets

### 13.4 Manual recovery (MVP)

- OS-122 DLQ replay script
- Runbook: disable async flag, drain outbox

---

## 14. Implementation Roadmap

### Phase 0 — Production safety (Sprint 1, week 1)

| | |
|--|--|
| **Goal** | Stop silent message loss |
| **Scope** | OS-101 disable false completion; `AsyncProcessing:Enabled=false` in prd |
| **Dependencies** | None |
| **Deliverables** | Feature flag; runbook |
| **Risks** | Async unavailable in prd (acceptable) |
| **Validation** | No complete without processing in prd |
| **Rollback** | Re-enable only after Phase 2 |

### Phase 1 — Schema + operation service (Sprint 1)

| | |
|--|--|
| **Goal** | Durable operation foundation |
| **Scope** | OS-102, OS-103 |
| **Dependencies** | DBA sign-off |
| **Deliverables** | OrderOperation table; IOrderOperationService |
| **Validation** | Unit tests; migration on dev |

### Phase 2 — Delete baseline + poll (Sprint 1–2)

| | |
|--|--|
| **Goal** | End-to-end accept + poll for Delete |
| **Scope** | OS-104, OS-105 |
| **Dependencies** | Phase 1 |
| **Deliverables** | Delete async uses accept; GetProcessedOrder from OrderOperation |
| **Validation** | Integration: accept creates row; poll Pending |

### Phase 3 — Outbox publisher (Sprint 2)

| | |
|--|--|
| **Goal** | Reliable publish to SB |
| **Scope** | OS-106 |
| **Dependencies** | Phase 2 |
| **Deliverables** | BackgroundService publisher |
| **Validation** | Message arrives on topic; Published status |

### Phase 4 — Function consumer (Sprint 2)

| | |
|--|--|
| **Goal** | Real Delete processing |
| **Scope** | OS-107, OS-108, OS-109 |
| **Status** | **Done** (2026-06-08 — ADR-025) |
| **Dependencies** | Phase 3 (deferred — direct publish used) |
| **Deliverables** | Function → `ProcessAsync` → `IOrderService`; abandon/DLQ/classification |
| **Validation** | OS-150 SB-trigger E2E remains Phase 6 |

### Phase 5 — Idempotency + sessions + defer (Sprint 3)

| | |
|--|--|
| **Goal** | Client retry safety + ordering |
| **Scope** | OS-110, OS-111, OS-112 |
| **Dependencies** | Phase 4 |
| **Deliverables** | Server-side idempotency (ADR-008); sessions enabled |
| **Validation** | Duplicate request test; session order smoke |

### Phase 6 — Observability + rollout (Sprint 3)

| | |
|--|--|
| **Goal** | Production canary |
| **Scope** | OS-113, OS-114, OS-121, OS-150 |
| **Dependencies** | Phase 5 |
| **Deliverables** | Alerts; integrator doc; Delete-only canary |
| **Validation** | 24h canary; rollback drill |

### Phase 7 — Hardening & ops (Sprint 4+)

| | |
|--|--|
| **Goal** | Broader verb support + ops |
| **Scope** | OS-180, OS-122, OS-123, OS-120, OS-125 |
| **Deliverables** | Create/Update/Patch; retention; DLQ script |
| **Validation** | Extended E2E |

### Phase 8 — Deferred enhancements

| | |
|--|--|
| **Scope** | OS-181 RowVersion; OS-182 admin API; OS-183 separate outbox; OS-184 full replay platform |
| **Status** | Not scheduled |

---

## 15. Jira / Story Backlog Reference

### MUST HAVE (P0)

| Story | Title |
|-------|-------|
| OS-101 | Phase 0: Stop false message completion |
| OS-102 | Schema: ordersvc.OrderOperation |
| OS-103 | IOrderOperationService |
| OS-104 | Delete async → accept pattern (baseline) — **DONE** (TASK-2.2 / ADR-024): queued handler accepts to `OrderOperation`, 202 after commit, publish-after-commit, no feature flag |
| OS-105 | GetProcessedOrder real implementation — **PENDING (next, end-to-end)**: read `OrderOperation` via `IOrderOperationService.GetStatusAsync`; map `OrderOperationState → OperationState` (`Completed→Succeeded`, `Failed→Failed`, `Pending/Processing/Deferred → Pending`); filter by `CompanyId`; unknown key → `Pending` (Open Q1). For Delete the poll `OrderID` must come from `OrderOperation` (`ResultOrderId`/`OrderId`) since the `GroupageOrder` row is gone |
| OS-106 | Outbox BackgroundService publisher — Deferred (ADR-020) |
| OS-107 | Function DI: Persistence + Application — **DONE**: `AddFunctionAppServices` → `AddApplicationServices` + `AddPersistenceServices`; `OrderProcessor` injects `IOrderOperationService` (repository via service, not directly) |
| OS-108 | Function: Delete processor — **DONE** (TASK-3.2/3.4 / ADR-025): `ProcessAsync` state machine (load → claim → dispatch Delete → `MarkCompletedAsync`); terminal `Completed`/`Failed` short-circuit; stale reclaim (Decision 7); `ResetToPendingAsync` (Decision 9); mark verification (Decision 10). Create/Update/Patch stubs → `NOT_IMPLEMENTED` (OS-180) |
| OS-109 | Transient abandon vs permanent fail/DLQ — **DONE** (TASK-3.1/3.2 / ADR-021/025): `ExceptionClassifier`; transient → reset + Abandon; permanent → `MarkFailed` + Complete when mark succeeds; wire-level failures → DLQ before `ProcessAsync` |
| OS-110 | Server-side idempotency fingerprint — **DONE for Delete accept** (ADR-008); Create/Update/Patch accept still OS-180 |
| OS-111 | Service Bus sessions |
| OS-112 | Deferred processing pattern |
| OS-113 | Feature flags + canary rollout |
| OS-114 | Core observability (3 alerts) |
| OS-150 | Integration tests: Delete E2E async `Completed` — **PENDING**: SB-trigger path through Function; `OrderOperationProcessIntegrationTests` covers `ProcessAsync` directly today |

### SHOULD HAVE (P1)

| Story | Title |
|-------|-------|
| OS-120 | host.json + subscription tuning |
| OS-121 | Integrator documentation |
| OS-122 | DLQ reprocess script |
| OS-123 | Retention job |
| OS-124 | ~~OrderServiceClient Idempotency-Key~~ (obsolete - idempotency is server-side, ADR-008) |
| OS-125 | OperationState Completed vs Succeeded mapping |

### LATER (P2+)

| Story | Title |
|-------|-------|
| OS-180 | Apply pattern to Create/Update/Patch (one story) |
| OS-181 | GroupageOrder RowVersion |
| OS-182 | Admin support API |
| OS-183 | Separate outbox table if needed |
| OS-184 | Full replay portal / chaos program |

---

## 16. Current Implementation Status

| Phase | Status | Notes |
|-------|--------|-------|
| Phase 0 — Production safety | **Not Started** | OS-101 prod kill switch (`AsyncProcessing:Enabled=false`); consumer Delete path now writes `OrderOperation` state but **poll + canary still block prod enablement** |
| Phase 1 — Schema + service | **Done** | `dbo.OrderOperation` data layer; `IOrderOperationRepository`; `IOrderOperationService` (`AcceptAsync`/`GetStatusAsync`) |
| Phase 2 — Delete + poll | **In Progress** | Delete **accept done** (OS-104). Delete **consumer done** (OS-108/OS-109 — Phase 4). **Poll pending** (OS-105). Create/Update/Patch still direct-publish (OS-180). **Next for observable Delete E2E:** OS-105 only |
| Phase 3 — Outbox publisher | **Deferred (ADR-020)** | Direct publish for MVP |
| Phase 4 — Function consumer | **Done** | TASK-3.1/3.2/3.4 + ADR-025 Decisions 1–11. `OrderMessageHandler` removed. **Formal validation:** OS-150 (SB-trigger E2E) remains Phase 6 |
| Phase 5 — Idempotency + sessions | **Not Started** | Sessions not in Bicep; server-side idempotency implemented (ADR-008 revised); `SerializationOptions.Deterministic` contract in place |
| Phase 6 — Observability + rollout | **Not Started** | |
| Phase 7 — Hardening | **Not Started** | |
| Phase 8 — Deferred | **Not Started** | |

### Implementation notes (codebase as of 2026-06-08)

- `dbo.OrderOperation` **single-table** data layer implemented (ADR-018/019/020): `Domain/Entities/OrderOperation.cs`, `Domain/Enums/OrderOperationState.cs`, `Persistence/Context/Configurations/OrderOperationConfiguration.cs`, `Scripts/001_OrderOperation_{up,down}.sql`, `Abstractions/Repositories/IOrderOperationRepository.cs` + `Persistence/Repositories/OrderOperationRepository.cs`, tests in `Tests/Application.Tests/Persistence/OrderOperationRepositoryTests.cs`
- `OrderOperationInbox` was implemented then **removed** (ADR-019); dedupe is State-based
- `IOrderOperationService` + `OrderOperationService` **implemented** in `Application/Common/Interfaces/` and `Application/Services/` respectively. Interface lives in `Application` (not `Abstractions`) because it does not cross the Application/Persistence boundary — it is defined, implemented, and owned by the Application layer. `AcceptAsync` computes the server-side idempotency key internally; callers must serialize `payloadJson` using `SerializationOptions.Deterministic` (`Application/Common/Constants/SerializationOptions.cs`). `RequestHash` column and `TryGetByRequestHashAsync` have been removed; `IdempotencyKey` is now server-computed. `AcceptAsync` requires a discriminator (`integratorKey` or `orderId`) and resolves concurrent-insert races via the unique index (catch `DbUpdateException` — re-query — return existing). `GetStatusAsync` returns a projected `OrderOperationStatus` read model (`Domain/ReadModels/`) via `GetStatusProjectionAsync` and never reads `PayloadJson` on the poll path.
- `OrderProcessor` Function injects `IOrderOperationService` and applies `MessageDisposition` to Service Bus message actions (ADR-025). Legacy `OrderMessageHandler` removed — all consumer dispatch is via `ProcessAsync`.
- `GetProcessedOrder` uses `GroupageOrder.Identifier` only — does not read `OrderOperation`
- **Delete** queued handler now accepts to `OrderOperation` (`State=Pending`) and publishes **after** the commit (publish-after-commit, ADR-020), then marks `PublishedUtc` via `MarkPublishedAsync` (whose 0-row result is now logged — warning on miss, info on publish/idempotency-hit); 202 returns the durable `ResponseKey` (rule #2). No feature flag — the accept path is the only queued Delete behavior (ADR-024). `PayloadJson` stores the command **as-received** (`ExecutionMode.Queued`); the publisher does the `InRequest` normalization for the wire. **Create/Update/Patch** still do direct publish with no `OrderOperation` row — that remains the open accept-path gap (OS-180).
- Integration tests use `Api.IntegrationTests/Mocks/InMemoryOrderOperationRepository.cs` — an InMemory-safe `IOrderOperationRepository` double, because the production repo's `ExecuteUpdateAsync` calls are unsupported by the EF Core InMemory provider (ADR-024). Production code unchanged.
- Async Delete **accept + consumer** implemented; **poll still pending** (OS-105) — not observable end-to-end until poll reads `OrderOperation`
- **Phase 4 consumer (TASK-3.1/3.2/3.4 — Done)**: `ExceptionClassifier`; `ProcessAsync` + `MessageDisposition`; `OrderProcessor` refactor; `companyId` on publish + `ServiceBusMessageProperties.TryParseCompanyId`; `OrderMessageHandler` **removed**. TASK-3.3/3.5 dropped per ADR-025
- **Phase 4 hardening (ADR-025 Decisions 6–11 — Done)**: Failed terminal ack; stale Processing reclaim; companyId coercion; `ResetToPendingAsync` before Abandon; mark verification; disposition try/catch in Function
- **Create/Update/Patch consumer**: routed in `ProcessAsync` but **stubs only** — `MarkFailed(NOT_IMPLEMENTED)` + Complete until OS-180 wires accept + dispatch
- **Tests (284 passing, 2026-06-08)**: `ExceptionClassifierTests`, extended `OrderOperationServiceTests` (ProcessAsync), `OrderProcessorTests`, `OrderOperationRepositoryTests` (incl. `ResetToPendingAsync`), `OrderOperationProcessIntegrationTests` (Delete + Create stub), `ServiceBusMessagePropertiesTests`, `OrderEnqueuePublisherTests`
- `IOrderOperationRepository` methods used by consumer: `GetByResponseKeyAsync`, `TryClaimProcessingAsync`, `ResetToPendingAsync`, `MarkCompletedAsync`, `MarkFailedAsync`
- `AttemptCount` and `SourceSequence` are **planned columns** (ADR-022/023) — not yet in entity, EF config, or scripts
- No Cosmos DB references in repo
- Publish failures return 500 (not swallowed)

### Immediate next tasks (Phase 4 complete — E2E + rollout)

| Story | Title | Phase | Priority |
|-------|-------|-------|----------|
| OS-105 | `GetProcessedOrder` real poll from `OrderOperation` | Phase 2 completion | **P0 — blocks observable Delete E2E** |
| OS-150 | Integration tests: Delete E2E async `Completed` (SB-trigger path) | Phase 6 validation | P0 |
| OS-111 | Enable Service Bus sessions on subscription | Phase 5 | P1 |
| OS-120 | `host.json` tuning | Phase 5 | P1 |
| OS-113 | Feature flags + canary rollout | Phase 6 | P1 |
| OS-114 | Core observability — 3 alerts | Phase 6 | P1 |
| OS-180 | Create/Update/Patch accept + consumer dispatch (replace `NOT_IMPLEMENTED` stubs) | Phase 7 | P2 |

---

### Blocked items

| Item | Blocker |
|------|---------|
| RowVersion on GroupageOrder | DBA approval |
| Sessions on existing subscription | May need new subscription + cutover |
| Production async enablement | OS-105 (poll) + Phase 6 (OS-113 canary, OS-150 E2E); Phase 0 kill switch for prod |

### Future work

- Create/Update/Patch async (OS-180)
- Real JSON Patch implementation (technical debt)
- `GetOrderAsync` implementation (technical debt)
- Managed identity for SB/SQL
- Admin tooling

---

## 17. Coding Standards & Architectural Constraints

### Hard rules

1. **No distributed transactions (MS DTC)**
2. **202 only after OrderOperation commit**
3. **Never CompleteMessage without successful processing + DB update**
4. **Never swallow publish/processing errors without updating operation status**
5. **Consumer must be idempotent** (status check before side effects)
6. **MessageId = OperationId = ResponseKey** (single correlation)
7. **Filter by CompanyId** on all operation reads
8. ~~**Use transactional outbox** — no direct publish from handlers in production path~~ **Superseded-for-MVP by ADR-020**: publish directly **after** the `OrderOperation` commit (T1); outbox columns retained for a future sweeper. (Rule still holds that 202 is only returned after a durable commit — see rule #2.)
9. **Standard Azure Functions only** — no Durable Functions for this flow
10. **SQL Server for operation data** — not Cosmos DB (ADR-003)
11. **Minimal tables** — avoid table explosion without proven need
12. **Delete baseline first** — don't duplicate per-endpoint infrastructure
13. **Prefer operational simplicity** over theoretical perfection
14. **Deterministic processing** — same input → same server-computed idempotency key → same outcome
15. **Backward compatible API contracts** unless explicitly approved (map Succeeded↔Completed)
16. **Never read `PayloadJson` in poll or status queries** — project only the status columns the caller needs (`State`, `CompletedUtc`, `ErrorCode`, `ErrorMessage`, `ResultOrderId`). `PayloadJson` is `nvarchar(max)` and causes LOB page reads on every query that returns a full `OrderOperation` row. This is implemented: `IOrderOperationRepository.GetStatusProjectionAsync` projects into the `OrderOperationStatus` read model (no `PayloadJson`), and `IOrderOperationService.GetStatusAsync` uses it (see section 7.13).
17. **Use `SerializationOptions.Deterministic` for all `payloadJson` inputs to `AcceptAsync`** - this is the fingerprint determinism contract. Using any other `JsonSerializerOptions` instance breaks idempotency silently because the same DTO would hash to a different `IdempotencyKey`. Defined in `Application/Common/Constants/SerializationOptions.cs`.
18. **Update this document** after significant architectural changes

### Testing rules

- E2E async tests must use real Service Bus (emulator or namespace) — not NoOp only
- Test duplicate delivery and idempotent retry
- Run `dotnet restore/build/test` per solution policy before merge

---

## 18. Open Questions

| # | Question | Owner | Status |
|---|----------|-------|--------|
| 1 | Unknown ResponseKey: return Pending vs 404? | Product | **Recommend Pending** |
| 2 | Permanent failure: complete SB vs DLQ? | Backend | **Resolved (ADR-025)**: `CompleteMessageAsync` after `MarkFailedAsync` (option A) — cleaner, stops SB retry counter burning; `OrderOperation.State=Failed` + `ErrorCode` is the canonical failure signal. DLQ reserved for wire-level failures before `ProcessAsync` (missing `companyId`, invalid `MessageId`, invalid `backendEnvironment`). |
| 3 | Idempotency-Key required vs optional for async? | Product | **Resolved: server-side time-bucketed fingerprint; no client header required** — ADR-008 (revised) |
| 4 | Sessions: migrate subscription or create v2? | DevOps | TBD in OS-111 |
| 5 | Separate OrderOperationInbox table or merged? | Backend | **Resolved: removed** — State-based dedupe (ADR-019) |
| 6 | Outbox publisher in API vs separate worker? | DevOps | **Resolved: direct publish for MVP, worker deferred** — ADR-020 |
| 7 | IntegratorKey uniqueness for Create (business rule)? | Product | Deferred to OS-180 |
| 8 | OperationState enum: add Processing/Completed to shared contract? | Platform | OS-125 |
| 9 | Should `IOrderService.DeleteOrderAsync` receive `responseKey` for correlation? | Backend | **Resolved: No change.** Consumer uses `MessageId` as `ResponseKey` for all `IOrderOperationRepository` state calls. `IOrderService` returns `OrderID` for `ResultOrderID`. Changing the shared interface is rejected (rule #15). TASK-3.3 dropped — ADR-025. |

---

## 19. How Future Cursor Chats Should Work

1. **Read this document first** before proposing architecture changes.
2. **Understand prior decisions** — check ADR log and Decision Status Index.
3. **Never redesign** approved MVP architecture without explicit justification and ADR update.
4. **Preserve ADRs** — append new ones; mark superseded clearly.
5. **Work only on the requested phase/story** (e.g., OS-104 Delete baseline).
6. **Always evaluate impact** on: outbox, inbox, idempotency, sessions, poll contract, Function complete behavior.
7. **Update this document** after significant implementation or decision changes (especially Section 16).
8. **Maintain backward compatibility** for API contracts unless approved.
9. **Do not introduce** Cosmos DB, Durable Functions, or multi-table expansion without ADR.
10. **Do not create** separate Jira tickets per CRUD endpoint — reuse IOrderOperationService.
11. **Run build/test** verification per `.cursor/rules/dotnet-build-test-verify.mdc`.
12. **Treat Delete as reference** implementation when adding verbs.

### Key file locations

| Area | Path |
|------|------|
| Delete handler | `Application/Features/Order/Commands/DeleteOrder/DeleteOrderCommand.cs` |
| Enqueue publisher | `Application/Services/OrderEnqueuePublisher.cs` |
| Service Bus publisher | `Application/Services/ServiceBusPublisher.cs` |
| Order service | `Shared/Application.Services/Services/OrderService.cs` |
| GetProcessedOrder | `Application/Features/Order/Queries/GetProcessedOrder/` |
| Exception classifier | `Application/Common/ExceptionClassifier.cs` |
| SB app-property helpers | `Application/Common/ServiceBusMessageProperties.cs` |
| Consumer settings (`StaleProcessingMinutes`) | `Application/Common/Models/OrderOperationConsumerSettings.cs` (bound in `Application/ConfigureServices.cs`; used by `OrderOperationService`) |
| **Async operation service (interface)** | `Application/Common/Interfaces/IOrderOperationService.cs` |
| **Async operation service (impl)** | `Application/Services/OrderOperationService.cs` |
| Operation store interface | `Abstractions/Repositories/IOrderOperationRepository.cs` |
| Operation store impl | `Persistence/Repositories/OrderOperationRepository.cs` |
| **Deterministic serialization options** | `Application/Common/Constants/SerializationOptions.cs` |
| Function consumer | `OrderProcessor/Functions/OrderProcessor.cs` |
| Consumer tests | `Tests/Application.Tests/Services/OrderOperationServiceTests.cs`, `Application.UnitTests/Functions/OrderProcessorTests.cs`, `Api.IntegrationTests/OrderControllerTest/OrderOperationProcessIntegrationTests.cs` |
| Function DI | `OrderProcessor/ConfigureServices.cs` |
| SB infra | `infra/templates/ServiceBusTopics.bicep` |
| Architecture doc | `D:\FleetGO\Work Items\SSI-610\docs\Architecture\PROJECT_MASTER_CONTEXT.md` |

---

## 20. Decision Status Index

| Recommendation | Status | Notes |
|----------------|--------|-------|
| Transactional outbox | **Deferred-for-MVP** | Columns retained on OrderOperation; worker deferred (ADR-020) |
| Outbox `BackgroundService` worker | **Deferred** | Direct publish for MVP; sweeper hook in place (ADR-020) |
| Separate `OrderOperationInbox` table | **Removed** | State-based dedupe is canonical (ADR-019) |
| Inbox pattern (dedupe) | **Accepted** | State + atomic claim on OrderOperation (ADR-019) |
| `DeliveryCount` column | **Accepted** | Mirrors SB delivery count; SB owns retries (ADR-020) |
| Idempotency: server-side time-bucketed fingerprint | **Accepted** | Server computes SHA256 fingerprint + 10-min bucket; stored as `IdempotencyKey`; no client header (ADR-008 revised) |
| Cosmos DB for operations | **Rejected** | SQL Server chosen |
| Single OrderOperation table | **Accepted** | MVP default (ADR-018) |
| Multi-table (10+) design | **Rejected** | Over-engineered for scope |
| Durable Functions | **Rejected** | Standard Functions |
| Delete as baseline | **Accepted** | |
| Service Bus sessions | **Accepted** | Pending enablement on subscription (OS-111) |
| Distributed lock table | **Rejected** | MVP |
| Idempotency-Key header | **Superseded** | Client header removed; server-side fingerprint strategy adopted (ADR-008 revised) |
| GetProcessedOrder from OrderOperation | **Accepted** | Not yet wired — still reads `GroupageOrder.Identifier` |
| Direct publish (no durable record) | **Rejected** | Must commit OrderOperation first (rule #2) |
| Direct publish **after** OrderOperation commit | **Accepted (MVP)** | Worker deferred; columns retained (ADR-020). Wired for **Delete** queued handler (accept → 202 → publish → `MarkPublishedAsync`) |
| Immediate DLQ all exceptions | **Rejected** | Classify transient/permanent (ADR-021) |
| Consumer disposition & exception classification | **Implemented** | Transient → `ResetToPendingAsync` + Abandon; permanent → MarkFailed + Complete; ADR-021 / ADR-025 |
| Capped app-level re-drive (`AttemptCount`) | **Accepted (column planned)** | `AttemptCount` column not yet added (ADR-022) |
| Out-of-order guard (`SourceSequence`) | **Accepted (column planned)** | `SourceSequence` column not yet added (ADR-023) |
| Consumer dispatch via `ProcessAsync` | **Implemented** | `IOrderOperationService.ProcessAsync`; Delete live; Create/Update/Patch stubs (OS-180); `OrderMessageHandler` removed (ADR-025) |
| `IOrderOperationService` orchestration layer | **Implemented** | `AcceptAsync` / `GetStatusAsync` / `ProcessAsync` in `OrderOperationService` |
| Delete queued accept path | **Implemented** | OS-104 / TASK-2.2 / ADR-024 — accept → 202 after commit → publish → `MarkPublishedAsync` |
| TASK-2.4 feature-flag dual publisher (per-handler) | **Dropped** | Accept path is the only queued Delete behavior; no rollback toggle (ADR-024). Distinct from the Phase 0 `AsyncProcessing` kill switch below, which still stands |
| `PayloadJson` stored as-received (`ExecutionMode.Queued`) | **Accepted** | Publisher normalizes the wire to `InRequest`; stored payload is a faithful record + idempotency input (ADR-024) |
| InMemory `IOrderOperationRepository` test double | **Accepted** | Integration tests only; production repo `ExecuteUpdateAsync` unsupported by EF InMemory (ADR-024) |
| Explicit SB `duplicateDetectionHistoryTimeWindow` (PT10M) | **Accepted** | Azure default made intentional in bicep; bounds the safe republish window for the ADR-020 dual-write gap (ADR-020 / ADR-024) |
| `MarkPublishedAsync` result logged (publish-path observability) | **Implemented** | Handler warns on 0-row mark, infos on publish/idempotency-hit; closes silent-failure gap (ADR-024) |
| Null `OrderId` 500 risk | **Resolved (no change)** | Guarded upstream by `DeleteOrderCommandValidator` (`NotNull` + existence) in `ValidationBehavior` → 400; `AcceptAsync` guard kept as defense-in-depth (ADR-024) |
| Delete poll from `OrderOperation` (OS-105) | **Pending (next)** | `GetStatusAsync` + state mapping + CompanyId filter; unknown key → Pending; Delete `OrderID` from `OrderOperation` |
| Delete consumer state wiring (OS-108/OS-109) | **Implemented** | TASK-3.1/3.2/3.4 complete; ADR-025 Decisions 1–11 |
| `ProcessAsync` in `IOrderOperationService` (not a new processor class) | **Implemented** | ADR-025 Decision 1 |
| `MessageDisposition` return type from `ProcessAsync` | **Implemented** | ADR-025 Decision 2 |
| `companyId` as Service Bus application property on publish | **Implemented** | ADR-025 Decision 3 |
| Separate `IOrderOperationProcessor` class | **Rejected** | No mandate in architecture; `IOrderOperationService` already owns process lifecycle; rule #13; ADR-025 |
| TASK-3.3: pass `ResponseKey` through `IOrderService` | **Dropped** | `IOrderService` signature unchanged; consumer uses `MessageId` for all state calls; breaking shared contract rejected (rule #15); ADR-025 |
| TASK-3.5: legacy-handler flag in consumer | **Dropped** | Old path is broken production behavior (Critical risk R1 / rule #3 violation); `AsyncProcessing:Enabled=false` is the rollback; same principle as ADR-024; ADR-025 |
| `ExceptionClassifier` static class in `Application/Common/` | **Implemented** | ADR-021; classifies transient/permanent; TASK-3.1 |
| `IOrderService.DeleteOrderAsync` signature | **No change** | Processor reads `OrderID` from response for `ResultOrderID` only; no `responseKey` param needed; TASK-3.3 dropped; ADR-025 |
| Failed terminal redelivery → Complete (idempotent SB ack) | **Implemented** | ADR-025 Decision 6 |
| Stale `Processing` reclaim (`OrderOperationConsumerSettings`) | **Implemented** | ADR-025 Decision 7 |
| `companyId` wire-type coercion on consumer read | **Implemented** | ADR-025 Decision 8 |
| `ResetToPendingAsync` before Abandon on transient failure | **Implemented** | ADR-025 Decision 9 |
| Verify `MarkCompleted`/`MarkFailed` return value | **Implemented** | ADR-025 Decision 10 |
| OrderProcessor disposition try/catch (log + rethrow) | **Implemented** | ADR-025 Decision 11 |
| `OrderOperation:StaleProcessingMinutes` consumer config | **Implemented** | `OrderOperationConsumerSettings`; default 10; optional `IConfiguration` override; ADR-025 Decision 7 |
| `OrderMessageHandler` legacy consumer path | **Removed** | Replaced by `IOrderOperationService.ProcessAsync`; no dual path (ADR-025 Decision 5) |
| Full admin replay API | **Deferred** | |
| DeadLetterTracking table | **Deferred** | |
| ProcessingHistory table | **Deferred** | |
| RowVersion on GroupageOrder | **Deferred** | DBA |
| Create/Update/Patch async | **Deferred** | OS-180; reuses `IOrderOperationService` |
| Publish failure swallowing | **N/A** | Not in current code; rule documented |
| 100+ micro Jira tickets | **Rejected** | ~26 stories |
| 6-sprint program | **Superseded** | 3-sprint MVP |
| NoOp publisher only tests | **Rejected** | Real SB in E2E |
| Correlation middleware | **Accepted** | Should-have |
| 3-alert observability MVP | **Accepted** | |
| Extensive dashboard program | **Deferred** | |
| DLQ CLI script | **Accepted** | Should-have |
| Feature flag AsyncProcessing | **Accepted** | |
| Function DI via Application/Persistence | **Accepted** | Full `AddApplicationServices` + `AddPersistenceServices` in OrderProcessor |

---

*End of Project Master Context — update Section 16 and ADRs as implementation progresses.*
