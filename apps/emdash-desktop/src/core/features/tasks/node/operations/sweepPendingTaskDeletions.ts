import { and, eq, isNotNull, isNull, lte } from 'drizzle-orm';
import type { ScheduledDeletionEvent } from '@core/features/tasks/api';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import type { DeleteTaskOptions } from '@core/primitives/tasks/api/tasks';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';

export type PendingTaskDeletionSweepDependencies = {
  readonly db: AppDb;
  readonly now: () => number;
  /** Real deletion needs the project's host (worktree removal is fail-fast). */
  readonly isProjectAttached: (projectId: string) => boolean;
  readonly deleteTasks: (
    projectId: string,
    taskIds: string[],
    options: DeleteTaskOptions
  ) => Promise<{ worktreeErrors: string[]; removedWorktreeTaskIds: string[] }>;
  readonly deleteBranch: () => Promise<boolean>;
  /** The task is gone; its worktree may have stayed behind. */
  readonly onTaskDeleted?: (event: ScheduledDeletionEvent) => void;
  readonly onTaskError?: (taskId: string, error: unknown) => void;
};

export type PendingTaskDeletionSweepResult = {
  readonly deleted: string[];
  readonly deferred: string[];
  readonly failed: string[];
};

/**
 * Deletes every archived task whose scheduled-delete deadline has passed. Tasks whose project host
 * is not attached yet (e.g. right after boot, or an offline SSH host) are deferred to a later run.
 */
export async function sweepPendingTaskDeletions(
  deps: PendingTaskDeletionSweepDependencies
): Promise<PendingTaskDeletionSweepResult> {
  const due = await deps.db
    .select({
      id: tasks.id,
      name: tasks.name,
      projectId: tasks.projectId,
      workspacePath: workspaces.path,
      sshConnectionId: workspaces.sshConnectionId,
    })
    .from(tasks)
    .leftJoin(workspaces, eq(workspaces.id, tasks.workspaceId))
    .where(
      and(
        isNotNull(tasks.pendingDeleteAt),
        lte(tasks.pendingDeleteAt, deps.now()),
        isNotNull(tasks.archivedAt),
        isNull(tasks.deletedAt)
      )
    );

  const result: PendingTaskDeletionSweepResult = { deleted: [], deferred: [], failed: [] };
  if (due.length === 0) return result;

  const deleteBranch = await deps.deleteBranch();
  for (const task of due) {
    if (!deps.isProjectAttached(task.projectId)) {
      result.deferred.push(task.id);
      continue;
    }
    try {
      const { worktreeErrors, removedWorktreeTaskIds } = await deps.deleteTasks(
        task.projectId,
        [task.id],
        { deleteWorktree: true, deleteBranch, deleteConversations: true }
      );
      result.deleted.push(task.id);
      deps.onTaskDeleted?.({
        type: 'scheduled-deletion-completed',
        taskId: task.id,
        taskName: task.name,
        worktreeError: worktreeErrors[0] ?? null,
        removedWorktree:
          task.workspacePath && removedWorktreeTaskIds.includes(task.id)
            ? { path: task.workspacePath, sshConnectionId: task.sshConnectionId ?? undefined }
            : null,
      });
    } catch (error) {
      deps.onTaskError?.(task.id, error);
      result.failed.push(task.id);
    }
  }
  return result;
}
