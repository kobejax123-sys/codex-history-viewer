import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import type { CodexHistoryViewerConfig } from "../settings";
import type { HistoryIndex, SessionSummary } from "../sessions/sessionTypes";
import { t } from "../i18n";
import { normalizeCacheKey } from "../utils/fsUtils";
import { DayNode, MonthNode, SearchHitNode, SearchSessionNode, SessionNode, YearNode } from "../tree/treeNodes";
import type { PinStore } from "./pinStore";
import {
  areCodexRolloutRevisionsRelated,
  collectCodexRolloutDeletionTargets,
  findSessionHistorySource,
} from "../sessions/codexRolloutRevisions";
import {
  findCodexHistoryDeletionBlockers,
  planCodexHistoryDeletionTargets,
} from "../sessions/codexHistoryBase";
import { resolveCodexHomeForConfiguredRoots, resolveOfficialCodexExecutablePath } from "./restoreArchivedSessionService";

const execFileAsync = promisify(execFile);
const CODEX_DELETE_TIMEOUT_MS = 30_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface DeletedSessionUndoItem {
  originalFsPath: string;
  backupFsPath: string | null;
  restorePrerequisiteFsPaths?: readonly string[];
  // Claude Code keeps subagent transcripts and tool outputs in a directory named after the session.
  sidecarDir?: { originalFsPath: string; backupFsPath: string };
}

export interface DeleteSessionsResult {
  deleted: number;
  deletedFsPaths: string[];
  // Codex sessions are deleted permanently and never appear here.
  undoItems: DeletedSessionUndoItem[];
}

export async function cleanupDeletedSessionUndoBackups(
  undoItems: readonly DeletedSessionUndoItem[],
  options: { requireOriginalExists?: boolean } = {},
): Promise<void> {
  const seenBackups = new Set<string>();
  for (const item of undoItems) {
    const backupFsPath = typeof item.backupFsPath === "string" ? item.backupFsPath.trim() : "";
    if (!backupFsPath) continue;

    const backupKey = normalizeCacheKey(backupFsPath);
    if (seenBackups.has(backupKey)) continue;
    seenBackups.add(backupKey);

    if (options.requireOriginalExists && !(await fileExists(item.originalFsPath))) continue;

    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(backupFsPath), { recursive: false, useTrash: false });
    } catch {
      // Ignore cleanup failures; the manual trash cleanup command can remove leftovers.
    }
  }

  for (const item of undoItems) {
    if (!item.sidecarDir) continue;
    if (options.requireOriginalExists && !(await fileExists(item.sidecarDir.originalFsPath))) continue;
    await deleteQuietly(item.sidecarDir.backupFsPath, true);
  }
}

// Handles deletion (single / multi-select / bulk). Returns undo metadata when possible.
export async function deleteSessionsWithConfirmation(params: {
  element?: unknown;
  selection?: readonly unknown[];
  historyIndex: HistoryIndex;
  config: CodexHistoryViewerConfig;
  pinStore: PinStore;
  globalStorageUri: vscode.Uri;
  refreshHistoryIndex?: () => Promise<HistoryIndex>;
}): Promise<DeleteSessionsResult | null> {
  const { element, selection, historyIndex, config, globalStorageUri } = params;

  const targets = selection && selection.length >= 1 ? selection : element ? [element] : [];
  const selected = collectSessionsFromTargets(historyIndex, targets).flatMap((session) => {
    const current = findSessionHistorySource(historyIndex, session.cacheKey);
    return current?.identityKey === session.identityKey ? [current] : [];
  });
  if (selected.length === 0) return null;
  let historyInventory = historyIndex.historySources ?? historyIndex.sessions;
  // `codex delete` removes a whole thread, so Codex revisions are always deleted together.
  let sessions = collectCodexRolloutDeletionTargets(selected, historyInventory);
  const count = selected.length;
  const codexCount = selected.filter((session) => session.source === "codex").length;
  let deletionPlan = createDeletionPlan(sessions, historyInventory);
  if (!deletionPlan) return null;
  if (!(await confirmDeletion(count, codexCount))) return null;

  if (params.refreshHistoryIndex) {
    try {
      const refreshed = await params.refreshHistoryIndex();
      const nextSelected = selected.flatMap((session) => {
        const current = findSessionHistorySource(refreshed, session.cacheKey);
        return current?.identityKey === session.identityKey ? [current] : [];
      });
      if (nextSelected.length !== selected.length) {
        throw new Error("The selected history changed.");
      }
      const nextInventory = refreshed.historySources ?? refreshed.sessions;
      const nextSessions = collectCodexRolloutDeletionTargets(nextSelected, nextInventory);
      // A newly created revision or changed dependency was not part of the user's confirmation.
      if (deletionTargetSignature(nextSessions) !== deletionTargetSignature(sessions) ||
        findCodexHistoryDeletionBlockers(nextSessions, nextInventory).length > 0) {
        throw new Error("The confirmed history changed.");
      }
      const nextPlan = planCodexHistoryDeletionTargets(nextSessions, nextInventory);
      if (!nextPlan) throw new Error("The confirmed dependencies changed.");
      sessions = nextSessions;
      historyInventory = nextInventory;
      deletionPlan = nextPlan;
    } catch {
      void vscode.window.showErrorMessage(t("app.deleteHistoryChanged"));
      return null;
    }
  }

  const useTrash = config.deleteUseTrash;
  const quarantineDir = vscode.Uri.joinPath(globalStorageUri, "deleted");
  const undoDir = vscode.Uri.joinPath(globalStorageUri, "undo-delete");
  await vscode.workspace.fs.createDirectory(quarantineDir);
  await vscode.workspace.fs.createDirectory(undoDir);

  let dependencyBlocked = 0;
  const failedOrSkippedKeys = new Set<string>();
  const targetPathByKey = new Map(
    deletionPlan.orderedTargets.map((session) => [session.cacheKey, session.fsPath] as const),
  );
  const undoItems: DeletedSessionUndoItem[] = [];
  const deletedFsPaths: string[] = [];
  const codexHome = codexCount > 0 ? resolveCodexHomeForConfiguredRoots(config) : null;
  const codexDeleteErrorByThread = new Map<string, string | null>();
  let codexDeleteError: string | null = null;
  for (const s of deletionPlan.orderedTargets) {
    const dependencyKeys = deletionPlan.dependencyKeysByTarget.get(s.cacheKey) ?? [];
    let dependencyFailed = false;
    for (const cacheKey of dependencyKeys) {
      if (!failedOrSkippedKeys.has(cacheKey)) continue;
      dependencyFailed = true;
      break;
    }
    if (dependencyFailed) {
      failedOrSkippedKeys.add(s.cacheKey);
      dependencyBlocked += 1;
      continue;
    }

    if (s.source === "codex") {
      const error = await deleteCodexThread(s, codexHome, codexDeleteErrorByThread);
      if (await fileExists(s.fsPath)) {
        failedOrSkippedKeys.add(s.cacheKey);
        codexDeleteError ??= error;
      } else {
        deletedFsPaths.push(s.fsPath);
      }
      continue;
    }

    const backupFsPath = await backupForUndo(undoDir, s.fsPath);

    if (await removePath(s.fsPath, useTrash, quarantineDir, false)) {
      deletedFsPaths.push(s.fsPath);
      const sidecarDir = s.source === "claude"
        ? await removeClaudeSidecarDir(s.fsPath, undoDir, quarantineDir, useTrash)
        : undefined;
      const restorePrerequisiteFsPaths = Array.from(
        deletionPlan.restorePrerequisiteKeysByTarget.get(s.cacheKey) ?? [],
      ).flatMap((cacheKey) => {
        const fsPath = targetPathByKey.get(cacheKey);
        return fsPath ? [fsPath] : [];
      });
      undoItems.push({
        originalFsPath: s.fsPath,
        backupFsPath,
        ...(restorePrerequisiteFsPaths.length > 0 ? { restorePrerequisiteFsPaths } : {}),
        ...(sidecarDir ? { sidecarDir } : {}),
      });
    } else {
      failedOrSkippedKeys.add(s.cacheKey);
    }
  }

  if (dependencyBlocked > 0) {
    void vscode.window.showErrorMessage(
      t("app.deleteHistoryBaseDeleteBlocked", dependencyBlocked),
    );
  }
  if (codexDeleteError) void vscode.window.showErrorMessage(codexDeleteError);
  const removedKeys = new Set(deletedFsPaths.map((fsPath) => normalizeCacheKey(fsPath)));
  const selectedByIdentity = new Map<string, SessionSummary[]>();
  for (const session of selected) {
    const family = selectedByIdentity.get(session.identityKey) ?? [];
    family.push(session);
    selectedByIdentity.set(session.identityKey, family);
  }
  const failedSelections = new Set<string>();
  for (const target of sessions) {
    for (const session of selectedByIdentity.get(target.identityKey) ?? []) {
      if (target.cacheKey !== session.cacheKey &&
        !areCodexRolloutRevisionsRelated(session, target, historyInventory)) continue;
      if (!removedKeys.has(target.cacheKey)) failedSelections.add(session.cacheKey);
    }
  }
  const deleted = selected.filter((session) => !failedSelections.has(session.cacheKey)).length;
  if (deleted < count) void vscode.window.showErrorMessage(t("app.deleteIncomplete", count - deleted));
  else void vscode.window.showInformationMessage(t("app.deleteDone", deleted));
  return { deleted, deletedFsPaths, undoItems };
}

async function confirmDeletion(count: number, codexCount: number): Promise<boolean> {
  const message = codexCount === 0
    ? count === 1 ? t("app.deleteConfirmSingle") : t("app.deleteConfirmMulti", count)
    : count === 1 ? t("app.deleteConfirmCodexSingle") : t("app.deleteConfirmCodexMulti", count, codexCount);
  const choice = await vscode.window.showWarningMessage(
    message,
    { modal: true, ...(codexCount > 0 ? { detail: t("app.deleteCodexPermanentDetail") } : {}) },
    { id: "confirm", title: t("common.ok") },
  );
  return choice?.id === "confirm";
}

// Returns a localized error message, or null when the command succeeded.
async function deleteCodexThread(
  session: SessionSummary,
  codexHome: string | null,
  errorByThread: Map<string, string | null>,
): Promise<string | null> {
  const threadId = typeof session.meta.id === "string" ? session.meta.id.trim().toLowerCase() : "";
  if (!UUID_PATTERN.test(threadId)) return t("app.deleteCodexFailed", `invalid session id: ${session.meta.id ?? ""}`);
  if (!codexHome) return t("app.deleteCodexUnsupportedRoots");
  if (errorByThread.has(threadId)) return errorByThread.get(threadId) ?? null;
  const error = await runCodexDelete(threadId, codexHome);
  errorByThread.set(threadId, error);
  return error;
}

async function runCodexDelete(threadId: string, codexHome: string): Promise<string | null> {
  const args = ["delete", "--force", threadId];
  const options = {
    cwd: codexHome,
    env: { ...process.env, CODEX_HOME: codexHome, NO_COLOR: "1" },
    timeout: CODEX_DELETE_TIMEOUT_MS,
    windowsHide: true,
  };
  try {
    await execFileAsync("codex", args, options);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return describeCodexDeleteError(error);
  }
  try {
    const windowsShim = process.platform === "win32" ? await findWindowsCodexShim(codexHome) : null;
    if (windowsShim) {
      // Pass the path via the environment. The only dynamic command argument is a validated UUID.
      const command = `""%CODEX_HISTORY_VIEWER_CODEX_CMD%" ${args.join(" ")}"`;
      await execFileAsync(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", command], {
        ...options,
        env: { ...options.env, CODEX_HISTORY_VIEWER_CODEX_CMD: windowsShim },
        windowsVerbatimArguments: true,
      });
      return null;
    }
    const fallbackExecutable = await resolveOfficialCodexExecutablePath();
    if (!fallbackExecutable) return t("app.deleteCodexNotFound");
    await execFileAsync(fallbackExecutable, args, options);
    return null;
  } catch (error) {
    return describeCodexDeleteError(error);
  }
}

async function findWindowsCodexShim(cwd: string): Promise<string | null> {
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const directory = entry.replace(/^"(.*)"$/u, "$1");
    if (!directory) continue;

    const candidate = path.resolve(cwd, directory, "codex.cmd");
    const candidateStat = await stat(candidate).catch(() => null);
    if (candidateStat?.isFile()) return candidate;
  }
  return null;
}

function describeCodexDeleteError(error: unknown): string {
  const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
  const detail = stderr.split(/\r?\n/u).filter(Boolean).at(-1) ?? (error instanceof Error ? error.message : String(error));
  return t("app.deleteCodexFailed", detail);
}

function createDeletionPlan(sessions: readonly SessionSummary[], inventory: readonly SessionSummary[]) {
  const blockers = findCodexHistoryDeletionBlockers(sessions, inventory);
  if (blockers.length > 0) {
    void vscode.window.showErrorMessage(t("app.deleteHistoryBaseReferenced", blockers.length));
    return undefined;
  }
  const plan = planCodexHistoryDeletionTargets(sessions, inventory);
  if (!plan) void vscode.window.showErrorMessage(t("app.deleteHistoryBaseDependencyCycle"));
  return plan;
}

function deletionTargetSignature(sessions: readonly SessionSummary[]): string {
  return JSON.stringify(sessions.map((session) => [session.cacheKey, session.identityKey,
    session.storage.rootKind, session.storage.archiveState, normalizeCacheKey(session.storage.rootPath),
    session.meta.codexHistoryBase, session.meta.codexStandaloneHistory]).sort((left, right) =>
    String(left[0]).localeCompare(String(right[0])),
  ));
}

async function backupForUndo(undoDir: vscode.Uri, originalFsPath: string): Promise<string | null> {
  const base = path.basename(originalFsPath);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const backupFsPath = path.join(undoDir.fsPath, `${stamp}-${base}`);
  try {
    await vscode.workspace.fs.copy(vscode.Uri.file(originalFsPath), vscode.Uri.file(backupFsPath), { overwrite: false });
    return backupFsPath;
  } catch {
    return null;
  }
}

async function removePath(fsPath: string, useTrash: boolean, quarantineDir: vscode.Uri, recursive: boolean): Promise<boolean> {
  try {
    await vscode.workspace.fs.delete(vscode.Uri.file(fsPath), { recursive, useTrash });
    return true;
  } catch {
    // If moving to trash fails, move into quarantine as a safe fallback.
  }
  const dest = vscode.Uri.joinPath(quarantineDir, `${Date.now()}-${path.basename(fsPath)}`);
  try {
    await vscode.workspace.fs.rename(vscode.Uri.file(fsPath), dest, { overwrite: false });
    return true;
  } catch {
    // Fall through to copy + delete.
  }
  try {
    await vscode.workspace.fs.copy(vscode.Uri.file(fsPath), dest, { overwrite: false });
    await vscode.workspace.fs.delete(vscode.Uri.file(fsPath), { recursive, useTrash: false });
    return true;
  } catch {
    // Keep the original when all fallback paths fail.
    return false;
  }
}

// A sidecar that cannot be backed up or removed is left in place; the session itself is already deleted.
async function removeClaudeSidecarDir(
  sessionFsPath: string,
  undoDir: vscode.Uri,
  quarantineDir: vscode.Uri,
  useTrash: boolean,
): Promise<DeletedSessionUndoItem["sidecarDir"]> {
  const originalFsPath = sessionFsPath.replace(/\.jsonl$/iu, "");
  if (originalFsPath === sessionFsPath || !(await isDirectory(originalFsPath))) return undefined;
  const backupFsPath = await backupForUndo(undoDir, originalFsPath);
  if (!backupFsPath) return undefined;
  if (await removePath(originalFsPath, useTrash, quarantineDir, true)) return { originalFsPath, backupFsPath };
  await deleteQuietly(backupFsPath, true);
  return undefined;
}

async function deleteQuietly(fsPath: string, recursive: boolean): Promise<void> {
  try {
    await vscode.workspace.fs.delete(vscode.Uri.file(fsPath), { recursive, useTrash: false });
  } catch {
    // Leftovers can be removed by the manual trash cleanup command.
  }
}

async function isDirectory(fsPath: string): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(vscode.Uri.file(fsPath));
    return (stat.type & vscode.FileType.Directory) !== 0;
  } catch {
    return false;
  }
}

async function fileExists(fsPath: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(fsPath));
    return true;
  } catch {
    return false;
  }
}

function collectSessionsFromTargets(index: HistoryIndex, targets: readonly unknown[]): SessionSummary[] {
  const byKey = new Map<string, SessionSummary>();

  for (const target of targets) {
    for (const s of collectSessionsFromTarget(index, target)) {
      byKey.set(normalizeCacheKey(s.fsPath), s);
    }
  }

  return Array.from(byKey.values());
}

function collectSessionsFromTarget(index: HistoryIndex, target: unknown): SessionSummary[] {
  if (target instanceof SessionNode) return [target.session];
  if (target instanceof SearchSessionNode) return [target.session];
  if (target instanceof SearchHitNode) return [target.session];
  if (target instanceof DayNode) {
    const list = index.byY.get(target.year)?.get(target.month)?.get(target.day) ?? [];
    return list.slice();
  }
  if (target instanceof MonthNode) {
    const days = index.byY.get(target.year)?.get(target.month);
    if (!days) return [];
    const out: SessionSummary[] = [];
    for (const [, list] of days) out.push(...list);
    return out;
  }
  if (target instanceof YearNode) {
    const months = index.byY.get(target.year);
    if (!months) return [];
    const out: SessionSummary[] = [];
    for (const [, days] of months) {
      for (const [, list] of days) out.push(...list);
    }
    return out;
  }
  return [];
}
