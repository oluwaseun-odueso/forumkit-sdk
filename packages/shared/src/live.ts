import type { Comment, Thread, WSMessage } from '@forumkit/types';
import type { FeedRow } from './feed';

// Pure appliers for pushed events, used by the native screens. They only touch
// shared data: the viewer's own vote and saved state are never overwritten.

export function applyLiveToRows(rows: FeedRow[], message: WSMessage): FeedRow[] {
  switch (message.type) {
    case 'vote.updated': {
      const { targetType, targetId, voteCounts } = message.payload;
      return targetType === 'thread' ? rows.map(r => (r.id === targetId ? { ...r, voteCounts } : r)) : rows;
    }
    case 'thread.updated':
      return rows.map(r => (r.id === message.payload.id ? { ...r, title: message.payload.title, body: message.payload.body } : r));
    case 'thread.deleted':
      return rows.filter(r => r.id !== message.payload.threadId);
    case 'thread.stats':
      return rows.map(r => (r.id === message.payload.threadId ? { ...r, commentCount: message.payload.commentCount } : r));
    case 'user.updated': {
      const { userId, displayName, avatarUrl } = message.payload;
      return rows.map(r => (r.authorId === userId ? { ...r, author: displayName, authorAvatarUrl: avatarUrl } : r));
    }
    default:
      return rows;
  }
}

export function applyLiveToThread(thread: Thread, message: WSMessage): Thread {
  switch (message.type) {
    case 'vote.updated':
      return message.payload.targetType === 'thread' && message.payload.targetId === thread.id
        ? { ...thread, voteCounts: message.payload.voteCounts }
        : thread;
    case 'thread.updated':
      return message.payload.id === thread.id ? { ...thread, title: message.payload.title, body: message.payload.body } : thread;
    case 'thread.stats':
      return message.payload.threadId === thread.id ? { ...thread, commentCount: message.payload.commentCount } : thread;
    case 'user.updated':
      return message.payload.userId === thread.authorId
        ? { ...thread, authorDisplayName: message.payload.displayName, authorAvatarUrl: message.payload.avatarUrl }
        : thread;
    default:
      return thread;
  }
}

export function applyLiveToComments(comments: Comment[], message: WSMessage, threadId: string): Comment[] {
  switch (message.type) {
    case 'comment.created':
      return message.payload.threadId !== threadId || comments.some(c => c.id === message.payload.id)
        ? comments
        : [...comments, message.payload];
    case 'comment.updated':
      return comments.map(c => (c.id === message.payload.id ? { ...c, body: message.payload.body } : c));
    case 'comment.deleted':
      return comments.filter(c => c.id !== message.payload.commentId);
    case 'vote.updated': {
      const { targetType, targetId, voteCounts } = message.payload;
      return targetType === 'comment' ? comments.map(c => (c.id === targetId ? { ...c, voteCounts } : c)) : comments;
    }
    case 'user.updated': {
      const { userId, displayName, avatarUrl } = message.payload;
      return comments.map(c => (c.authorId === userId ? { ...c, authorDisplayName: displayName, authorAvatarUrl: avatarUrl } : c));
    }
    default:
      return comments;
  }
}
