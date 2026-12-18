# M0.1F async transaction boundary — ResourceTable contract addendum

WORKING / NON-CANONICAL. Research candidate on `research/next-renderer` only. Self-tested by the
implementer; not independent verification, not official adoption. All earlier HOLDs, M0.2 and Gate B
HOLD stay in force. Mock devices only: nothing here is evidence about a real GPU driver.

Scope: `src/resources.mjs` (ResourceTable). The device-hook contract of M0.1D stays synchronous and
unchanged (`alloc` exactly true / exactly false / anything else = UNKNOWN; `free` synchronous primitive
other than false = confirmed; thenable = in flight; `owns` exactly true / exactly false / else unknown).
M0.1F only changes what happens around asynchronous answers and re-entry.

## 1. Operation lock (E02, E08)

* Every public mutation — `alloc`, `commit`, `free`, `replace`, `settle`, `releaseAll`,
  `retryOrphans`, `bumpGeneration` — holds one lock from its first read of untrusted input until its
  last state change, including attaching observers and applying queued settlements.
* Untrusted code that can run while the lock is held: device hooks, a Proxy trap or accessor met while
  reading a handle or an answer, a `then` method. A mutation from any of them throws
  `E_REENTRANT` (`DEVICE_HOOK_REENTRY`) and changes nothing; `stats().reentryRefusals` counts it.
* Reads (`stats`, `ledger`, `check`, `anomalies`) stay allowed from inside untrusted code. Observers see
  the final state of the operation (the handle already retired, the reservation already quarantined).
* M0.1F-G01: `releaseAll(options)` reads its options inside the lock (no parameter destructuring of
  untrusted input). `deviceGone` is read through an own data descriptor only: an accessor is refused
  without running (`E_BAD_CONFIG` `RELEASE_OPTIONS_ACCESSOR`), a non-object or non-boolean value is
  refused (`RELEASE_OPTIONS`), a throwing Proxy trap is refused (`RELEASE_OPTIONS_HOSTILE`), an inherited
  value is not read. Only exactly `true` means a confirmed loss. A refusal changes nothing. Proxy traps
  still run, but inside the lock, so their re-entry is refused. Audit of the other public mutations:
  `alloc`/`commit`/`free`/`replace`/`settle`/`retryOrphans`/`bumpGeneration` pass their arguments
  unread into the lock (defaults are module constants or literals); `check()` is read-only and not
  locked; the constructor runs before the table exists.
* `free()` derives the device id from the slot read once through a data descriptor and the serial
  stored in the ledger; it never re-reads the handle (a Proxy handle could answer differently).
* Counter self-check at the end of every operation: a negative live/orphan/pending/transient count or
  byte total throws `E_INTERNAL` (`LEDGER_COUNTER_CORRUPT`). It is a tripwire, never expected to fire.

## 2. Deferred observation

Untrusted `then` methods are never called in the middle of a state change. Each one is queued and
called at the end of the operation, after every counter is final, with the lock still held. A `then`
that is an accessor, is not a function, throws, or cannot be looked up is *unobservable*: the attempt
is voided (it can never settle), `unobservableAsync` counts it, and the object stays charged.

## 3. One-shot attempt tokens (E03)

Each asynchronous attempt — an allocation answered by a thenable, a release answered by a thenable —
gets a token `{ op, kind: 'alloc' | 'release', generation, state: 'open' | 'settled' | 'void' }`.
`op` is unique per table and increases. The record's current attempt is exposed as `ledger()[i].attempt`.

A settlement is applied only if, in this order:

| check | otherwise (nothing changes, anomaly recorded) |
|---|---|
| token state is `open` (then marked `settled`) | `DUPLICATE_SETTLEMENT` (already settled) / `VOID_SETTLEMENT` (unobservable attempt) |
| the record is still quarantined | `LATE_SETTLEMENT` (dropped by a confirmed loss or resolved) |
| the token is the record's current attempt | `STALE_SETTLEMENT` (defensive; not reachable through the public API, see §7) |

A settlement fired while the lock is held (for example synchronously from inside `then`, or from a
device hook of another operation) is queued and applied when that operation ends. Applied settlements
never release the ledger: a release settlement turns `release-pending` into `unknown` (resolved later
through `owns()`), an allocation settlement only ends the in-flight state.
`anomalies()` returns the last 64 ignored settlements `{ kind, op, attempt, id, generation, how }`;
`stats()` carries `duplicateSettlements`, `voidSettlements`, `staleSettlements`, `lateSettlements`,
`anomalyCount`.

## 4. In-flight allocation (E01)

An allocation answered by a thenable is quarantined as `unknown` with `allocInFlight: true` (charged
against bytes and count). While it is in flight, `retryOrphans()` does not call `owns()` for it
(`allocInFlightSkips`): a transient `owns() === false` is not proof of absence, and `owns() === true`
does not end an attempt that may still change the device. After the thenable settles (fulfilled or
rejected) the record stays `unknown` and is resolved only by `owns()` (exactly true → retried free,
exactly false → dropped), by a confirmed device loss (`releaseAll({ deviceGone: true })`), or by a host
abandon. No false zero: until then it is reported in `heldBytes`, `unknownBytes`, `allocInFlightCount`.

## 5. Contract revisions (not disguised as unchanged passes)

* **CR-F01** (self test `O-04`, case `thenable`). M0.1D expected an allocation answered by an
  already-resolved Promise to be resolved by `owns()` synchronously, before the Promise settled
  (`retryOrphans()` → `{attempted: 1, released: 1, remaining: 0}`). M0.1F forbids that (E01). The test
  now expects `{attempted: 0, released: 0, remaining: 1}` with no `owns()` call before settlement, and
  checks the unchanged M0.1D expectation after one tick. All other M0.1D expectations are unchanged.
* **CR-F02** (behaviour, no prior test). An allocation whose thenable is unobservable used to be
  resolvable by `owns()`; it is now permanent quarantine (§6), because it can never reach terminal
  settlement.
* **CR-F03** (backend consequence, no prior test changed). A backend whose table holds an in-flight
  allocation or release refuses (re)start / recovery (`UNRELEASED_DEVICE_RESOURCES`) until the attempt
  settles and is resolved, or the device confirms its loss, or the host abandons the backend.
* **CR-F04** (M0.1F-G01, behaviour, no prior test changed). `releaseAll` options are stricter: own data
  property only, boolean or undefined only; inherited, accessor and malformed values that M0.1D read
  through destructuring are now ignored (inherited) or refused (the rest). The backend always passes a
  boolean.
* `tools/mutation-check.mjs`: M95 and M96 patterns rewritten for the new code (same mutated rule);
  M100–M108 added for M0.1F rules; M109–M110 for G01.

## 6. Proposal (not implemented): permanent quarantine, recovery/abandon, retry bounds

* Permanent quarantine exists today: unobservable allocation or release attempts never settle and stay
  charged. Proposal: give them an explicit status `stuck` (still charged, excluded from retries) so that
  hosts can tell "will never resolve on its own" from "waiting".
* Retry bound proposal: `maxReleaseAttempts` per record (suggested 8). Past it, `retryOrphans()` stops
  issuing `free()` for that record and marks it `stuck`. Retries never become blind frees of unknown
  objects and never re-allocate.
* Recovery stays blocked while anything is quarantined. The only proofs that drop a record without the
  device's per-object answer are (a) a confirmed device loss (`isLost() === true`) and (b) the existing
  explicit host abandon (`RenderHost.shutdown({ abandonUnreleased })`), which records the abandoned
  bytes and never claims that memory was reclaimed.
* No claim is made that unknown real GPU resources can be reclaimed; the ledger only refuses to forget
  them.

## 7. Trust boundary

This is bookkeeping inside one JavaScript realm, not a sandbox and not isolation. A driver or Proxy can
lie (owns(), receipts, settlements, `getPrototypeOf`); the ledger then stays internally consistent
(unique ids, no negative counts or bytes, no double retire, budget enforced on what it charges) and
conservative (unknown is charged), but it cannot detect the lie. Thenables are never trusted as
confirmations. Known equivalent mutant: M104 (current-attempt check) survives because a record only
receives a new attempt after its previous token settled or was voided, and dropped records are never
reused; the check is kept as defence in depth.
