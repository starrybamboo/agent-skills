# Multi-Model Collaboration Contract

This document defines the cross-family model routing and review workflow supported by [`scripts/codex-delegate.mjs`](../scripts/codex-delegate.mjs).

## Model Seats

| Role / Preset | Model | Primary Responsibility | Strict Boundaries |
|---|---|---|---|
| **Coordinator & Mandatory Diff Reviewer** | **Gemini 4 Neon** | Macro architecture, UX/product judgment, writing delegation briefs, **reviewing every returned diff**, and **fixing minor/defensive-code issues directly**. | Do NOT run multi-worker Gemini swarms for batch codebase searches, repetitive checks, or mechanical edits. Do NOT play ping-pong with Codex on small review fixes. |
| **`astra` (default execution & deep review)** | **`gpt-6.2-astra` (`high`)** | Heavy architectural slimming, complex refactors, state machines, core algorithms, deep read-only reviews. | Runs in isolated git worktrees for writes; `read-only` for review. |
| **`sol` (tiered standard execution)** | **`gpt-6.2-sol` (`high`)** | Scoped features, calibration/rule packs, unit/fuzz tests, telemetry scripts. | Same anti-defensive-coding rules apply. |
| **`multimodal` (batch visual)** | **`gpt-6.2-sol` (`low`)** | High-volume multimodal/prompt ablation benchmarking where lower cost matters; test low/medium effort empirically against quality. | Do not use for complex multi-file architecture refactors. |
| **`terra` (visual alternative)** | **`gpt-6.1-terra` (`medium`)** | Visual understanding and UI/screenshot evaluation option for cost/quality comparison against `sol` low. | Not for pure backend refactors. |
| **Lightweight lookup** | **Gemini 4 Hydrogen** | Occasional read-only codebase search/research subagents in the host UI. | No design or architectural authority. |
| **Retired** | **`gpt-6-luna`** | Retired from formal coding and judging seats (blocked by default in `codex-delegate.mjs`). | Only runnable if `--allow-retired` is passed explicitly. |

## Core Rules

1. **Disjoint Write Isolation**: Parallel writing delegations must run in separate git worktrees with non-overlapping file ownership.
2. **Anti-Defensive-Coding Discipline**: Every delegated coding brief explicitly bans speculative fallbacks, silent catch blocks, and zero-caller compatibility shims. Workers must list every new conditional branch or assumption in their final report.
3. **No Ping-Pong Review**: Gemini 4 Neon inspects returned diffs directly. If Neon spots speculative defensive code, stale helpers, or stylistic issues, Neon edits them directly on integration rather than sending extra back-and-forth rounds to Codex (unless a core functional requirement failed).
4. **Loopback Proxy Safety**: `codex-delegate.mjs` always preserves `127.0.0.1,localhost` in `NO_PROXY`/`no_proxy` for local Codex relays/gateways, unwraps Windows `codex.cmd` shims cleanly, and pipes prompts over stdin.
