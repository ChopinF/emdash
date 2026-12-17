import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledDeletionEvent } from '@core/features/tasks/api';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import type { DeleteTaskOptions } from '@core/primitives/tasks/api/tasks';
import { tasks } from '@core/services/app-db/node/schema';
import { restoreTask } from './restoreTask';
import { setTaskPendingDeleteAt } from './scheduleTaskDeletion';
import { sweepPendingTaskDeletions } from './sweepPendingTaskDeletions';

const NOW = 1_800_000_000_000;

describe('scheduled task deletion', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite
      .prepare(
        `INSERT INTO projects (id, name, created_at, updated_at)
         VALUES ('project-1', 'Project', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
                ('project-2', 'Offline', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      )
      .run();
  });

  afterEach(() => {
    fixture.close();
  });

  async function insertTask(
    id: string,
    values: {
      projectId?: string;
      archived?: boolean;
      pendingDeleteAt?: number | null;
      workspaceId?: string;
    } = {}
  ) {
    await fixture.db.insert(tasks).values({
      id,
      projectId: values.projectId ?? 'project-1',
      name: id,
      status: 'in_progress',
      archivedAt: values.archived ? '2026-11-02 10:00:00' : null,
      pendingDeleteAt: values.pendingDeleteAt ?? null,
      workspaceId: values.workspaceId,
    });
  }

  async function pendingDeleteAtOf(id: string) {
    const [row] = await fixture.db
      .select({ pendingDeleteAt: tasks.pendingDeleteAt, archivedAt: tasks.archivedAt })
      .from(tasks)
      .where(eq(tasks.id, id));
    return row;
  }

  function sweep(attachedProjects = new Set(['project-1'])) {
    const deleteTasks = vi.fn(
      async (_projectId: string, _taskIds: string[], _options: DeleteTaskOptions) => ({
        worktreeErrors: [],
        removedWorktreeTaskIds: [],
      })
    );
    const run = sweepPendingTaskDeletions({
      db: fixture.db,
      now: () => NOW,
      isProjectAttached: (projectId) => attachedProjects.has(projectId),
      deleteTasks,
      deleteBranch: async () => true,
    });
    return { deleteTasks, run };
  }

  it('records the deadline and restore clears it', async () => {
    await insertTask('task-1', { archived: true });
    expect(await setTaskPendingDeleteAt(fixture.db, 'task-1', NOW + 1000)).toBe(true);
    expect((await pendingDeleteAtOf('task-1'))?.pendingDeleteAt).toBe(NOW + 1000);

    await restoreTask(fixture.db, 'task-1');
    expect(await pendingDeleteAtOf('task-1')).toEqual({ pendingDeleteAt: null, archivedAt: null });
  });

  it('does not schedule a missing task', async () => {
    expect(await setTaskPendingDeleteAt(fixture.db, 'nope', NOW)).toBe(false);
  });

  it('deletes only archived tasks whose deadline has passed', async () => {
    await insertTask('due', { archived: true, pendingDeleteAt: NOW - 1 });
    await insertTask('exactly-due', { archived: true, pendingDeleteAt: NOW });
    await insertTask('future', { archived: true, pendingDeleteAt: NOW + 60_000 });
    await insertTask('restored', { archived: false, pendingDeleteAt: NOW - 1 });
    await insertTask('plain-archived', { archived: true });
    await insertTask('active');

    const { deleteTasks, run } = sweep();
    const result = await run;

    expect(result.deleted.sort()).toEqual(['due', 'exactly-due']);
    expect(deleteTasks).toHaveBeenCalledTimes(2);
    expect(deleteTasks).toHaveBeenCalledWith('project-1', ['due'], {
      deleteWorktree: true,
      deleteBranch: true,
      deleteConversations: true,
    });
  });

  it('defers tasks whose project host is not attached', async () => {
    await insertTask('offline', {
      projectId: 'project-2',
      archived: true,
      pendingDeleteAt: NOW - 1,
    });
    const { deleteTasks, run } = sweep();
    const result = await run;
    expect(result.deferred).toEqual(['offline']);
    expect(deleteTasks).not.toHaveBeenCalled();
  });

  it('reports failures and keeps going', async () => {
    await insertTask('a', { archived: true, pendingDeleteAt: NOW - 2 });
    await insertTask('b', { archived: true, pendingDeleteAt: NOW - 1 });
    const onTaskError = vi.fn();
    const result = await sweepPendingTaskDeletions({
      db: fixture.db,
      now: () => NOW,
      isProjectAttached: () => true,
      deleteTasks: async (_projectId, [taskId]) => {
        if (taskId === 'a') throw new Error('database locked');
        return { worktreeErrors: [], removedWorktreeTaskIds: [] };
      },
      deleteBranch: async () => false,
      onTaskError,
    });
    expect(result.failed).toEqual(['a']);
    expect(result.deleted).toEqual(['b']);
    expect(onTaskError).toHaveBeenCalledWith('a', expect.any(Error));
  });

  it('reports the removed worktree, or why it stayed, for each deleted task', async () => {
    await fixture.db.insert(workspaces).values([
      { id: 'ws-removed', type: 'local', path: '/worktrees/removed' },
      { id: 'ws-kept', type: 'local', path: '/worktrees/kept' },
    ]);
    const due = { archived: true, pendingDeleteAt: NOW - 1 };
    await insertTask('removed', { ...due, workspaceId: 'ws-removed' });
    await insertTask('kept', { ...due, workspaceId: 'ws-kept' });
    const events: ScheduledDeletionEvent[] = [];

    const result = await sweepPendingTaskDeletions({
      db: fixture.db,
      now: () => NOW,
      isProjectAttached: () => true,
      deleteTasks: async (_projectId, [taskId]) =>
        taskId === 'removed'
          ? { worktreeErrors: [], removedWorktreeTaskIds: ['removed'] }
          : { worktreeErrors: ['worktree locked'], removedWorktreeTaskIds: [] },
      deleteBranch: async () => false,
      onTaskDeleted: (event) => events.push(event),
    });

    expect(result.failed).toEqual([]);
    expect(result.deleted.sort()).toEqual(['kept', 'removed']);
    expect(events.find((event) => event.taskId === 'removed')).toEqual({
      type: 'scheduled-deletion-completed',
      taskId: 'removed',
      taskName: 'removed',
      worktreeError: null,
      removedWorktree: { path: '/worktrees/removed', sshConnectionId: undefined },
    });
    expect(events.find((event) => event.taskId === 'kept')).toMatchObject({
      worktreeError: 'worktree locked',
      removedWorktree: null,
    });
  });
});
