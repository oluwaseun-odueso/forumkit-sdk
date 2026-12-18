import { describe, it, expect } from '@jest/globals';
import type { Comment, Thread } from '@forumkit/types';
import { applyLiveToComments, applyLiveToRows, applyLiveToThread } from './live';
import type { FeedRow } from './feed';

const row = { id: 't1', authorId: 'u1', author: 'Old', authorAvatarUrl: null, title: 'a', body: 'b', commentCount: 1, voteCounts: { up: 0, down: 0 }, myVote: 1 } as unknown as FeedRow;
const comment = (id: string, extra: Partial<Comment> = {}) => ({ id, threadId: 't1', authorId: 'u1', body: 'x', voteCounts: { up: 0, down: 0 }, myVote: -1, ...extra }) as unknown as Comment;

describe('applyLiveToRows', () => {
  it('updates counts without touching the viewer vote', () => {
    const [next] = applyLiveToRows([row], { type: 'vote.updated', payload: { targetType: 'thread', targetId: 't1', voteCounts: { up: 5, down: 1 } } });
    expect(next).toMatchObject({ voteCounts: { up: 5, down: 1 }, myVote: 1 });
  });

  it('updates comment counts, removals and author names', () => {
    expect(applyLiveToRows([row], { type: 'thread.stats', payload: { threadId: 't1', commentCount: 9 } })[0]?.commentCount).toBe(9);
    expect(applyLiveToRows([row], { type: 'thread.deleted', payload: { threadId: 't1' } })).toEqual([]);
    expect(applyLiveToRows([row], { type: 'user.updated', payload: { userId: 'u1', displayName: 'New', avatarUrl: 'a.png' } })[0])
      .toMatchObject({ author: 'New', authorAvatarUrl: 'a.png' });
  });
});

describe('applyLiveToComments', () => {
  it('appends a new comment once', () => {
    const msg = { type: 'comment.created', payload: comment('c2') } as const;
    const once = applyLiveToComments([comment('c1')], msg, 't1');
    expect(once).toHaveLength(2);
    expect(applyLiveToComments(once, msg, 't1')).toHaveLength(2);
  });

  it('ignores comments for another thread', () => {
    expect(applyLiveToComments([], { type: 'comment.created', payload: comment('c2', { threadId: 't9' }) }, 't1')).toEqual([]);
  });

  it('edits, deletes and votes without touching myVote', () => {
    const list = [comment('c1')];
    expect(applyLiveToComments(list, { type: 'comment.updated', payload: comment('c1', { body: 'new' }) }, 't1')[0]?.body).toBe('new');
    expect(applyLiveToComments(list, { type: 'comment.deleted', payload: { commentId: 'c1' } }, 't1')).toEqual([]);
    expect(applyLiveToComments(list, { type: 'vote.updated', payload: { targetType: 'comment', targetId: 'c1', voteCounts: { up: 2, down: 0 } } }, 't1')[0])
      .toMatchObject({ voteCounts: { up: 2, down: 0 }, myVote: -1 });
  });
});

describe('applyLiveToThread', () => {
  const thread = { id: 't1', authorId: 'u1', title: 'a', body: 'b', commentCount: 1, voteCounts: { up: 0, down: 0 } } as unknown as Thread;

  it('applies stats and author changes only to this thread', () => {
    expect(applyLiveToThread(thread, { type: 'thread.stats', payload: { threadId: 't1', commentCount: 4 } }).commentCount).toBe(4);
    expect(applyLiveToThread(thread, { type: 'thread.stats', payload: { threadId: 't2', commentCount: 4 } })).toBe(thread);
    expect(applyLiveToThread(thread, { type: 'user.updated', payload: { userId: 'u1', displayName: 'N', avatarUrl: null } }).authorDisplayName).toBe('N');
  });
});
