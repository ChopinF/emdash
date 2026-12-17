import { toast } from '@emdash/ui/react/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import { handleScheduledDeletion } from './scheduled-deletion-events';

vi.mock('@emdash/ui/react/primitives', () => ({ toast: { error: vi.fn() } }));
vi.mock('@core/features/editor/api/browser/open-file-store/open-file-store', () => ({
  openFileStore: { discardUnder: vi.fn() },
}));

const completed = {
  type: 'scheduled-deletion-completed',
  taskId: 'task-1',
  taskName: 'Fix login',
} as const;

describe('handleScheduledDeletion', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('discards unsaved edits under a removed worktree', () => {
    handleScheduledDeletion({
      ...completed,
      worktreeError: null,
      removedWorktree: { path: '/worktrees/fix-login' },
    });

    expect(openFileStore.discardUnder).toHaveBeenCalledOnce();
    const [root] = vi.mocked(openFileStore.discardUnder).mock.calls[0]!;
    expect(root.path.segments).toEqual(['worktrees', 'fix-login']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports a worktree that stayed behind and keeps its unsaved edits', () => {
    handleScheduledDeletion({
      ...completed,
      worktreeError: 'worktree locked',
      removedWorktree: null,
    });

    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Fix login'), {
      description: 'worktree locked',
    });
    expect(openFileStore.discardUnder).not.toHaveBeenCalled();
  });
});
