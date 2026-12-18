# AI-Ready Product Planning Playbook & Template Suite

> [!IMPORTANT]
> **Why planning for AI is different from planning for humans:** Human engineers fill in unstated context using product intuition, corridor conversations, and organizational memory. AI coding agents fill in every unstated gap by **guessing plausibly** — and then implementing that guess at full speed. Great AI-ready specs make constraints, boundaries, state transitions, and observable behaviors **explicit, falsifiable, and traceable**.

---

## 0. How to Use This Playbook

### Document Architecture & Traceability Flow

Every document uses a lightweight ID scheme (`FR-`, `US-`, `BR-`, `BT-`, `NFR-`, `DEC-`) so the AI can trace **why** something exists, **what** it must do, and **how** it will be verified.

```mermaid
flowchart LR
    T1["1. Problem Brief"] --> T2["2. PRD"]
    T2 --> T3["3. User Stories"]
    T2 --> T6["6. Domain & API Contract"]
    T2 --> T7["7. Guardrails & NFRs"]
    T3 --> T4["4. Behavioral Tests (BDD)"]
    T3 --> T5["5. UX Flows & State Matrix"]
    T6 --> T8["8. Decision & Reversibility Log"]
    T7 --> T8
    T4 --> T9["9. Vertical Slice Plan"]
    T5 --> T9
    T8 --> T9
    T9 --> T10["10. AI Handoff Brief"]
```

### Sizing Guide: Which Templates Do You Actually Need?

Do not write all 10 documents for every change. Match documentation depth to risk and reversibility:

| Initiative Size | Examples | Required Templates | Optional / Fold Into PRD |
| :--- | :--- | :--- | :--- |
| **Small** (1–3 days) | Minor UI workflow, filter, validation rule, small internal tool | **3** (Stories), **4** (Behavioral Tests), **10** (AI Handoff) | Brief problem + non-goals at top of Story |
| **Medium** (1–2 weeks) | New user-facing feature, third-party integration, role/permission change | **1** (Problem), **2** (PRD), **3** (Stories), **4** (BDD), **5** (UX States), **9** (Slices), **10** (Handoff) | **6** (Data/API), **7** (Guardrails), **8** (Decisions) |
| **Large / 0→1** (Multi-week) | New product, schema/architecture change, billing/auth, public API | **All 10 Templates** | Treat **6**, **7**, and **8** as mandatory gates |

### The 7 Rules of AI-Readable Product Specs

1. **Describe observable behavior, not guesses at implementation.** Specify *what* users and systems must see and preserve; let the AI propose *how* to structure the code during its planning phase.
2. **State Non-Goals and "Never Do" rules explicitly.** Without explicit boundaries, AI agents routinely over-engineer, refactor adjacent modules, or invent unrequested features.
3. **Replace adjectives with testable numbers or concrete examples.** Never write *"fast"*, *"intuitive"*, *"clean"*, or *"secure"*. Write *"p95 response under 300ms"*, *"max 2 clicks from dashboard"*, or *"returns HTTP 403 for non-owners"*.
4. **Specify every UI and system state.** Happy paths are only ~30% of real software. Empty, loading, partial, error, permission-denied, retry, and offline states are where AI improvises badly.
5. **Separate One-Way Doors from Two-Way Doors.** Explicitly mark irreversible choices (DB schemas, public APIs, URLs, billing, auth, data deletion) as **Require Human Approval**.
6. **Tie every requirement to a Behavioral Test and a Verification Layer.** Unit tests with heavy mocks often pass while real behavior is broken. Name which test layer actually observes each risk.
7. **Require a Plan-First Gate.** Always instruct the AI to audit your spec for gaps, list ambiguities, and propose a vertical-slice plan *before* writing any production code.

---

## Template 1: Problem Brief & Opportunity Framing

*Use this **before** jumping to solutions. If you cannot articulate the problem without naming the feature, the problem is not yet clear enough to build.*

```markdown
# Problem Brief: [Initiative Name]

- **Owner:** [PM Name]
- **Date:** [YYYY-MM-DD]
- **Status:** Draft | In Review | Approved | Parked | Killed
- **Target Release / Check Date:** [Release / Date]

## 1. Problem Statement (User Terms Only — No Solution Language)
- **Who is affected:** [Specific user segment / role]
- **What job they are trying to do:** [Core workflow or goal]
- **What happens today (friction/failure):** [Current workaround, pain, error, or delay]
- **Frequency & severity:** [e.g., Happens every billing cycle; blocks ~30% of new teams]

## 2. Evidence & Signals
*List observed facts only — support tickets, user interviews, session recordings, churn notes, or usage data.*
- [Evidence 1 — link or quote]
- [Evidence 2 — link or quote]

## 3. Desired Outcome & Falsifiable Success Criteria
*Write these BEFORE building. Acceptance tests prove the feature works; success criteria prove users actually pull value from it.*
- **Primary Outcome:** [Observable change in user behavior or business outcome]
- **Falsifiable Criterion 1:** [Metric / observable evidence] measured by **[Check Date]**
- **Falsifiable Criterion 2:** [Metric / observable evidence] measured by **[Check Date]**

## 4. Kill / Pivot Criteria
*What evidence at the check date tells us this failed and should be rolled back, redesigned, or retired?*
- **Kill/Revisit Trigger:** [e.g., Fewer than X active users adopt the workflow within 30 days of GA, or error/abandonment rate exceeds Y%]

## 5. Non-Problems / Explicitly Out of Scope
*List related pain points we are deliberately NOT solving right now, with a one-line reason.*
- **[Adjacent problem A]:** Out of scope because [reason].
- **[Adjacent problem B]:** Deferred until [milestone/condition].
```

---

## Template 2: Product Requirements Document (PRD)

*The central source of truth connecting product intent, scope boundaries, business rules, and launch readiness.*

```markdown
# PRD: [Feature / Product Name]

- **Owner:** [PM Name] | **Engineering Lead / AI Partner:** [Name] | **Design:** [Name]
- **Version:** [v1.0] | **Last Updated:** [YYYY-MM-DD]
- **Status:** Draft | Ready for AI Planning | Approved | Shipped
- **Related Docs:** [Problem Brief](#) | [User Stories](#) | [Behavioral Tests](#) | [UX Spec](#) | [Data Contract](#)

## 1. Executive Summary
*One tight paragraph: What problem we are solving, what we are building at a high level, who it is for, and what success looks like.*

## 2. Goals & Explicit Non-Goals

### Goals
- [G-1] [Concrete, measurable product goal]
- [G-2] [Concrete, measurable product goal]

### Explicit Non-Goals (AI: Do NOT build, stub, or "future-proof" for these)
| Non-Goal | Rationale (Why Not Now) | Revisit Trigger |
| :--- | :--- | :--- |
| [e.g., Bulk CSV import] | [Adds async job complexity not needed for MVP] | [When >10 enterprise accounts request it] |
| [e.g., Custom user-defined roles] | [Fixed 3-role RBAC covers 95% of accounts] | [Post-v1 enterprise tier] |

## 3. Users, Roles & Permissions Matrix (RBAC)
*Make access rules explicit. AI frequently forgets authorization checks on secondary actions or API endpoints.*

| Role / Actor | Create | Read (Own) | Read (Org/All) | Update | Delete | Admin / Configure |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Anonymous / Public | No | No | [Condition] | No | No | No |
| Standard Member | Yes | Yes | No | Own only | Own only | No |
| Team Admin | Yes | Yes | Org only | Org only | Org only | Org settings |
| System / Background Job | [Rule] | [Rule] | [Rule] | [Rule] | [Rule] | [Rule] |

## 4. Functional Requirements
*Use MoSCoW priority (`Must`, `Should`, `Could`, `Won't`). Every `Must` requirement must link to at least one User Story and one Behavioral Test.*

| ID | Priority | Requirement (Observable Behavior) | Linked Stories | Linked Tests |
| :--- | :---: | :--- | :--- | :--- |
| FR-001 | Must | [System allows a Member to create X with fields A, B, C] | US-001 | BT-001, BT-002 |
| FR-002 | Must | [System rejects duplicate X within the same workspace with clear error] | US-001 | BT-003 |
| FR-003 | Should | [System exports filtered results to CSV preserving active filters] | US-004 | BT-010 |

## 5. Business Rules & Hard Invariants
*Rules that must ALWAYS hold true at the domain/server/data layer — never enforced in the UI alone.*

- **BR-001 (Enforcement: Backend + DB Constraint):** [e.g., An invoice marked `Paid` can never transition back to `Draft` or have its line-item total mutated.]
- **BR-002 (Enforcement: Server Auth Middleware):** [e.g., Queries must always scope by `tenant_id` derived from the verified session, never from a client-supplied parameter.]
- **BR-003 (Enforcement: Idempotency Key):** [e.g., Retrying a checkout submission with the same idempotency key must never double-charge or create duplicate orders.]

## 6. Dependencies, Assumptions & Open Questions

### Dependencies
- **Upstream:** [Service / API / Team / Feature we depend on]
- **Downstream:** [Systems or workflows affected by our changes]
- **Third-Party:** [External vendor, rate limits, sandbox availability]

### Assumptions (Validate Before Coding)
- [A-1] [e.g., Existing auth session includes `org_id` and `role` claims.]

### Open Questions (Blocking vs. Non-Blocking)
| ID | Question | Blocking? | Owner | Decision / Default if Unanswered |
| :--- | :--- | :---: | :--- | :--- |
| OQ-1 | [e.g., Should soft-deleted records count against quota?] | Yes | [PM] | [Default: No, exclude soft-deleted from quota] |

## 7. Analytics, Observability & Privacy Boundaries
- **Key Product Events to Emit:**
  - `event_name` — trigger: [when], properties: `[prop1, prop2]`
- **Operational Logging / Alerts:** [What errors, latency spikes, or invariant failures must be logged]
- **Do NOT Log / Track:** [e.g., Raw passwords, tokens, PII email/phone in analytics payloads, full document contents]

## 8. Rollout, Compatibility & Rollback Plan
- **Feature Flag:** `[flag_name]` — default: `OFF` in prod, `ON` in staging
- **Backward Compatibility:** [How existing users, clients, or stored records behave during rollout]
- **Rollback Strategy:** [Exact steps if toggled off — e.g., safe to disable flag without breaking reads of newly written data]
```

---

## Template 3: User Stories & Acceptance Criteria

*Write stories small enough to implement and verify in a single vertical slice. Every story must explicitly include edge cases and negative cases.*

```markdown
# Epic: [Epic Name] (`EP-001`)

**Epic Goal:** [One sentence describing the end-to-end user capability.]
**Story Map Order:** `US-001` (Core creation) → `US-002` (View & edit) → `US-003` (Failure & recovery)

---

## Story `US-001`: [Short Imperative Title]

- **Priority:** Must | Should | Could
- **PRD Links:** `FR-001`, `FR-002`, `BR-001`
- **Behavioral Tests:** `BT-001`, `BT-002`, `BT-003`
- **UX Reference:** [Link to screen / section in UX Spec]

### Story Statement
> **As a** [specific role/persona],
> **I want to** [specific action/capability],
> **So that** [measurable user outcome/benefit].

### Context & Preconditions
- User is authenticated as `[Role]` and belongs to `[Workspace/Context]`.
- Feature flag `[flag_name]` is enabled.
- [Any required existing records or state.]

### Primary Flow (Happy Path)
1. User navigates to `[Entry Point]`.
2. User enters/selects `[Inputs]`.
3. User clicks `[Primary Action Button]`.
4. System validates `[Rules]`, persists `[State Change]`, and displays `[Exact Observable Feedback]`.

### Acceptance Criteria (Binary Pass / Fail)
- [ ] **AC-1:** [Exact observable condition — e.g., Submitting valid inputs creates the record, returns HTTP 201, and displays the new item at the top of the list without a manual page reload.]
- [ ] **AC-2:** [Exact validation rule — e.g., Leaving `Title` empty disables submission OR displays inline error `"Title is required"` below the field.]
- [ ] **AC-3:** [Exact persistence rule — e.g., Reloading the page preserves the saved record and its exact field values.]
- [ ] **AC-4:** [Exact permission rule — e.g., A user with `Viewer` role does not see the create action and receives HTTP 403 if calling the API directly.]

### Edge Cases & Negative Cases
| Scenario | Input / Condition | Expected Observable Behavior |
| :--- | :--- | :--- |
| Boundary min/max | Title is 1 char / 120 chars / 121 chars | 1–120 accepted; 121 rejected with `"Title must be 120 characters or fewer"` |
| Duplicate entry | Same unique key in same workspace | Rejected (HTTP 409); form values preserved; inline error shown |
| Double submission | User clicks Submit twice within 200ms | Button enters disabled/loading state; only 1 record created |
| Network failure | Server returns 500 or times out | Form data NOT lost; actionable error banner with Retry button |
| Special characters | Unicode, emoji, `<script>` tags | Stored verbatim; escaped safely on render (no XSS) |
| Stale state | Record edited by another user concurrently | [Specify: last-write-wins OR 409 conflict prompt] |

### Explicitly Out of Scope for This Story
- [e.g., Editing after creation (covered in `US-002`).]
- [e.g., Email notifications (covered in `US-005`).]
```

> [!TIP]
> **Story Quality Check (Before Passing to AI):** Scan your acceptance criteria for banned ambiguous words: *quickly, easily, intuitively, cleanly, nicely, properly, appropriately, seamlessly, handle errors gracefully*. Replace every one with what the user actually sees or what the system actually returns.

---

## Template 4: Behavioral Testing & Verification Specification (BDD)

*This is the single highest-leverage document for preventing AI from writing code that "passes unit tests" while failing in real usage. Write concrete behavioral scenarios and assign every risk to a real verification layer.*

````markdown
# Behavioral Testing & Verification Spec: [Feature Name]

- **Linked PRD:** [PRD Link]
- **Linked Stories:** `US-001` – `US-00N`

## 4A. Verification Layer Strategy (Risk-to-Layer Matrix)
*Every critical risk must be assigned to the test layer that can ACTUALLY observe it. Never rely on mocked unit tests to prove UI wiring, DB constraints, auth middleware, or external API behavior.*

| Risk / Behavior | Unit Test (Pure Logic) | Integration / Contract (Real DB / API Seam) | E2E / Browser Behavioral Test | Manual Human Walk | Notes / Why This Layer |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Calculation / validation rules (`BR-001`) | **Primary** | Secondary | — | — | Pure deterministic logic |
| Tenant isolation & RBAC (`BR-002`) | — | **Primary** | Secondary | — | Must test real auth middleware + DB query |
| Full user create → reload flow (`US-001`) | — | Secondary | **Primary** | — | Verifies real DOM, wiring, state persistence |
| Double-click / retry idempotency (`BR-003`) | — | **Primary** | Secondary | — | Must test real concurrency / HTTP retry |
| Third-party API timeout / malformed payload | — | **Primary** (wire stub) | — | — | Verify degraded behavior & no data loss |
| Visual layout / keyboard ergonomics / copy | — | — | Automated a11y checks | **Primary** | Requires human judgment |

---

## 4B. Executable Behavioral Scenarios (Gherkin / BDD)

*Organize scenarios by behavioral category so no class of failure is missed. Use exact inputs, statuses, and visible text.*

```gherkin
Feature: [Feature Name — e.g., Workspace Project Creation]
  As a [Role]
  I want [Capability]
  So that [Observable Outcome]

  Background:
    Given an organization "Acme" exists
    And a user "alice@acme.test" is authenticated with role "Member" in "Acme"
    And the feature flag "project_creation_v2" is enabled

  # 1. HAPPY PATH
  @BT-001 @happy-path @US-001 @e2e
  Scenario: Member creates a new project with valid inputs
    Given Alice is on the "/projects" page
    When Alice clicks "New Project"
    And Alice enters "Q3 Launch" into "Project Name"
    And Alice submits the form
    Then the system persists a project named "Q3 Launch" scoped to "Acme"
    And Alice sees "Q3 Launch" in the projects list
    And when Alice reloads the page, "Q3 Launch" is still listed

  # 2. VALIDATION & BOUNDARY CONDITIONS (Data-Driven)
  @BT-002 @boundary @US-001 @integration
  Scenario Outline: Project name validation enforces length and uniqueness rules
    Given a project named "Existing Project" already exists in "Acme"
    When Alice attempts to create a project with name "<input_name>"
    Then the request is rejected with status <http_status>
    And the user sees the inline message "<error_message>"
    And the total number of projects in "Acme" remains unchanged

    Examples:
      | case            | input_name             | http_status | error_message                                  |
      | empty           | ""                     | 400         | Project name is required                       |
      | whitespace only | "   "                  | 400         | Project name is required                       |
      | over 120 chars  | "<121-character text>" | 400         | Project name must be 120 characters or fewer   |
      | duplicate       | "Existing Project"     | 409         | A project with this name already exists        |

  # 3. ERROR, TIMEOUT & RECOVERY BEHAVIOR
  @BT-003 @resilience @US-001 @e2e
  Scenario: Server error preserves user input and allows safe retry
    Given Alice has filled "Project Name" with "Q3 Launch" and "Summary" with "Critical notes"
    And the next POST "/api/projects" request fails with HTTP 503
    When Alice submits the form
    Then Alice sees a dismissible error banner "Could not save project. Please try again."
    And "Project Name" still contains "Q3 Launch"
    And "Summary" still contains "Critical notes"
    When the server recovers and Alice clicks "Retry"
    Then the project "Q3 Launch" is created exactly once

  # 4. AUTHORIZATION, PRIVACY & TENANT ISOLATION
  @BT-004 @security @BR-002 @integration
  Scenario: User cannot read or mutate records belonging to another organization
    Given an organization "BetaCorp" exists with project "Secret Plan" (id: "proj_beta_1")
    When "alice@acme.test" sends GET "/api/projects/proj_beta_1"
    Then the system responds with HTTP 403 or 404
    And the response body does not contain "Secret Plan"

  @BT-005 @security @US-001 @integration
  Scenario: Viewer role cannot create a project via UI or direct API call
    Given "bob@acme.test" is authenticated with role "Viewer" in "Acme"
    Then Bob does not see a "New Project" button on "/projects"
    And when Bob sends POST "/api/projects" with name "Unauthorized"
    Then the system responds with HTTP 403
    And no project named "Unauthorized" is created

  # 5. STATE TRANSITIONS, CONCURRENCY & IDEMPOTENCY
  @BT-006 @state @BR-003 @integration
  Scenario: Concurrent duplicate submissions create only one record
    When Alice sends two simultaneous POST "/api/projects" requests with the same Idempotency-Key "key-123" and name "Q3 Launch"
    Then exactly one project named "Q3 Launch" exists in the database
    And both responses return the same project id

  # 6. DEGRADED / FEATURE-FLAG-OFF BEHAVIOR
  @BT-007 @graceful-degradation @US-001 @e2e
  Scenario: Disabling the feature flag restores exact legacy behavior
    Given the feature flag "project_creation_v2" is disabled
    When Alice visits "/projects"
    Then the v2 creation flow is not rendered
    And the legacy workflow remains fully functional with zero console errors
```

---

## 4C. Concrete Fixtures & Golden Examples
*Provide exact input → output tables for tricky parsing, formatting, pricing, permissions, or ranking logic. Concrete examples eliminate misinterpretation faster than prose.*

| Case | Exact Input | Exact Expected Output | Why This Case Matters |
| :--- | :--- | :--- | :--- |
| Currency rounding | `subtotal: 1000` (cents), `taxRate: 0.0825` | `tax: 83`, `total: 1083` (half-up) | Prevents float drift / rounding mismatch |
| Timezone boundary | `2026-03-08T01:30:00 America/Los_Angeles` | Stored UTC `2026-03-08T09:30:00Z` | DST spring-forward boundary |
| Null / missing optional field | `{ name: "A", notes: null }` | Renders `"—"`, never `"null"` or `"undefined"` | Common UI rendering defect |

---

## 4D. AI Test-Integrity Rules (Attach to Every Spec)
*Include these standing rules so the AI cannot game tests to look green:*
1. **Test the seam, not just the helper:** Every new field, flag, or status returned by a backend/service function must have a test proving the *consumer* reacts to it properly.
2. **Negative-control critical guards:** For security, invariant, and validation tests, verify the test actually **fails** when the protection is temporarily removed.
3. **Never weaken an assertion to make a test pass:** If an existing test fails, determine whether it is a code bug or a spec change; escalate before altering existing test expectations.
4. **Assert visibility & lifetime, not mere DOM presence:** Critical warnings (billing, data loss, failure) must remain visible until dismissed — never auto-overwritten by a timed toast.
````

---

## Template 5: UX Flows, Interface State Matrix & Copy Spec

*AI agents are notoriously strong at building the happy populated state and weak at edge states, empty states, affordance clarity, and consistent microcopy.*

````markdown
# UX Flows, States & Copy Spec: [Feature Name]

## 1. End-to-End User Flow
*Replace with the actual screens, branches, and error exits for your feature.*

```mermaid
flowchart TD
    Entry["Entry Point (Nav / CTA)"] --> Check{"Has Existing Items?"}
    Check -- "No" --> Empty["Empty State + Primary CTA"]
    Check -- "Yes" --> List["Populated List View"]
    Empty --> Form["Create Form"]
    List --> Form
    Form --> Submit{"Submit Valid?"}
    Submit -- "Validation Error" --> FormErr["Inline Field Errors (Keep Input)"]
    Submit -- "Server Error" --> SysErr["Dismissible Banner + Retry"]
    Submit -- "Success" --> ListUpdated["Updated List + Confirmation"]
```

## 2. Complete UI State Matrix
*Every screen or major widget MUST define all applicable states. Mark N/A explicitly rather than leaving blank.*

| Surface / Component | Empty / First-Time | Loading / Pending | Populated / Ideal | Partial / Truncated | Validation Error | System / Network Error | Permission Denied |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `[Main List View]` | [Illustration/text + "Create your first X" CTA] | [Skeleton rows (3), disable bulk actions] | [Sorted by updated desc; max 25/page] | ["Showing 25 of 140" + Pagination] | N/A | [Error card + "Retry" button; preserve last good view if refresh] | ["You don't have access to this workspace" + Back link] |
| `[Create / Edit Modal]` | [Blank fields, focus on first input] | [Submit btn shows spinner + "Saving…", disabled] | [Pre-filled values in Edit mode] | [Char counter at 80%+ max length] | [Inline error under each invalid field; focus first error] | [Top alert banner; keep all typed inputs; re-enable Submit] | [Hide trigger; direct URL shows 403 screen] |

## 3. Interaction & Micro-Behavior Rules
- **Optimistic vs. Pessimistic UI:** [e.g., Pessimistic for creation/payment (wait for server 2xx before showing saved); Optimistic allowed for favorite/bookmark toggle with rollback on failure.]
- **Destructive Actions:** [e.g., Delete requires confirmation modal naming the exact item (`Delete "Q3 Launch"?`), explicit consequence (`This permanently removes 12 attached items`), and a red non-default primary button.]
- **Unsaved Changes:** [e.g., Navigating away with dirty form prompts confirmation.]
- **Progressive Disclosure:** [What is visible on first paint vs. behind 1 click vs. inside "Advanced" settings.]

## 4. Exact Copy & Terminology Glossary
*Never let AI invent user-facing error messages or mix internal jargon with customer terms.*

| Context / Key | Exact Copy (Including Dynamic Placeholders) | Notes / Tone |
| :--- | :--- | :--- |
| Domain term | Always use **"Workspace"** (never "Tenant", "Org", or "Account" in UI) | Consistency rule |
| Primary CTA | `Create project` | Verb + object |
| Empty state | `No projects yet. Create a project to organize your team's tasks.` | Explains value + next action |
| Generic failure | `Something went wrong while saving. Your changes are still here—try again.` | Reassuring + actionable |
| Destructive confirm | `Delete "{projectName}"? This cannot be undone.` | Exact consequence |

## 5. Accessibility & Responsive Requirements
- **Keyboard Navigation:** Full flow completable via `Tab` / `Shift+Tab` / `Enter` / `Esc`; modals trap focus and return focus to trigger on close.
- **Screen Readers:** All inputs have programmatic `<label>`s; inline errors linked via `aria-describedby`; async status uses `aria-live="polite"` (errors use `role="alert"`).
- **Breakpoints:** Desktop (`>=1024px`), Tablet (`768px–1023px`), Mobile (`375px–767px` — specify any collapsed columns or stacked layouts).
````

---

## Template 6: Domain Model, Data Contract & State Machine

*Eliminates schema guesswork, mismatched field names, illegal state transitions, and subtle contract mismatches between frontend, backend, and storage.*

````markdown
# Domain Model, Data Contract & State Machine: [Feature Name]

## 1. Ubiquitous Language (Domain Glossary)
*Define every core concept once. Code, API fields, tests, and docs must use these exact names.*

| Term | Exact Definition | Canonical Identifier / Key | Not To Be Confused With |
| :--- | :--- | :--- | :--- |
| **Workspace** | Top-level billing and data-isolation boundary | `workspace_id` (UUID) | User Profile |
| **Project** | Named container of tasks inside a single Workspace | `project_id` (UUID) | Template |

## 2. Core Entities & Constraints

### Entity: `[EntityName]`
| Field | Type & Format | Required | Mutability | Constraints / Default | Notes |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `id` | UUID v4 | Yes | Immutable | Generated server-side | Primary key |
| `workspace_id` | UUID v4 | Yes | Immutable | FK → `workspaces.id` | Always indexed; tenant scope |
| `name` | String (trimmed) | Yes | Mutable | 1–120 chars; unique per `(workspace_id, lower(name))` where `deleted_at IS NULL` | Case-insensitive uniqueness |
| `status` | Enum | Yes | Controlled | `draft \| active \| archived` (default: `draft`) | See State Machine below |
| `created_at` | ISO-8601 UTC | Yes | Immutable | Server timestamp | Never trust client clock |
| `deleted_at` | ISO-8601 UTC \| null | No | Soft-delete | Default `null` | Excluded from default queries |

## 3. State Machine Specification
*Explicitly define BOTH allowed and forbidden transitions.*

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Active: "publish (requires >=1 item)"
    Active --> Archived: "archive (Admin only)"
    Archived --> Active: "restore (Admin only)"
    Draft --> Deleted: "delete (Owner/Admin)"
```

| From State | Event / Action | Guard Condition | To State | Side Effects |
| :--- | :--- | :--- | :--- | :--- |
| `Draft` | `publish` | Has `>= 1` valid item; actor is Member+ | `Active` | Set `published_at`; emit `project.published` |
| `Active` | `archive` | Actor is Admin | `Archived` | Become read-only; cancel pending reminders |
| **Forbidden** | `Active → Draft` | Always forbidden | Reject (`409`) | Return `"Published projects cannot revert to draft"` |
| **Forbidden** | `Active → Deleted` | Must archive first | Reject (`409`) | Return `"Archive the project before deleting"` |

## 4. API / Event / Interface Contracts

### `POST /api/v1/projects`
- **Auth / Scope:** Authenticated `Member` or `Admin`; `workspace_id` read from session.
- **Headers:** `Idempotency-Key` (optional/required UUID, TTL 24h)
- **Request Body:**
  ```json
  {
    "name": "Q3 Launch",
    "summary": "Optional description (max 1000 chars)"
  }
  ```
- **Success Response (`201 Created`):**
  ```json
  {
    "id": "proj_01J...",
    "name": "Q3 Launch",
    "status": "draft",
    "created_at": "2026-12-12T20:00:00Z"
  }
  ```
- **Error Responses:**
  - `400 Bad Request`: `{ "code": "VALIDATION_ERROR", "fields": { "name": "Project name is required" } }`
  - `403 Forbidden`: `{ "code": "FORBIDDEN", "message": "Insufficient permissions" }`
  - `409 Conflict`: `{ "code": "DUPLICATE_NAME", "message": "A project with this name already exists" }`

## 5. Data Migration & Compatibility Rules
- **Existing Records:** [How pre-existing rows behave before/after migration — e.g., backfill `status = 'active'` for legacy records.]
- **Expand-Contract / Zero-Downtime:** [Additive columns first; never drop/rename columns in use by current release.]
- **Rollback Safety:** [Does rolling back application code break if new columns/values exist in DB?]
````

---

## Template 7: Guardrails, Non-Functional Requirements (NFRs) & Risk Register

*Prevents silent architectural violations, performance regressions, security flaws, and compliance issues.*

```markdown
# Guardrails, NFRs & Risk Register: [Feature Name]

## 1. Hard Guardrails ("NEVER DO" List for AI)
*Non-negotiable boundaries. If implementing a requirement seems to require violating a guardrail, STOP and escalate.*
- **NEVER** accept `workspace_id`, `user_id`, or `role` from the request body/query to authorize access; always derive from verified auth context.
- **NEVER** perform destructive deletes without an audit trail / soft-delete window (unless explicitly mandated for GDPR erasure).
- **NEVER** silently truncate, drop, or swallow errors in batch/async pipelines — fail loudly or surface explicit partial-failure counts.
- **NEVER** add new third-party runtime dependencies without approval in the planning phase.
- **NEVER** modify shared schemas, auth middleware, or unrelated files outside the agreed slice scope.

## 2. Non-Functional Requirements (Measurable Targets)

| Category | ID | Requirement (Measurable) | How It Is Verified |
| :--- | :--- | :--- | :--- |
| **Performance** | NFR-001 | List endpoint p95 `< 250ms` with 10,000 rows in workspace | Query plan + seeded load test |
| **Scalability** | NFR-002 | Supports up to 500 concurrent writes/min without lock timeouts | Concurrency integration test |
| **Reliability** | NFR-003 | External API failure degrades gracefully within 5s timeout; no hung UI | Timeout stub test (`BT-003`) |
| **Security** | NFR-004 | All user-supplied text HTML-escaped; parameterized SQL only; CSRF protected | Security integration + SAST |
| **Privacy** | NFR-005 | Zero PII in server error logs or analytics events | Log-scrubbing unit/integration check |
| **Compatibility** | NFR-006 | Latest 2 versions of Chrome, Firefox, Safari, Edge; mobile Safari/Chrome | E2E matrix + manual smoke |

## 3. Pre-Mortem & Abuse / Failure Mode Register
*"Assume this launch caused an incident a week after shipping. What went wrong?"*

| Failure / Abuse Scenario | Likelihood / Impact | Built-In Prevention / Guardrail | Detection / Recovery |
| :--- | :---: | :--- | :--- |
| User accidentally triggers bulk action twice | High / High | Idempotency key + disabled button during in-flight request | Audit log + safe rollback |
| Unbounded query loads 100k rows and OOMs | Med / High | Mandatory server-side pagination (max page size 100) | Slow-query alert |
| Malicious user enumerates IDs of other tenants | Med / Critical | UUIDs + server-side tenant scope on every query + uniform 403/404 | Auth failure spike alert |
| Third-party API deprecates or changes payload | Med / High | Strict response schema validation + clear user fallback message | Error-rate alert + canary check |
```

---

## Template 8: Decision & Reversibility Log

*AI agents move fast — which is wonderful for **Two-Way Doors** and dangerous for **One-Way Doors**. This document tells the AI exactly where it has autonomy and where it must stop and ask.*

```markdown
# Decision & Reversibility Log: [Feature Name]

## Autonomy Policy for AI
- **Two-Way Doors (Easy to reverse):** Internal helper structure, component decomposition, local UI styling tweaks within design system, test file organization. → *AI may decide and document in PR summary.*
- **One-Way Doors (Hard/costly to reverse):** Database schema & migrations, public API endpoints/payloads, URL structures, auth/permission models, wire/event formats, billing/pricing logic, permanent data deletion, new external dependencies. → *AI MUST pause, present options + tradeoffs, and obtain explicit human approval before implementing.*

## Recorded Decisions

| ID | Date | Decision | Door Type | Decision Scope | Rationale | Alternatives Considered & Rejected | Revisit Trigger |
| :--- | :--- | :--- | :---: | :---: | :--- | :--- | :--- |
| DEC-001 | YYYY-MM-DD | [e.g., Soft-delete projects with 30-day retention instead of hard delete] | **One-Way** | Permanent Doctrine | [Prevents accidental data loss and preserves audit history] | [Hard delete (unrecoverable); Archive-only (clutters lists)] | [GDPR immediate-erasure compliance requirement] |
| DEC-002 | YYYY-MM-DD | [e.g., Poll status every 3s instead of WebSockets for MVP] | **Two-Way** | Temporary Expedient | [Avoids stateful socket infra for <50 concurrent jobs] | [WebSockets / SSE (higher infra complexity for MVP)] | [When polling exceeds 5% of API traffic or >200 concurrent jobs] |
```

> [!WARNING]
> Always tag whether a decision is **Permanent Doctrine** or a **Temporary Expedient**. Otherwise, future AI sessions (and teammates) will mistake an MVP shortcut for sacred law — or accidentally undo a core product invariant.

---

## Template 9: Vertical Slice Delivery & Rollout Plan

*Instruct the AI to deliver thin, reviewable, end-to-end **vertical slices** rather than massive multi-thousand-line PRs or unverified horizontal layers.*

```markdown
# Vertical Slice Delivery Plan: [Feature Name]

## Slicing Principles
1. **Slice 1 reaches an observable end-to-end user outcome** (the "walking skeleton") — never dead infrastructure only visible in Slice 4.
2. **Every slice leaves the main branch deployable and all tests green** (behind the feature flag if incomplete).
3. **Every slice fits comfortably in one human review session** and lists its exact verification gate.

## Slice Breakdown

| Slice | Goal (User-Observable Outcome) | Stories / Reqs Included | Key Files / Seams Touched | Automated Verification Gate | Human Review / QA Checkpoint |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Slice 1** | Walking skeleton: create & view a basic project end-to-end behind feature flag | `US-001` (core), `FR-001` | Migration, `POST/GET` API, minimal UI, flag gate | `BT-001`, `BT-007`, migration up/down test | Verify UX flow & schema (One-Way Door) |
| **Slice 2** | Validation, permissions, and tenant isolation hardened | `US-001` (edges), `FR-002`, `BR-002` | Validation layer, RBAC checks, inline error UI | `BT-002`, `BT-004`, `BT-005` | Spot-check rendered error copy |
| **Slice 3** | Resilience, idempotency, empty/error states, and accessibility polish | `BR-003`, UX States | Retry banner, idempotency key, keyboard/a11y | `BT-003`, `BT-006`, a11y checks | Full manual exploratory walk on staging |

## Feature Flag & Rollout Schedule
- **Flag Name:** `[flag_name]`
- **Stage 1 (Internal / Dogfood):** `[Date / Milestone]` — verify real usage and zero error spikes.
- **Stage 2 (Beta / 10%):** `[Date / Milestone]` — monitor latency, error rates, and adoption signal.
- **Stage 3 (GA / 100%):** `[Date / Milestone]` — evaluate against Problem Brief success criteria on **[Check Date]**.
- **Flag Cleanup Date:** `[Date + 2 weeks after GA]` — remove flag and dead legacy path once promoted (or rip out if killed).
```

---

## Template 10: AI Planning & Execution Handoff Brief (Master Prompt)

*Copy and paste this brief to the AI coding agent alongside your filled-in planning documents. It forces the AI to think, challenge ambiguities, and align on a concrete plan before touching code.*

```markdown
# AI Planning & Execution Brief: [Feature Name]

## 1. Source-of-Truth Documents (Read in This Order)
1. **Problem Brief & PRD:** `[link/path]` (Goals, Non-Goals, FRs, Business Rules)
2. **User Stories & Acceptance Criteria:** `[link/path]`
3. **Behavioral Testing Spec (BDD):** `[link/path]` (`BT-001`–`BT-00N`)
4. **UX Flows & State Matrix:** `[link/path]`
5. **Domain Model, Data Contract & State Machine:** `[link/path]`
6. **Guardrails, NFRs & Decision Log:** `[link/path]`
7. **Vertical Slice Plan:** `[link/path]`
8. **Codebase Conventions:** `[e.g., README.md / ARCHITECTURE.md / CONTRIBUTING.md]`

If any two documents conflict, **STOP and ask** — do not silently choose one.

---

## 2. Phase 1 — Plan-First Gate (DO NOT WRITE CODE YET)

Before modifying any source files, inspect the existing codebase and reply with a **Technical Implementation Plan** containing:

1. **Spec Audit & Clarifying Questions**
   - List any ambiguities, contradictions, missing edge cases, or assumptions in my specs that could lead to rework.
   - Flag any **One-Way Doors** (schema changes, public APIs, auth/permissions, irreversible mutations, new dependencies) and propose options with tradeoffs.
2. **Codebase Impact & Architecture Alignment**
   - List existing patterns, conventions, and modules you will reuse (do not reinvent existing abstractions).
   - List every file to be created or modified, grouped by Vertical Slice.
3. **Requirement-to-Test Traceability Matrix**
   - Map every `FR-xxx`, `BR-xxx`, and `BT-xxx` to the exact test file and verification layer (Unit / Integration / E2E / Manual) that will observe it.
   - Identify any behavior that cannot be automatically tested and explain why.
4. **Slice-by-Slice Execution Plan**
   - Confirm each slice is small, leaves the build green, and follows the Vertical Slice Plan.

**Wait for my explicit approval of this plan before writing any code.**

---

## 3. Phase 2 — Execution Rules (After Plan Approval)

- **Work one slice at a time.** Do not start Slice N+1 until Slice N passes verification and is reviewed (unless I explicitly tell you to batch slices).
- **Behavioral tests first (or alongside):** Implement the `BT-xxx` behavioral tests for each slice so failures are observed before/as behavior lands.
- **Respect Non-Goals and Hard Guardrails strictly.** Do not add unrequested features, speculative abstractions, or unrelated refactors.
- **Never fake green tests:** Do not mock away the exact seam being verified, and do not edit or weaken existing tests to make them pass without explaining why and getting approval.
- **Escalate surprises immediately:** If you discover an unexpected constraint in the codebase that contradicts the approved plan, pause and propose a revised plan rather than working around it silently.

---

## 4. Phase 3 — Required "Done" Report (After Each Slice)

When you finish a slice, provide a concise verification report with:
1. **Summary of Changes:** Files changed and why.
2. **Traceability Checklist:** Which `FR-`, `US-`, `BR-`, and `BT-` IDs are now complete.
3. **Verification Evidence:** Exact test/lint/build commands run and their real pass/fail output (categorized by Unit / Integration / E2E).
4. **Seam & Deviation Check:** Any trade-offs, two-way door decisions made, or follow-up items discovered (do not fix unrelated issues inline).
5. **Human QA Steps (Only Where Machines Cannot Look):** Numbered, copy-pasteable steps to verify visual layout, copy, or live external integrations, ordered by highest risk first.
```

---

## Appendix: 5-Minute Pre-Handoff PM Quality Gate

Run this checklist before giving your documents to an AI agent. Every unchecked box is a place where the AI will have to guess:

- [ ] **Problem clear without naming the solution?** (Can someone restate the user pain in 1 sentence?)
- [ ] **Success criteria falsifiable with a check date, plus a kill/pivot trigger?**
- [ ] **Non-Goals explicitly listed with rationales?** (Prevents AI scope creep.)
- [ ] **Every role/permission checked across UI AND API?** (Includes anonymous, viewer, member, admin, cross-tenant.)
- [ ] **Every business invariant names where it is enforced?** (Server/DB, not UI-only.)
- [ ] **All banned ambiguous words removed?** (No unmeasured *"fast"*, *"intuitive"*, *"clean"*, *"graceful"*.)
- [ ] **Every UI state specified?** (Empty, loading, populated, partial, validation error, system error, permission denied.)
- [ ] **Exact error messages and domain terminology pinned?** (Single canonical name per concept.)
- [ ] **Behavioral tests (`BT-xxx`) cover all 6 categories?** (Happy path, boundaries, error/recovery, security/RBAC, concurrency/state, flag-off/degraded.)
- [ ] **Concrete input/output examples included for complex logic?**
- [ ] **One-Way Doors explicitly flagged as requiring human approval?**
- [ ] **Plan-First Gate included in the AI Handoff Brief?** (AI must audit + plan before coding.)
