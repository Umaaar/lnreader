# Faster Bulk Chapter Downloads — Design

**Date:** 2026-06-22
**Status:** Approved (design); pending spec review
**Scope:** A personal fork of LNReader (Android) whose primary modification is dramatically faster bulk chapter downloads, plus the workflow to import existing data and ship the APK.

## Problem

Downloading thousands of chapters is extremely slow. Two causes, both confirmed in code:

1. **Forced 1-second delay per chapter.** `src/services/download/downloadChapter.ts:99` runs `await sleep(1000)` after every chapter, regardless of batch size. On 1,000 chapters that is ~16 minutes of pure waiting on top of real work.
2. **Strictly sequential queue.** `src/services/ServiceManager.ts:281-313` (`launch()`) processes the task list one item at a time — it executes `currentTasks[0]`, fully awaits it, then removes it. Never two chapters at once.
3. **Sequential image fetches within a chapter.** `downloadChapter.ts:45-58` downloads each `<img>` one at a time in a `for` loop.

There is no user-facing setting to influence download parallelism today (only `globalSearchConcurrency` exists, which does not apply to downloads).

## Goals

- Make bulk downloads ~5–8× faster by downloading several chapters concurrently and removing the mandatory 1s delay.
- Expose the behavior as **configurable settings** so speed can be tuned live on the phone without rebuilding the APK, and so a source that rate-limits can be throttled back to 1.
- Keep the fork **backup/schema-compatible** with upstream LNReader so existing data imports cleanly.
- Stay focused: do not refactor unrelated parts of the queue.

## Non-Goals

- No iOS work (user is on Android / Oppo).
- No change to how plugins parse chapters or to the on-disk storage layout.
- No per-source concurrency profiles in v1 (a single global setting; user can tune manually). Revisit only if needed.

## Decisions (from brainstorming)

- **Build style:** configurable settings (not hardcoded constants).
- **Default concurrency:** moderate — **3** parallel chapter downloads (range 1–8).
- **Per-chapter delay:** configurable, default **250 ms** (down from the hardcoded 1000 ms).
- **Image loop:** parallelize within a chapter (approved).

## Design

### 1. New settings

Add to `AppSettings` in `src/hooks/persisted/useSettings.ts` (mirroring the existing `globalSearchConcurrency` precedent in `BrowseSettings`):

```ts
// in AppSettings interface (Update/Download settings group)
downloadConcurrency: number; // parallel chapter downloads, 1–8
downloadDelay: number;       // ms politeness gap after each chapter
```

Defaults in `initialAppSettings`:

```ts
downloadConcurrency: 3,
downloadDelay: 250,
```

**UI:** a "Downloads" subsection in the Settings → Advanced (or General) screen with:
- A stepper/slider for **Download concurrency** (1–8).
- A numeric input or slider for **Delay between downloads (ms)** (e.g. 0–2000).

Both read/written via the existing `useAppSettings()` hook. Copy the pattern used by `globalSearchConcurrency`'s settings control.

### 2. Parallel download pool in the queue

Modify `ServiceManager.launch()` (`src/services/ServiceManager.ts`). The current loop pulls `currentTasks[0]` and processes it alone. New behavior:

- Read `downloadConcurrency` from MMKV directly in the background context via `getMMKVObject<AppSettings>(APP_SETTINGS)` (the loop runs outside React, so no hook).
- At the top of each loop iteration, inspect the **leading run of `DOWNLOAD_CHAPTER` tasks** in the queue.
  - If the head task is a `DOWNLOAD_CHAPTER`, take up to `N = clamp(downloadConcurrency, 1, 8)` consecutive download tasks and run them through a **bounded worker pool** (e.g. `N` workers pulling from the slice, or `Promise.all` over a batch of `N`). As each completes, remove that task's id from the MMKV task list.
  - If the head task is **any other type** (backup, migrate, library update, epub import), process it exactly as today — strictly alone, sequentially. These must not overlap a bulk download.
- Preserve existing controls: **pause/resume** (`BackgroundService.isRunning()` check between batches), **cancel** (`removeTasksByName`/`clearTaskList`), and the "all done" notification.

Removal from the queue must be **by task id**, not by `slice(1)`, because multiple tasks complete out of order. (Today it does `getTaskList().slice(1)`; the new download path filters out completed ids instead.)

### 3. Progress reporting under parallelism (the tricky part)

`setMeta()` (`ServiceManager.ts:134-184`) and `getProgressForNotification()` assume a single "current" task at `taskList[0]`. With a parallel batch this breaks (multiple `isRunning` tasks would clobber `taskList[0]`).

Change the download path to an **aggregate, completed-count progress model**:
- The pool tracks `completed` / `total` for the current bulk download.
- Notification shows e.g. `Downloading… 142/1000` with `progressBar.value = completed/total * 100`.
- The per-task `setMeta` `isRunning`/`progress` writes used by the **non-download** task types are left unchanged — only the download branch uses the new aggregate model.

This keeps the notification coherent while several chapters download at once.

### 4. Per-chapter changes in `downloadChapter.ts`

- **Delay:** replace `await sleep(1000)` (line 99) with `await sleep(downloadDelay)` where `downloadDelay` is read from settings (passed in or read via `getMMKVObject`). When `downloadDelay === 0`, skip the sleep entirely.
- **Images:** replace the sequential `for` loop (lines 45-58) with a `Promise.all` over the image elements so a chapter's images fetch concurrently. Keep the per-image `try/catch` so one bad image still doesn't fail the chapter; preserve the `i`-indexed filename (`${i}.b64.png`) and the `src` rewrite. Order-independent, so parallel is safe.

### 5. Concurrency safety

- **DB writes:** SQLite is already in WAL mode with `busy_timeout = 5000` (`src/database/db.ts`), so concurrent single-row `isDownloaded` updates from parallel workers are safe.
- **Filesystem:** each chapter writes to its own `${pluginId}/${novelId}/${chapterId}` folder — no cross-chapter contention.
- **Source rate limits:** default 3 + 250 ms is conservative. If a source returns errors/blocks, the user lowers concurrency to 1 in settings (no rebuild).

## Data import & fork workflow (no app-code changes)

These are setup steps, guided separately from the code change:

1. **Fork:** push the repo to the user's GitHub; keep `LNReader/lnreader` as `upstream` for future updates.
2. **Import existing data:** use LNReader's built-in **Settings → Backup/Restore** (local zip / Google Drive / self-host). Back up from the official app, restore into the fork. Same `data.zip` + `download.zip` format and DB schema → library, progress, categories, and downloaded chapters all carry over. The fork must keep the schema unchanged for this to hold (it does — no schema changes in this design).
3. **Build the APK:** the existing `.github/workflows/build.yml` GitHub Actions workflow builds a signed Android APK on push. Download the artifact, sideload on the Oppo. No Mac or local Android SDK required.

## Testing

- **Unit/logic:** a test for the bounded pool — given a queue of K download tasks and concurrency N, at most N run at once and all K complete and are removed by id. Mock `downloadChapter`.
- **Settings clamp:** concurrency clamps to 1–8; delay ≥ 0.
- **Manual on-device:** queue ~50 chapters from a real source; confirm (a) noticeably faster wall-clock vs sequential, (b) notification shows running count, (c) pause/resume and cancel still work, (d) setting concurrency = 1 reproduces old sequential behavior, (e) a rate-limiting source degrades gracefully (errors surface per-chapter, queue continues).
- **Regression:** non-download tasks (backup, migrate, library update) still run alone and sequentially.

## Risks

- **Notification refactor** is the main risk surface; mitigated by isolating the aggregate model to the download branch only.
- **Source bans** from over-parallelism; mitigated by conservative defaults + live-tunable setting.
- **Upstream drift:** keeping `ServiceManager.launch()` changes localized makes future `upstream` merges easier.

## Key files

| Purpose | File |
|---|---|
| Per-chapter download + delay + image loop | `src/services/download/downloadChapter.ts` |
| Queue loop, pool, progress | `src/services/ServiceManager.ts` |
| Settings definitions/defaults | `src/hooks/persisted/useSettings.ts` |
| Settings UI screen | Settings screens under `src/screens/settings/` |
| DB pragmas (WAL) | `src/database/db.ts` |
| APK build | `.github/workflows/build.yml` |
