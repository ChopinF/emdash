import { toast } from '@emdash/ui/react/primitives';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import type { ScheduledDeletionEvent } from '@core/features/tasks/api';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { log } from '@core/primitives/logging/browser/logger';
import { getTasksWireClient } from './client';

/** Does for a scheduled delete what `TaskManagerStore.deleteTasks` does for an immediate one. */
export function handleScheduledDeletion(event: ScheduledDeletionEvent): void {
  if (event.worktreeError !== null) {
    toast.error(`Worktree of “${event.taskName}” not removed`, {
      description: event.worktreeError,
    });
  }
  // Unsaved edits can no longer be saved only where the worktree is gone from disk.
  if (event.removedWorktree) {
    const { path, sshConnectionId } = event.removedWorktree;
    openFileStore.discardUnder(hostFileRefFromNativePath(path, sshConnectionId));
  }
}

export function wireScheduledDeletionEvents(): () => void {
  let disposed = false;
  let unsubscribe: (() => void) | undefined;
  void getTasksWireClient()
    .then(async (client) => {
      const nextUnsubscribe = await client.events.subscribe(undefined, {
        onEvent: handleScheduledDeletion,
        onGap: () => {},
      });
      if (disposed) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;
    })
    .catch((error: unknown) => {
      log.warn('Could not subscribe to scheduled task deletions', { error });
    });
  return () => {
    disposed = true;
    unsubscribe?.();
  };
}
