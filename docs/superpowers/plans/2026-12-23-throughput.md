# Child session throughput Implementation Plan

> **Execution:** The main session owns design, integration and acceptance. Implementation assignments follow the controlled worktree and verification rules. Independent review is separate.

**Goal:** Avoid preparing removals for busy families and drain eligible work faster only when explicitly enabled.

**Architecture:** Keep preview independent of execution. Deny early on busy ancestry, retain serial rechecks and drive the optional schedule from completed batches.

**Tech Stack:** Linux, OpenCode 2.6.6, Bun 1.4.4, TypeScript and Python.

**Spec:** [Throughput and retention](../specs/2026-12-23-throughput.md).

## Global Constraints

Use `a8b20f3` as the release baseline. Use only isolated fixtures. Do not edit the installed package or operator permit. Keep the three deletion races documented and preserve the one-hour follow-up rule. Do not publish automatically.

## A. Deny busy families before preparation

- [ ] Exercise `src/reader.ts` in `tests/early.test.ts` and `tests/load.test.ts`. Verify the baseline still reaches busy parents. Check `candidates` without changing `batch` or weakening `recheck`.
- [ ] In `src/sweep.ts` count skips at completion, not on prefetch. Test the cursor, counters and failures in `tests/measure.test.ts`. Wire `stats` through `src/execution.ts`, `src/rpc.ts` and `src/server.ts`. Test with `tests/execution.test.ts` and `tests/sandbox.py`.
- [ ] Run `python3 tests/unit.py`, `python3 tests/host.py` and `tsc --noEmit`. Compare busy-family host costs before choosing the opt-in schedule.

## B. Limit the rate across automatic batches

- [ ] Test strict opt-in in `src/permit.ts` and `tests/permit.test.ts`. Verify old permits retain their previous behavior. Test the rate limits, stale timer, overload, exact cap and lost-result paths before connecting the scheduler to `src/execution.ts`.
- [ ] Exercise automatic scheduling with an isolated clock and a real host. Confirm idle recovery, the pending veto and no catch-up burst. Document limits and rollback in `README.md`.
- [ ] Run `python3 tests/unit.py`, `python3 tests/withdraw.py`, `python3 tests/races.py`, `python3 tests/host.py --auto`, offline `tests/package.py`, and type and format checks. Bind the six independent reviews to one staged tree and address findings before delivery.
