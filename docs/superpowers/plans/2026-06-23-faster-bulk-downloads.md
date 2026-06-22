# Faster Bulk Downloads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make bulk chapter downloads ~5–8× faster via a configurable parallel download pool, a configurable (shorter) per-chapter delay, and parallel image fetches within a chapter.

**Architecture:** Add two MMKV-backed settings (`downloadConcurrency`, `downloadDelay`). Replace the strictly-sequential download path in `ServiceManager.launch()` with a bounded worker pool that runs the leading run of `DOWNLOAD_CHAPTER` tasks concurrently while leaving all other task types sequential. `downloadChapter` reads the delay from settings and downloads a chapter's images in parallel. Progress under parallelism switches to a completed-count model.

**Tech Stack:** React Native, TypeScript, Zustand/MMKV (`react-native-mmkv`), `react-native-background-actions`, Drizzle + op-sqlite, Jest 29, react-native-paper, cheerio.

## Global Constraints

- Node 24 / pnpm; package manager is **pnpm** (use `pnpm`, not `npm`).
- Default concurrency **3**, allowed range **1–8** (clamp on both read and UI).
- Default per-chapter delay **250 ms** (replaces the existing hardcoded **1000 ms**); `0` means no delay.
- **Schema-compatible with upstream** — no database schema, storage-layout, or backup-format changes (preserves import/restore from official LNReader).
- Non-download task types (`IMPORT_EPUB`, `UPDATE_LIBRARY`, `*_BACKUP`, `*_RESTORE`, `MIGRATE_NOVEL`) MUST keep running strictly one-at-a-time, never overlapping a download batch.
- Background loop runs outside React — read settings with `getMMKVObject<AppSettings>(APP_SETTINGS)`, never hooks.
- Typecheck: `pnpm run type-check`. Lint: `pnpm run lint`. Tests: `pnpm test`.

---

## File Structure

| File | Responsibility | Action |
|---|---|---|
| `src/hooks/persisted/useSettings.ts` | Settings interface + defaults | Modify |
| `src/services/download/runPool.ts` | Generic bounded-concurrency runner (pure, unit-tested) | Create |
| `src/services/download/__tests__/runPool.test.ts` | Pool unit tests | Create |
| `src/hooks/__tests__/downloadSettings.test.ts` | Settings defaults test | Create |
| `src/services/download/downloadChapter.ts` | Configurable delay + parallel images | Modify |
| `src/services/ServiceManager.ts` | Batch download pool + aggregate progress | Modify |
| `src/screens/settings/components/DownloadConcurrencyModal.tsx` | Concurrency picker modal | Create |
| `src/screens/settings/components/DownloadDelayModal.tsx` | Delay picker modal | Create |
| `src/screens/settings/SettingsAdvancedScreen.tsx` | "Downloads" subsection list items | Modify |
| `strings/languages/en/strings.json` | English labels | Modify |
| `strings/types/index.ts` | String key types | Modify |
| `docs/RUNBOOK-fork-and-build.md` | Fork / import / build APK runbook | Create |

A note on test coverage: the repo has **no** existing tests for `downloadChapter.ts` or `ServiceManager.ts` (they depend on native modules — `NativeFile`, op-sqlite, `react-native-background-actions` — that aren't mockable in the Jest env). Following that established pattern, the genuinely unit-testable logic is **extracted into `runPool.ts`** and fully TDD'd (Task 2). Tasks 3–5 are verified with `type-check` + `lint` + the on-device manual checklist from the spec. This is intentional, not a skipped corner.

---

## Task 1: Add download settings

**Files:**
- Modify: `src/hooks/persisted/useSettings.ts`
- Test: `src/hooks/__tests__/downloadSettings.test.ts`

**Interfaces:**
- Produces: `AppSettings.downloadConcurrency: number`, `AppSettings.downloadDelay: number`; `initialAppSettings` exported with `downloadConcurrency: 3`, `downloadDelay: 250`.

- [ ] **Step 1: Write the failing test**

Create `src/hooks/__tests__/downloadSettings.test.ts`:

```ts
import { initialAppSettings } from '@hooks/persisted/useSettings';

describe('download settings defaults', () => {
  it('defaults concurrency to 3', () => {
    expect(initialAppSettings.downloadConcurrency).toBe(3);
  });
  it('defaults delay to 250ms', () => {
    expect(initialAppSettings.downloadDelay).toBe(250);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- downloadSettings`
Expected: FAIL — `initialAppSettings` either not exported or properties `undefined`.

- [ ] **Step 3: Implement**

In `src/hooks/persisted/useSettings.ts`:

1. Add to the `AppSettings` interface, under the `Update settings` group (after `refreshNovelMetadata: boolean;`):

```ts
  /**
   * Download settings
   */

  downloadConcurrency: number; // parallel chapter downloads, 1-8
  downloadDelay: number; // ms gap after each chapter (0 = none)
```

2. Ensure the defaults const is exported. Change `const initialAppSettings: AppSettings = {` to `export const initialAppSettings: AppSettings = {` and add, after `refreshNovelMetadata: false,`:

```ts
  downloadConcurrency: 3,
  downloadDelay: 250,
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- downloadSettings`
Expected: PASS (2 tests).

- [ ] **Step 5: Typecheck + commit**

```bash
pnpm run type-check
git add src/hooks/persisted/useSettings.ts src/hooks/__tests__/downloadSettings.test.ts
git commit -m "feat(settings): add downloadConcurrency and downloadDelay settings"
```

---

## Task 2: Bounded-concurrency pool helper

**Files:**
- Create: `src/services/download/runPool.ts`
- Test: `src/services/download/__tests__/runPool.test.ts`

**Interfaces:**
- Produces: `runPool<T>(items: T[], concurrency: number, worker: (item: T, index: number) => Promise<void>, shouldContinue?: () => boolean): Promise<void>` — runs `worker` over `items` with at most `concurrency` in flight (clamped to ≥1); stops launching new work once `shouldContinue()` returns false; resolves when all launched work settles. A worker that throws must not reject the pool (workers are responsible for their own try/catch), but `runPool` itself must still resolve.

- [ ] **Step 1: Write the failing tests**

Create `src/services/download/__tests__/runPool.test.ts`:

```ts
import { runPool } from '../runPool';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
};

describe('runPool', () => {
  it('processes every item', async () => {
    const seen: number[] = [];
    await runPool([1, 2, 3, 4, 5], 2, async n => {
      seen.push(n);
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('never exceeds the concurrency limit', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gates = [0, 1, 2, 3, 4, 5].map(() => deferred());
    const run = runPool([0, 1, 2, 3, 4, 5], 2, async i => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gates[i].promise;
      inFlight--;
    });
    // release gates over a few microtask turns
    for (const g of gates) {
      g.resolve();
      await Promise.resolve();
    }
    await run;
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('clamps concurrency below 1 to 1', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    await runPool([1, 2, 3], 0, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
    });
    expect(maxInFlight).toBe(1);
  });

  it('stops launching new work when shouldContinue is false', async () => {
    const seen: number[] = [];
    await runPool(
      [1, 2, 3, 4, 5],
      1,
      async n => {
        seen.push(n);
      },
      () => seen.length < 2,
    );
    expect(seen).toEqual([1, 2]);
  });

  it('does not reject when a worker throws (worker owns its errors)', async () => {
    const seen: number[] = [];
    await expect(
      runPool([1, 2, 3], 2, async n => {
        try {
          if (n === 2) throw new Error('boom');
          seen.push(n);
        } catch {
          // worker swallows its own error
        }
      }),
    ).resolves.toBeUndefined();
    expect(seen.sort()).toEqual([1, 3]);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test -- runPool`
Expected: FAIL — `Cannot find module '../runPool'`.

- [ ] **Step 3: Implement**

Create `src/services/download/runPool.ts`:

```ts
/**
 * Runs `worker` over `items` with at most `concurrency` invocations in flight.
 * `concurrency` is clamped to a minimum of 1. New work stops launching once
 * `shouldContinue()` returns false. Resolves when all launched work settles.
 * Workers are responsible for catching their own errors; a throwing worker is
 * awaited but does not reject the pool.
 */
export async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const limit = Math.max(1, Math.floor(concurrency) || 1);
  let next = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (!shouldContinue()) {
        return;
      }
      const current = next++;
      if (current >= items.length) {
        return;
      }
      await worker(items[current], current);
    }
  };

  const workerCount = Math.min(limit, items.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test -- runPool`
Expected: PASS (5 tests).

- [ ] **Step 5: Typecheck + commit**

```bash
pnpm run type-check
git add src/services/download/runPool.ts src/services/download/__tests__/runPool.test.ts
git commit -m "feat(download): add bounded-concurrency runPool helper"
```

---

## Task 3: Configurable delay + parallel images in downloadChapter

**Files:**
- Modify: `src/services/download/downloadChapter.ts`

**Interfaces:**
- Consumes: `AppSettings`, `APP_SETTINGS`, `initialAppSettings` from `@hooks/persisted/useSettings` (Task 1); `getMMKVObject` from `@utils/mmkv/mmkv`.
- Produces: unchanged exported signature `downloadChapter({ chapterId }, setMeta)`.

This module is not unit-tested in the existing suite (native deps). Verify with type-check + lint + the on-device checklist.

- [ ] **Step 1: Add imports**

At the top of `src/services/download/downloadChapter.ts`, add:

```ts
import { getMMKVObject } from '@utils/mmkv/mmkv';
import {
  APP_SETTINGS,
  AppSettings,
  initialAppSettings,
} from '@hooks/persisted/useSettings';
```

- [ ] **Step 2: Parallelize the image loop**

In `downloadFiles`, replace the `for (let i = 0; i < imgs.length; i++) { ... }` block (currently lines ~45–58) with:

```ts
  await Promise.all(
    imgs.map(async (imgEl, i) => {
      const elem = loadedCheerio(imgEl);
      const url = elem.attr('src');
      if (!url) {
        return;
      }
      const fileurl = `${folder}/${i}.b64.png`;
      elem.attr('src', 'file://' + fileurl);
      try {
        const absoluteURL = new URL(url, plugin.site).href;
        await downloadFile(absoluteURL, fileurl, plugin.imageRequestInit);
      } catch (e) {
        elem.attr('alt', String(e));
      }
    }),
  );
```

(Each image writes a distinct `${i}.b64.png` and mutates a distinct cheerio node, so parallel execution is safe and order-independent.)

- [ ] **Step 3: Replace the hardcoded delay**

Replace `await sleep(1000);` (line ~99) with:

```ts
    const downloadDelay =
      getMMKVObject<AppSettings>(APP_SETTINGS)?.downloadDelay ??
      initialAppSettings.downloadDelay;
    if (downloadDelay > 0) {
      await sleep(downloadDelay);
    }
```

- [ ] **Step 4: Verify**

```bash
pnpm run type-check
pnpm run lint
```
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/services/download/downloadChapter.ts
git commit -m "feat(download): configurable delay and parallel image fetch per chapter"
```

---

## Task 4: Parallel download batch in ServiceManager

**Files:**
- Modify: `src/services/ServiceManager.ts`

**Interfaces:**
- Consumes: `runPool` (Task 2); `AppSettings`, `APP_SETTINGS` (Task 1); existing `getMMKVObject`, `setMMKVObject`, `BackgroundService`, `Notifications`, `getString`, `downloadChapter`.
- Produces: private method `executeDownloadBatch(batch: QueuedBackgroundTask[], startingTasks: QueuedBackgroundTask[], doneTasks: Record<BackgroundTask['name'], number>): Promise<void>` and private method `updateDownloadNotification(completed: number, total: number): void`.

Integration-level (native deps); verify with type-check + lint + on-device checklist.

- [ ] **Step 1: Add imports**

At the top of `src/services/ServiceManager.ts`, add:

```ts
import { runPool } from './download/runPool';
import { APP_SETTINGS, AppSettings } from '@hooks/persisted/useSettings';
```

- [ ] **Step 2: Add the batch executor and notification helper**

Add these two methods to the `ServiceManager` class (e.g. directly after `executeTask`):

```ts
  updateDownloadNotification(completed: number, total: number) {
    BackgroundService.updateNotification({
      taskTitle: getString('notifications.DOWNLOAD_CHAPTER'),
      taskDesc: `${completed}/${total}`,
      progressBar: {
        indeterminate: total === 0,
        max: 100,
        value: total === 0 ? 0 : Math.round((completed / total) * 100),
      },
    });
  }

  async executeDownloadBatch(
    batch: QueuedBackgroundTask[],
    startingTasks: QueuedBackgroundTask[],
    doneTasks: Record<BackgroundTask['name'], number>,
  ) {
    const concurrency = Math.min(
      8,
      Math.max(
        1,
        getMMKVObject<AppSettings>(APP_SETTINGS)?.downloadConcurrency ?? 3,
      ),
    );
    const total = startingTasks.filter(
      t => t.task?.name === 'DOWNLOAD_CHAPTER',
    ).length;

    await runPool(
      batch,
      concurrency,
      async queued => {
        if (queued.task.name !== 'DOWNLOAD_CHAPTER') {
          return;
        }
        try {
          await downloadChapter(queued.task.data, () => {});
        } catch (error: any) {
          await Notifications.scheduleNotificationAsync({
            content: {
              title: queued.meta?.name || 'Download Error',
              body: error?.message || String(error),
            },
            trigger: null,
          });
        } finally {
          const remaining = this.getTaskList().filter(t => t.id !== queued.id);
          setMMKVObject(this.STORE_KEY, remaining);
          doneTasks.DOWNLOAD_CHAPTER += 1;
          this.updateDownloadNotification(doneTasks.DOWNLOAD_CHAPTER, total);
        }
      },
      () => BackgroundService.isRunning(),
    );
  }
```

- [ ] **Step 3: Branch the launch loop into the batch path**

In `static async launch()`, inside the `while (BackgroundService.isRunning())` loop, **after** the existing "Add any newly queued tasks to the starting tasks list" block and **before** the existing `try { ... }`, insert:

```ts
      // Parallel path: process the leading run of download tasks together.
      if (currentTask.task?.name === 'DOWNLOAD_CHAPTER') {
        const batch: QueuedBackgroundTask[] = [];
        for (const t of currentTasks) {
          if (t.task?.name === 'DOWNLOAD_CHAPTER') {
            batch.push(t);
          } else {
            break;
          }
        }
        await manager.executeDownloadBatch(batch, startingTasks, doneTasks);
        continue;
      }
```

Leave the existing `try/catch/finally` single-task path unchanged — it now only runs for non-download tasks.

- [ ] **Step 4: Verify**

```bash
pnpm run type-check
pnpm run lint
```
Expected: no errors. (If `getString('notifications.DOWNLOAD_CHAPTER')` is flagged as a missing key, confirm it exists — it is referenced today in `launch()`'s done-summary; it does.)

- [ ] **Step 5: Commit**

```bash
git add src/services/ServiceManager.ts
git commit -m "feat(download): run chapter downloads through a bounded parallel pool"
```

---

## Task 5: Settings UI for concurrency and delay

**Files:**
- Create: `src/screens/settings/components/DownloadConcurrencyModal.tsx`
- Create: `src/screens/settings/components/DownloadDelayModal.tsx`
- Modify: `src/screens/settings/SettingsAdvancedScreen.tsx`
- Modify: `strings/languages/en/strings.json`
- Modify: `strings/types/index.ts`

**Interfaces:**
- Consumes: `useAppSettings` (provides `{ downloadConcurrency, downloadDelay, setAppSettings }`), `Modal`, `RadioButton`, `List`, `useBoolean`, `getString`.

Verify with type-check + lint + on-device checklist (UI; no unit test, matching repo convention for settings screens).

- [ ] **Step 1: Add string keys (English source)**

In `strings/languages/en/strings.json`, inside the `"advancedSettingsScreen": { ... }` object, add:

```json
    "downloads": "Downloads",
    "downloadConcurrency": "Parallel downloads",
    "downloadDelay": "Delay between downloads (ms)",
```

- [ ] **Step 2: Add string key types**

In `strings/types/index.ts`, near the other `'advancedSettingsScreen.*'` entries, add:

```ts
  'advancedSettingsScreen.downloads': 'string';
  'advancedSettingsScreen.downloadConcurrency': 'string';
  'advancedSettingsScreen.downloadDelay': 'string';
```

(Match the exact quoting/format of the surrounding lines in that file.)

- [ ] **Step 3: Create the concurrency modal**

Create `src/screens/settings/components/DownloadConcurrencyModal.tsx`:

```tsx
import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { Portal } from 'react-native-paper';

import { RadioButton } from '@components/RadioButton/RadioButton';
import { ThemeColors } from '@theme/types';
import { getString } from '@strings/translations';
import { useAppSettings } from '@hooks/persisted';
import { Modal } from '@components';

interface Props {
  downloadConcurrency: number;
  modalVisible: boolean;
  hideModal: () => void;
  theme: ThemeColors;
}

const DownloadConcurrencyModal: React.FC<Props> = ({
  theme,
  downloadConcurrency,
  hideModal,
  modalVisible,
}) => {
  const { setAppSettings } = useAppSettings();
  return (
    <Portal>
      <Modal visible={modalVisible} onDismiss={hideModal}>
        <Text style={[styles.modalHeader, { color: theme.onSurface }]}>
          {getString('advancedSettingsScreen.downloadConcurrency')}
        </Text>
        {[1, 2, 3, 4, 5, 6, 7, 8].map(concurrency => (
          <RadioButton
            key={concurrency}
            status={downloadConcurrency === concurrency}
            onPress={() => setAppSettings({ downloadConcurrency: concurrency })}
            label={concurrency.toString()}
            theme={theme}
          />
        ))}
      </Modal>
    </Portal>
  );
};

export default DownloadConcurrencyModal;

const styles = StyleSheet.create({
  modalHeader: {
    fontSize: 24,
    marginBottom: 10,
    paddingHorizontal: 24,
  },
});
```

- [ ] **Step 4: Create the delay modal**

Create `src/screens/settings/components/DownloadDelayModal.tsx` (same shape; options are millisecond values):

```tsx
import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { Portal } from 'react-native-paper';

import { RadioButton } from '@components/RadioButton/RadioButton';
import { ThemeColors } from '@theme/types';
import { getString } from '@strings/translations';
import { useAppSettings } from '@hooks/persisted';
import { Modal } from '@components';

interface Props {
  downloadDelay: number;
  modalVisible: boolean;
  hideModal: () => void;
  theme: ThemeColors;
}

const DownloadDelayModal: React.FC<Props> = ({
  theme,
  downloadDelay,
  hideModal,
  modalVisible,
}) => {
  const { setAppSettings } = useAppSettings();
  return (
    <Portal>
      <Modal visible={modalVisible} onDismiss={hideModal}>
        <Text style={[styles.modalHeader, { color: theme.onSurface }]}>
          {getString('advancedSettingsScreen.downloadDelay')}
        </Text>
        {[0, 100, 250, 500, 1000, 2000].map(delay => (
          <RadioButton
            key={delay}
            status={downloadDelay === delay}
            onPress={() => setAppSettings({ downloadDelay: delay })}
            label={delay.toString()}
            theme={theme}
          />
        ))}
      </Modal>
    </Portal>
  );
};

export default DownloadDelayModal;

const styles = StyleSheet.create({
  modalHeader: {
    fontSize: 24,
    marginBottom: 10,
    paddingHorizontal: 24,
  },
});
```

- [ ] **Step 5: Wire the modals into the Advanced screen**

In `src/screens/settings/SettingsAdvancedScreen.tsx`:

1. Add imports near the top:

```tsx
import { useAppSettings } from '@hooks/persisted';
import DownloadConcurrencyModal from './components/DownloadConcurrencyModal';
import DownloadDelayModal from './components/DownloadDelayModal';
```

2. Inside the component body (with the other hooks), add:

```tsx
  const {
    downloadConcurrency = 3,
    downloadDelay = 250,
  } = useAppSettings();
  const downloadConcurrencyModal = useBoolean();
  const downloadDelayModal = useBoolean();
```

3. In the returned JSX, inside the `<ScrollView>`, add a Downloads section (place it before the closing `</ScrollView>`; match the existing `List.Section`/`List.SubHeader`/`List.Item` usage in this file):

```tsx
        <List.Divider theme={theme} />
        <List.SubHeader theme={theme}>
          {getString('advancedSettingsScreen.downloads')}
        </List.SubHeader>
        <List.Item
          title={getString('advancedSettingsScreen.downloadConcurrency')}
          description={downloadConcurrency.toString()}
          onPress={downloadConcurrencyModal.setTrue}
          theme={theme}
        />
        <List.Item
          title={getString('advancedSettingsScreen.downloadDelay')}
          description={downloadDelay.toString()}
          onPress={downloadDelayModal.setTrue}
          theme={theme}
        />
```

4. Inside the `<Portal>` block (this screen already renders a `<Portal>`; if not, wrap these in one), add:

```tsx
        <DownloadConcurrencyModal
          theme={theme}
          downloadConcurrency={downloadConcurrency}
          modalVisible={downloadConcurrencyModal.value}
          hideModal={downloadConcurrencyModal.setFalse}
        />
        <DownloadDelayModal
          theme={theme}
          downloadDelay={downloadDelay}
          modalVisible={downloadDelayModal.value}
          hideModal={downloadDelayModal.setFalse}
        />
```

(`useBoolean` is already imported in this screen. Confirm `List` and `getString` imports exist — they do.)

- [ ] **Step 6: Verify**

```bash
pnpm run type-check
pnpm run lint
pnpm test
```
Expected: type-check clean, lint clean, all tests pass.

- [ ] **Step 7: Commit**

```bash
git add src/screens/settings/components/DownloadConcurrencyModal.tsx \
        src/screens/settings/components/DownloadDelayModal.tsx \
        src/screens/settings/SettingsAdvancedScreen.tsx \
        strings/languages/en/strings.json strings/types/index.ts
git commit -m "feat(settings): add download concurrency and delay controls to Advanced settings"
```

---

## Task 6: Fork / import / build runbook

**Files:**
- Create: `docs/RUNBOOK-fork-and-build.md`

No code; documents the non-code workflow from the spec so it isn't lost.

- [ ] **Step 1: Write the runbook**

Create `docs/RUNBOOK-fork-and-build.md` covering:

1. **Fork on GitHub** — push this repo to `youruser/lnreader`; add upstream: `git remote add upstream https://github.com/LNReader/lnreader.git`. Pull future updates with `git fetch upstream && git merge upstream/master`.
2. **Import existing data** — in the official LNReader app: Settings → Backup/Restore → create a backup (local zip, Google Drive, or self-host). In the fork build: Settings → Backup/Restore → restore the same backup. Library, progress, categories, and downloaded chapters carry over (same `data.zip` + `download.zip` format, unchanged schema).
3. **Build the APK** — the fork's GitHub Actions `build.yml` builds a signed APK on push to `master`/`main` (or via "Run workflow"). Download the APK artifact from the Actions run and sideload on the Oppo. No Mac or local Android SDK needed.
4. **Tuning** — Settings → Advanced → Downloads: raise/lower **Parallel downloads** (start at 3) and **Delay between downloads**. If a source returns errors or blocks during big batches, lower concurrency toward 1 and/or raise the delay.

- [ ] **Step 2: Commit**

```bash
git add docs/RUNBOOK-fork-and-build.md
git commit -m "docs: fork, import, and APK build runbook"
```

---

## Self-Review

**Spec coverage:**
- Two configurable settings (concurrency, delay) → Task 1 + Task 5. ✓
- Parallel download pool, downloads-only, others sequential → Task 2 (helper) + Task 4 (integration, leading-run batch, single-task path untouched). ✓
- Replace hardcoded 1000 ms with configurable delay → Task 3. ✓
- Parallel image fetch → Task 3. ✓
- Aggregate completed-count progress → Task 4 (`updateDownloadNotification`, no-op per-task `setMeta`). ✓
- Concurrency safety (WAL, per-chapter folders) → relied on, no change needed. ✓
- Schema/backup compatibility (import/restore) → no schema changes; Task 6 documents import. ✓
- Fork + APK build → Task 6. ✓

**Placeholder scan:** none — all steps contain concrete code/commands.

**Type consistency:** `runPool` signature identical in Task 2 definition and Task 4 use. `downloadConcurrency`/`downloadDelay` names identical across Tasks 1, 3, 4, 5. `executeDownloadBatch`/`updateDownloadNotification` defined and called in Task 4. String keys identical across Tasks 5.1, 5.2, and their usages.
