import { createContext, useContext, useReducer, useCallback, useEffect, useRef, type ReactNode } from 'react';
import { fmtRelativeTime, threadToFeedRow, commentsToCommentTree, commentToNode, createRealtimeClient, type RealtimeClient } from '@forumkit/shared';
import {
  type FeedPost, type CommentNodeData, type RailItem,
} from '../data/fixtures';
import type {
  SimilarThread, Thread, Comment, VoteCounts, ForumConfig, RelatedThreadForRail, TopWindow,
  ProfileActivityItem, ProfileActivityScope, ProfileActivitySort, ProfileActivityContentType,
  Draft, DraftContent, SearchResult, NotificationPrefs, UserRole, WSMessage,
} from '@forumkit/types';
import { searchThreads as apiSearchThreads } from '../api/search';
import { getUnreadCount as apiGetUnreadCount } from '../api/notifications';
import { shareThreadWithUsers as apiShareThreadWithUsers, reportThread as apiReportThread } from '../api/threads';
import { reportComment as apiReportComment } from '../api/comments';
import type { ReportTarget } from '../components/shared/report-modal';
import { ThemeHostContext } from './use-theme';
import { callSummarise, callSuggest, callSummariseStreaming, callSuggestStreaming, callSuggestMetadata, callSurfaceRelated } from '../api/ai';
import { requestUploadUrl, putFile, confirmUpload, deleteAttachment as apiDeleteAttachment } from '../api/attachments';
import {
  getMyProfile, updateMyProfile, updateThemePreference, updateNotificationPrefs as apiUpdateNotificationPrefs, getProfileActivity,
  getUserProfile, getUserActivity,
} from '../api/profile';
import { getForum } from '../api/forums';
import {
  createThread, updateThread, getThread as apiGetThread, listThreads as apiListThreads,
  getSimilarThreads, saveThread, unsaveThread, deleteThread as apiDeleteThread, type ListThreadsParams,
} from '../api/threads';
import {
  createReply, updateReply, saveComment, unsaveComment, acceptAnswer as apiAcceptAnswer, unacceptAnswer as apiUnacceptAnswer,
  deleteComment as apiDeleteComment,
} from '../api/comments';
import { voteOnThread, removeVoteFromThread, voteOnComment, removeVoteFromComment } from '../api/votes';
import {
  listDrafts as apiListDrafts, createDraft as apiCreateDraft, updateDraft as apiUpdateDraft,
  deleteDraft as apiDeleteDraft,
} from '../api/drafts';
import { useSession } from './use-session';

// ─── Types ──────────────────────────────────────────────────────────────────

export type View = 'feed' | 'thread' | 'profile' | 'compose' | 'search' | 'notifications' | 'moderation' | 'ask';
export type FeedView = 'card' | 'compact';
export type FeedSort = 'Best' | 'Hot' | 'New' | 'Top' | 'Rising';
export type FeedScope = 'home' | 'popular' | 'news';
export type CommentSort = 'Best' | 'Top' | 'Controversial' | 'Old';
export type ComposerTab = 'text' | 'images' | 'link';
export type VoteDir = -1 | 0 | 1;

export type AttachmentFile = {
  id: number;
  name: string;
  kind: 'image' | 'video' | 'file';
  sizeLabel: string;
  url: string | null;
  caption: string;
  attachmentUrl: string;
  attachmentId: string | null;
  uploadStatus: 'uploading' | 'uploaded' | 'error';
};

export type SocialLink = {
  id: number;
  platform: 'Website' | 'Portfolio' | 'GitHub' | 'LinkedIn' | 'Twitter/X' | 'Behance' | 'Dribbble' | 'Other';
  url: string;
};

type ComposeState = {
  open: boolean;
  activeTab: ComposerTab;
  title: string;
  tags: string;
  body: string;
  linkUrl: string;
  attachments: AttachmentFile[];
  // attachmentIds of images/video uploaded via the Text tab's own inline
  // toolbar buttons (embedded straight into the body markdown) — tracked
  // separately from `attachments` above (the "Images & Video" tab's gallery)
  // purely so closeComposer can clean up orphaned uploads for both paths.
  inlineAttachmentIds: string[];
  genTitle: boolean;
  genTags: boolean;
  submitting: boolean;
  error: string | null;
  draftId: string | null;
  savingDraft: boolean;
};

type DraftsModalState = {
  open: boolean;
  items: Draft[];
  loading: boolean;
  highlightedDraftId: string | null;
};

type AsstState = {
  summarizing: boolean;
  summary: { points: string[]; note: string } | null;
  suggested: boolean;
  suggestedText: string | null;
  surfacing: boolean;
  related: SimilarThread[] | null;
};

type ThreadState = {
  activePostId: string | null;
  commentSort: CommentSort;
  collapsed: Record<string, boolean>;
  commentInput: string;
};

type FeedState = {
  view: FeedView;
  sort: FeedSort;
  scope: FeedScope;
  tagName: string | null;
  topWindow: TopWindow;
  page: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  openPostMenuId: string | null;
  sortMenuOpen: boolean;
  viewMenuOpen: boolean;
  topWindowMenuOpen: boolean;
};

type RailState = {
  latest: RailItem[];
  similar: RailItem[];
  featured: RailItem[];
};

type ProfileState = {
  activeTab: string;
  id: string | null;
  displayName: string;
  bio: string;
  socialLinks: SocialLink[];
  avatarUrl: string | null;
  bannerUrl: string | null;
  joinedAt: string | null;
  postKarma: number;
  commentKarma: number;
  themePreference: 'light' | 'dark' | null;
  notificationPrefs: NotificationPrefs;
  role: UserRole;
  activityItems: ActivityItemView[];
  activityTotal: number;
  activityPage: number;
  activityLoading: boolean;
  activitySort: ProfileActivitySort;
  activityContentType: ProfileActivityContentType;
};

// Deliberately a separate slice from ProfileState, not a shared one —
// ProfileState doubles as "my own identity" (TopNav's avatar, the account
// menu, etc. all read state.profile directly), so overwriting it with
// someone else's data while viewing their profile would leak their avatar
// into places that are supposed to show yours. null means "not currently
// viewing anyone else" — Profile.tsx falls back to state.profile in that
// case. Derived from ProfileState via Omit/& rather than hand-duplicated:
// same shape plus userId, minus themePreference (that's a personal setting,
// meaningless when looking at someone else's profile).
type ViewedProfileState = Omit<ProfileState, 'themePreference' | 'notificationPrefs' | 'role' | 'id'> & { userId: string };

// Covers both the top-nav live dropdown (query/results/loading/open — open
// is whether that small dropdown panel is currently visible, separate from
// resultsSection below) and what seeds the full SearchResults page once
// "See more results" is clicked (resultsQuery/resultsSection). One slice
// since both are "the search feature's state," not because they're the
// same UI — the dropdown and the results page are different components.
type SearchState = {
  query: string;
  results: SearchResult[];
  loading: boolean;
  open: boolean;
  resultsQuery: string;
  resultsSection: 'all' | 'threads' | 'comments' | 'people' | 'media';
};

// One entry per past navigation, pushed just before the app switches to a
// new page (see the nav-triggering reducer cases below, e.g. OPEN_THREAD).
// Captures just enough to put the user back exactly where they were:
// which page, which thread/profile/search query was showing on it, and how
// far down they'd scrolled. Everything else about that page (feed sort,
// profile tab, etc.) is already preserved for free since navigating away
// doesn't clear those state slices — only view-identity + scroll position
// need to be remembered explicitly.
type NavEntry = {
  view: View;
  threadId: string | null;
  viewedUserId: string | null;
  searchQuery: string;
  searchSection: SearchState['resultsSection'];
  scrollTop: number;
};

type State = {
  view: View;
  posts: FeedPost[];
  comments: CommentNodeData[];
  sidebar: { pinned: boolean };
  accountMenu: { open: boolean };
  feed: FeedState;
  rail: RailState;
  forumConfig: ForumConfig | null;
  thread: ThreadState;
  composer: ComposeState;
  asst: AsstState;
  profile: ProfileState;
  viewedProfile: ViewedProfileState | null;
  settings: { open: boolean };
  draftsModal: DraftsModalState;
  search: SearchState;
  notifications: { unreadCount: number };
  shareModal: { open: boolean; threadId: string | null };
  reportModal: { open: boolean; target: ReportTarget | null };
  notificationSettingsModal: { open: boolean };
  ask: { query: string };
  history: NavEntry[];
  // Set by GO_BACK to the scroll position the previous page was at; Shell
  // applies it to the scrollable main column then clears it via
  // CLEAR_PENDING_SCROLL — it's a one-shot instruction, not steady state.
  pendingScrollTop: number | null;
};

// ─── Actions ────────────────────────────────────────────────────────────────

type Action =
  | { type: 'SET_VIEW'; view: View; fromScrollTop: number }
  | { type: 'OPEN_THREAD'; postId: string; fromScrollTop: number }
  | { type: 'GO_BACK' }
  | { type: 'CLEAR_PENDING_SCROLL' }
  | { type: 'TOGGLE_SIDEBAR_PIN' }
  | { type: 'SET_ACCOUNT_MENU'; open: boolean }
  | { type: 'SET_FEED_VIEW'; view: FeedView }
  | { type: 'SET_FEED_SORT'; sort: FeedSort }
  | { type: 'SET_FEED_SCOPE'; scope: FeedScope }
  | { type: 'SET_TOP_WINDOW'; window: TopWindow }
  | { type: 'SET_FEED_LOADING'; loading: boolean }
  | { type: 'SET_LOADING_MORE'; loading: boolean }
  | { type: 'APPEND_POSTS'; posts: FeedPost[]; hasMore: boolean }
  | { type: 'SET_LATEST_RAIL'; items: RailItem[] }
  | { type: 'SET_SIMILAR_RAIL'; items: RailItem[] }
  | { type: 'SET_FEATURED_RAIL'; items: RailItem[] }
  | { type: 'SET_FORUM_CONFIG'; config: ForumConfig }
  | { type: 'SET_UNREAD_COUNT'; count: number }
  | { type: 'OPEN_SHARE_MODAL'; threadId: string }
  | { type: 'CLOSE_SHARE_MODAL' }
  | { type: 'OPEN_REPORT_MODAL'; target: ReportTarget }
  | { type: 'CLOSE_REPORT_MODAL' }
  | { type: 'OPEN_NOTIFICATION_SETTINGS_MODAL' }
  | { type: 'CLOSE_NOTIFICATION_SETTINGS_MODAL' }
  | { type: 'TOGGLE_SORT_MENU' }
  | { type: 'TOGGLE_VIEW_MENU' }
  | { type: 'TOGGLE_TOP_WINDOW_MENU' }
  | { type: 'CLOSE_FEED_MENUS' }
  | { type: 'SET_POST_MENU'; postId: string | null }
  | { type: 'SET_POST_SAVED'; postId: string; saved: boolean }
  | { type: 'SET_COMMENT_SAVED'; commentId: string; saved: boolean }
  | { type: 'SET_ACCEPTED_ANSWER'; commentId: string | null }
  | { type: 'POST_DELETED'; postId: string }
  | { type: 'COMMENT_DELETED'; commentId: string }
  | { type: 'LIVE_MESSAGE'; message: WSMessage }
  | { type: 'SET_POST_VOTE'; postId: string; voteCounts: VoteCounts; myVote: 1 | -1 | null }
  | { type: 'SET_COMMENT_VOTE'; commentId: string; voteCounts: VoteCounts; myVote: 1 | -1 | null }
  | { type: 'SET_COMMENT_SORT'; sort: CommentSort }
  | { type: 'TOGGLE_COMMENT_COLLAPSED'; commentId: string }
  | { type: 'SET_COMMENT_INPUT'; value: string }
  | { type: 'THREAD_LOADED'; post: FeedPost; comments: CommentNodeData[] }
  | { type: 'REPLY_SUBMITTED'; parentId: string | null; comment: CommentNodeData }
  | { type: 'COMMENT_EDITED'; commentId: string; body: string }
  | { type: 'POST_EDITED'; postId: string; title: string; body: string }
  | { type: 'OPEN_COMPOSER'; fromScrollTop: number }
  | { type: 'CLOSE_COMPOSER' }
  | { type: 'OPEN_SETTINGS' }
  | { type: 'CLOSE_SETTINGS' }
  | { type: 'SET_COMPOSER_TAB'; tab: ComposerTab }
  | { type: 'SET_COMPOSER_FIELD'; field: 'title' | 'tags' | 'body' | 'linkUrl'; value: string }
  | { type: 'SET_COMPOSER_GEN'; field: 'genTitle' | 'genTags'; value: boolean }
  | { type: 'ADD_FILE'; file: AttachmentFile }
  | { type: 'ADD_INLINE_ATTACHMENT'; attachmentId: string }
  | { type: 'UPDATE_FILE_URL'; id: number; url: string }
  | { type: 'UPDATE_ATTACHMENT_META'; id: number; caption: string; attachmentUrl: string }
  | { type: 'SET_ATTACHMENT_UPLOAD'; id: number; status: AttachmentFile['uploadStatus']; attachmentId?: string | null; attachmentUrl?: string }
  | { type: 'REMOVE_FILE'; id: number }
  | { type: 'SUBMIT_COMPOSER_START' }
  | { type: 'SUBMIT_COMPOSER_SUCCESS'; post: FeedPost }
  | { type: 'SUBMIT_COMPOSER_ERROR'; message: string }
  | { type: 'SAVE_DRAFT_START' }
  | { type: 'SAVE_DRAFT_SUCCESS'; draftId: string; silent: boolean }
  | { type: 'SAVE_DRAFT_ERROR'; message: string }
  | { type: 'SAVE_DRAFT_RESET' }
  | { type: 'RESUME_DRAFT'; draft: Draft }
  | { type: 'OPEN_DRAFTS_MODAL' }
  | { type: 'CLOSE_DRAFTS_MODAL' }
  | { type: 'SET_DRAFTS_LIST'; items: Draft[] }
  | { type: 'SET_DRAFTS_LOADING'; loading: boolean }
  | { type: 'REMOVE_DRAFT_FROM_LIST'; draftId: string }
  | { type: 'SET_SEARCH_QUERY'; query: string }
  | { type: 'SET_SEARCH_RESULTS'; results: SearchResult[] }
  | { type: 'SET_SEARCH_LOADING'; loading: boolean }
  | { type: 'SET_SEARCH_OPEN'; open: boolean }
  | { type: 'OPEN_SEARCH_RESULTS'; query: string; fromScrollTop: number }
  | { type: 'SET_SEARCH_RESULTS_SECTION'; section: SearchState['resultsSection']; fromScrollTop: number }
  | { type: 'SET_POSTS'; posts: FeedPost[]; hasMore: boolean }
  | { type: 'SET_PROFILE_TAB'; tab: string }
  | {
      type: 'UPDATE_PROFILE'; id: string; displayName: string; bio: string; socialLinks: SocialLink[];
      avatarUrl: string | null; bannerUrl: string | null; joinedAt: string | null; postKarma: number;
      commentKarma: number; themePreference: 'light' | 'dark' | null;
    }
  | { type: 'SET_THEME_PREFERENCE'; themePreference: 'light' | 'dark' | null }
  | { type: 'SET_NOTIFICATION_PREFS'; prefs: NotificationPrefs }
  | { type: 'SET_ROLE'; role: UserRole }
  | { type: 'SET_PROFILE_ACTIVITY'; items: ActivityItemView[]; total: number; page: number }
  | { type: 'APPEND_PROFILE_ACTIVITY'; items: ActivityItemView[]; total: number; page: number }
  | { type: 'SET_PROFILE_ACTIVITY_LOADING'; loading: boolean }
  | { type: 'SET_PROFILE_SORT'; sort: ProfileActivitySort }
  | { type: 'SET_PROFILE_CONTENT_TYPE'; contentType: ProfileActivityContentType }
  // Opens someone else's profile — resets viewedProfile to a fresh (empty)
  // record for that userId; the profile-init/activity effects (keyed on
  // viewedProfile.userId) then fill it in, same "dispatch empty, effect
  // fills it" pattern OPEN_THREAD already uses for state.thread.
  | { type: 'OPEN_USER_PROFILE'; userId: string; fromScrollTop: number }
  | {
      type: 'SET_VIEWED_PROFILE_DATA'; displayName: string; bio: string; socialLinks: SocialLink[];
      avatarUrl: string | null; bannerUrl: string | null; joinedAt: string | null;
      postKarma: number; commentKarma: number;
    }
  | { type: 'SET_VIEWED_PROFILE_ACTIVITY'; items: ActivityItemView[]; total: number; page: number }
  | { type: 'APPEND_VIEWED_PROFILE_ACTIVITY'; items: ActivityItemView[]; total: number; page: number }
  | { type: 'SET_VIEWED_PROFILE_ACTIVITY_LOADING'; loading: boolean }
  | { type: 'SET_VIEWED_PROFILE_TAB'; tab: string }
  | { type: 'SET_VIEWED_PROFILE_SORT'; sort: ProfileActivitySort }
  | { type: 'SET_VIEWED_PROFILE_CONTENT_TYPE'; contentType: ProfileActivityContentType }
  | { type: 'OPEN_ASK'; query: string; fromScrollTop: number }
  | { type: 'ASST_SUMMARIZING' }
  | { type: 'ASST_SUMMARY_POINT'; point: string }
  | { type: 'ASST_SUMMARY_DONE'; note: string }
  | { type: 'ASST_SUMMARY'; points: string[]; note: string }
  | { type: 'ASST_SUGGEST_CHUNK'; text: string }
  | { type: 'ASST_SUGGEST'; text: string }
  | { type: 'ASST_SURFACING' }
  | { type: 'ASST_RELATED'; threads: SimilarThread[] };

// ─── Reducer helpers ─────────────────────────────────────────────────────────

function mapComment(
  list: CommentNodeData[],
  id: string,
  fn: (c: CommentNodeData) => CommentNodeData,
): CommentNodeData[] {
  return list.map(c => {
    const next = c.id === id ? fn({ ...c }) : { ...c };
    if (next.replies.length > 0) next.replies = mapComment(next.replies, id, fn);
    return next;
  });
}

// Removing a comment can remove it from anywhere in the tree, not just the
// top level — filters out the matching id at every depth, recursing into
// whatever replies are left (mirrors mapComment's recursion shape above).
function removeComment(list: CommentNodeData[], id: string): CommentNodeData[] {
  return list
    .filter(c => c.id !== id)
    .map(c => ({ ...c, replies: removeComment(c.replies, id) }));
}

// Only one comment per thread can be the accepted answer, so setting one
// requires clearing the flag everywhere else in the same pass rather than
// just flipping the target comment (see mapComment above, which only
// touches a single id).
function setAcceptedInTree(list: CommentNodeData[], acceptedId: string | null): CommentNodeData[] {
  return list.map(c => ({
    ...c,
    isAcceptedAnswer: c.id === acceptedId,
    replies: setAcceptedInTree(c.replies, acceptedId),
  }));
}

// Profile activity items live in a separate array from the main feed
// (state.profile.activityItems vs. state.posts) — a thread can appear in
// both at once (e.g. your own post, shown in both the feed and your
// Profile's Posts tab). Voting/saving needs to keep both in sync rather
// than only updating whichever array happened to be the lookup source.
function mapActivityThread(
  items: ActivityItemView[],
  threadId: string,
  fn: (t: FeedPost) => FeedPost,
): ActivityItemView[] {
  return items.map(item => item.kind === 'thread' && item.thread.id === threadId
    ? { ...item, thread: fn(item.thread) }
    : item);
}

// Same threadId-keyed matching as mapActivityThread above, but for removal
// (deleting a post) rather than an in-place field update.
function removeActivityThread(items: ActivityItemView[], threadId: string): ActivityItemView[] {
  return items.filter(item => !(item.kind === 'thread' && item.thread.id === threadId));
}

// Recursively inserts a new reply into the tree at parentId, or prepends it
// to the top level when parentId is null.
function insertReply(list: CommentNodeData[], parentId: string | null, node: CommentNodeData): CommentNodeData[] {
  if (parentId === null) return [node, ...list];
  return list.map(c => c.id === parentId
    ? { ...c, replies: [node, ...c.replies] }
    : { ...c, replies: insertReply(c.replies, parentId, node) });
}

function hasComment(list: CommentNodeData[], id: string): boolean {
  return list.some(c => c.id === id || hasComment(c.replies, id));
}

function patchAuthor(list: CommentNodeData[], userId: string, name: string, avatarUrl: string | null): CommentNodeData[] {
  return list.map(c => ({
    ...c,
    ...(c.authorId === userId ? { author: name, authorAvatarUrl: avatarUrl } : {}),
    replies: patchAuthor(c.replies, userId, name, avatarUrl),
  }));
}

// Applies a pushed event. Only shared data is touched: the viewer's own vote
// and saved state are never overwritten.
function applyLiveMessage(state: State, message: WSMessage): State {
  switch (message.type) {
    case 'comment.created': {
      const c = message.payload;
      if (c.threadId !== state.thread.activePostId || hasComment(state.comments, c.id)) return state;
      return { ...state, comments: insertReply(state.comments, c.parentCommentId, commentToNode(c)) };
    }
    case 'comment.updated':
      return { ...state, comments: mapComment(state.comments, message.payload.id, c => ({ ...c, body: message.payload.body })) };
    case 'comment.deleted':
      return { ...state, comments: removeComment(state.comments, message.payload.commentId) };
    case 'vote.updated': {
      const { targetType, targetId, voteCounts } = message.payload;
      if (targetType === 'comment') {
        return { ...state, comments: mapComment(state.comments, targetId, c => ({ ...c, voteCounts, votes: netVotes(voteCounts) })) };
      }
      const apply = (p: FeedPost): FeedPost => ({ ...p, voteCounts, votes: netVotes(voteCounts) });
      return {
        ...state,
        posts: state.posts.map(p => (p.id === targetId ? apply(p) : p)),
        profile: { ...state.profile, activityItems: mapActivityThread(state.profile.activityItems, targetId, apply) },
      };
    }
    case 'thread.created': {
      const listsNewest = state.feed.sort === 'New' && state.feed.tagName === null;
      if (!listsNewest || state.posts.some(p => p.id === message.payload.id)) return state;
      return { ...state, posts: [threadToFeedPost(message.payload), ...state.posts] };
    }
    case 'thread.updated':
      return {
        ...state,
        posts: state.posts.map(p => (p.id === message.payload.id
          ? { ...p, title: message.payload.title, body: message.payload.body }
          : p)),
      };
    case 'thread.deleted':
      return {
        ...state,
        posts: state.posts.filter(p => p.id !== message.payload.threadId),
        profile: { ...state.profile, activityItems: removeActivityThread(state.profile.activityItems, message.payload.threadId) },
      };
    case 'thread.stats':
      return {
        ...state,
        posts: state.posts.map(p => (p.id === message.payload.threadId ? { ...p, commentCount: message.payload.commentCount } : p)),
      };
    case 'user.updated': {
      const { userId, displayName, avatarUrl } = message.payload;
      return {
        ...state,
        posts: state.posts.map(p => (p.authorId === userId ? { ...p, author: displayName, authorAvatarUrl: avatarUrl } : p)),
        comments: patchAuthor(state.comments, userId, displayName, avatarUrl),
        profile: state.profile.id === userId ? { ...state.profile, displayName, avatarUrl } : state.profile,
      };
    }
    default:
      return state;
  }
}

function nextVote(current: VoteDir, clicked: VoteDir): VoteDir {
  return current === clicked ? 0 : clicked;
}

// Adjusts up/down counts for a vote transition (old -> new) — the web
// equivalent of packages/sdk-react-native/src/lib/vote.ts's applyVote, so
// both platforms compute the same optimistic swing.
function applyVoteDelta(vc: VoteCounts, oldDir: VoteDir, newDir: VoteDir): VoteCounts {
  return {
    up: vc.up - (oldDir === 1 ? 1 : 0) + (newDir === 1 ? 1 : 0),
    down: vc.down - (oldDir === -1 ? 1 : 0) + (newDir === -1 ? 1 : 0),
  };
}

function netVotes(v?: VoteCounts): number {
  return (v?.up ?? 0) - (v?.down ?? 0);
}

// A comment needs both a close up/down split AND real volume to rank as
// controversial — a 1-up/1-down comment is technically "perfectly split"
// but meaningless next to a 50-up/50-down one.
function controversyScore(v?: VoteCounts): number {
  const up = v?.up ?? 0;
  const down = v?.down ?? 0;
  const total = up + down;
  if (total === 0) return -Infinity;
  const balance = 1 - Math.abs(up - down) / total;
  return balance * Math.log(total + 1);
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

// Backend Thread -> frontend FeedPost. Composes the shared threadToFeedRow for
// the common fields and layers on the web-only extras (full image list + video
// for the carousel/lightbox, gradient placeholder, domain, net-votes count).
function threadToFeedPost(thread: Thread): FeedPost {
  const imageUrls = (thread.attachments ?? [])
    .filter(a => a.mimeType.startsWith('image/'))
    .map(a => a.downloadUrl);
  const videoUrl = (thread.attachments ?? []).find(a => a.mimeType.startsWith('video/'))?.downloadUrl ?? null;
  const core = threadToFeedRow(thread);
  return {
    ...core,
    thumbGradient: 'linear-gradient(135deg,#3f7ee2,#7b5cff)',
    imageUrls,
    videoUrl,
    domain: null,
    votes: netVotes(core.voteCounts),
  };
}

// The wire shape (ProfileActivityItem, from @forumkit/types) carries a raw
// backend Thread for its 'thread' variant — PostCard needs a FeedPost, so
// this is the frontend-side view converted once right after fetching,
// reusing the same threadToFeedPost mapper the main feed already uses.
export type ActivityItemView =
  | { kind: 'thread'; thread: FeedPost }
  | { kind: 'comment'; comment: Comment; threadId: string; threadTitle: string; replyingTo?: { author: string; snippet: string } | undefined };

function toActivityItemView(item: ProfileActivityItem): ActivityItemView {
  return item.kind === 'thread'
    ? { kind: 'thread', thread: threadToFeedPost(item.thread) }
    : { kind: 'comment', comment: item.comment, threadId: item.threadId, threadTitle: item.threadTitle, replyingTo: item.replyingTo };
}

// Backend Thread -> a right-rail RailItem (Latest/Featured cards). Real
// image only (first image attachment) — never a decorative placeholder;
// right-rail.tsx omits the thumbnail entirely when imageUrl is null.
function threadToRailItem(thread: Thread): RailItem {
  const voteCounts = thread.voteCounts ?? { up: 0, down: 0 };
  const firstImage = (thread.attachments ?? []).find(a => a.mimeType.startsWith('image/'));
  return {
    id: thread.id,
    title: thread.title,
    authorId: thread.authorId,
    author: thread.authorDisplayName ?? 'Member',
    authorAvatarUrl: thread.authorAvatarUrl ?? null,
    time: fmtRelativeTime(thread.createdAt),
    votes: netVotes(voteCounts),
    voteCounts,
    commentCount: thread.commentCount ?? 0,
    thumbGradient: 'linear-gradient(135deg,#3f7ee2,#7b5cff)',
    imageUrl: firstImage?.downloadUrl ?? null,
  };
}

// pgvector-similarity result -> a right-rail RailItem (Similar Posts card).
function relatedToRailItem(t: RelatedThreadForRail): RailItem {
  return {
    id: t.id,
    title: t.title,
    authorId: t.authorId,
    author: t.authorDisplayName ?? 'Member',
    authorAvatarUrl: t.authorAvatarUrl,
    time: fmtRelativeTime(t.createdAt),
    votes: netVotes(t.voteCounts),
    voteCounts: t.voteCounts,
    commentCount: t.commentCount,
    thumbGradient: 'linear-gradient(135deg,#3f7ee2,#7b5cff)',
    imageUrl: t.imageUrl,
  };
}

// commentsToCommentTree now lives in @forumkit/shared (imported above) —
// flat Comment[] -> nested CommentNodeData tree by parentCommentId.

// Threads-per-page for the main feed list (both the initial fetch and each
// "load more" page). Reddit's own default Top window when first selected.
const FEED_PAGE_SIZE = 20;
const DEFAULT_TOP_WINDOW: TopWindow = 'day';

const FEED_SORT_TO_QUERY: Record<FeedSort, NonNullable<ListThreadsParams['sort']>> = {
  Best: 'best', Hot: 'hot', New: 'new', Top: 'top', Rising: 'rising',
};

const PROFILE_ACTIVITY_PAGE_SIZE = 20;

// Maps profile-tabs.tsx's display labels to the backend's lowercase scope
// enum — 'Posts' means "threads I authored" here, matching the tab's own
// label and the rest of this page's "Post" = thread convention (Create
// Post, Post Karma), not the backend's Comment entity.
const PROFILE_TAB_TO_SCOPE: Record<string, ProfileActivityScope | undefined> = {
  Overview: 'overview', Posts: 'posts', Comments: 'comments',
  Saved: 'saved', Upvoted: 'upvoted', Downvoted: 'downvoted',
};

// ─── Initial state ───────────────────────────────────────────────────────────

const initialState: State = {
  view: 'feed',
  posts: [], // populated from GET /forums/:forumId/threads once the session is ready
  comments: [], // populated per-thread from GET /forums/:forumId/threads/:threadId on open
  sidebar: { pinned: false },
  accountMenu: { open: false },
  feed: {
    view: 'compact', sort: 'Best', scope: 'home', tagName: null, topWindow: DEFAULT_TOP_WINDOW,
    page: 1, hasMore: false, loading: false, loadingMore: false,
    openPostMenuId: null, sortMenuOpen: false, viewMenuOpen: false, topWindowMenuOpen: false,
  },
  rail: { latest: [], similar: [], featured: [] },
  forumConfig: null,
  thread: {
    activePostId: null, commentSort: 'Best', collapsed: {}, commentInput: '',
  },
  composer: {
    open: false, activeTab: 'text', title: '', tags: '', body: '', linkUrl: '',
    attachments: [], inlineAttachmentIds: [], genTitle: false, genTags: false, submitting: false, error: null,
    draftId: null, savingDraft: false,
  },
  asst: { summarizing: false, summary: null, suggested: false, suggestedText: null, surfacing: false, related: null },
  profile: {
    activeTab: 'Overview', id: null, displayName: '', bio: '', socialLinks: [], avatarUrl: null, bannerUrl: null,
    joinedAt: null, postKarma: 0, commentKarma: 0, themePreference: null,
    notificationPrefs: { commentReply: true, share: true, vote: true, moderationReport: true },
    role: 'member',
    activityItems: [], activityTotal: 0, activityPage: 1, activityLoading: false,
    activitySort: 'new', activityContentType: 'all',
  },
  viewedProfile: null,
  settings: { open: false },
  draftsModal: { open: false, items: [], loading: false, highlightedDraftId: null },
  ask: { query: '' },
  search: { query: '', results: [], loading: false, open: false, resultsQuery: '', resultsSection: 'all' },
  notifications: { unreadCount: 0 },
  shareModal: { open: false, threadId: null },
  reportModal: { open: false, target: null },
  notificationSettingsModal: { open: false },
  history: [],
  pendingScrollTop: null,
};

// Snapshots "where we are right now" into a NavEntry just before a
// navigating action switches to a new page — used by every nav-triggering
// reducer case below (OPEN_THREAD, OPEN_USER_PROFILE, etc.) so GO_BACK has
// something to restore. scrollTop comes from the caller (a ref outside
// React state, since scroll position isn't itself part of the reducer's
// state) rather than from `state`.
function buildNavEntry(state: State, scrollTop: number): NavEntry {
  return {
    view: state.view,
    threadId: state.thread.activePostId,
    viewedUserId: state.viewedProfile?.userId ?? null,
    searchQuery: state.search.resultsQuery,
    searchSection: state.search.resultsSection,
    scrollTop,
  };
}

// ─── Reducer ─────────────────────────────────────────────────────────────────

function reducer(state: State, action: Action): State {
  switch (action.type) {
    // Resets viewedProfile on every generic navigation — the only way
    // viewedProfile gets set is OPEN_USER_PROFILE below, so any other
    // SET_VIEW (including "go to my own profile" from the account menu)
    // means we're not looking at someone else's anymore.
    case 'SET_VIEW':
      return {
        ...state,
        view: action.view,
        accountMenu: { open: false },
        viewedProfile: null,
        // Skip the push if this isn't actually going anywhere (e.g. hitting
        // "home" while already on the feed) — nothing to come back to.
        history: action.view === state.view ? state.history : [...state.history, buildNavEntry(state, action.fromScrollTop)],
      };
    case 'OPEN_THREAD':
      return {
        ...state,
        view: 'thread',
        accountMenu: { open: false },
        thread: { ...state.thread, activePostId: action.postId, commentInput: '' },
        asst: { summarizing: false, summary: null, suggested: false, suggestedText: null, surfacing: false, related: null },
        history: state.view === 'thread' && state.thread.activePostId === action.postId
          ? state.history
          : [...state.history, buildNavEntry(state, action.fromScrollTop)],
      };
    // Pops the most recent nav entry and restores that page's identity
    // (which thread/profile/search query it was showing) plus a one-shot
    // pendingScrollTop that Shell applies then clears. Everything else
    // about that page (feed sort, profile tab, loaded items, etc.) was
    // never cleared in the first place, so it's already exactly as it was.
    case 'GO_BACK': {
      if (state.history.length === 0) return state;
      const entry = state.history[state.history.length - 1]!;
      const nextViewedProfile = entry.view !== 'profile'
        ? null
        : entry.viewedUserId
          ? {
              userId: entry.viewedUserId, activeTab: 'Overview', displayName: '', bio: '', socialLinks: [],
              avatarUrl: null, bannerUrl: null, joinedAt: null, postKarma: 0, commentKarma: 0,
              activityItems: [], activityTotal: 0, activityPage: 1, activityLoading: false,
              activitySort: 'new' as const, activityContentType: 'all' as const,
            }
          : null;
      return {
        ...state,
        history: state.history.slice(0, -1),
        view: entry.view,
        accountMenu: { open: false },
        thread: entry.view === 'thread' && entry.threadId
          ? { ...state.thread, activePostId: entry.threadId }
          : state.thread,
        viewedProfile: nextViewedProfile,
        search: entry.view === 'search'
          ? { ...state.search, resultsQuery: entry.searchQuery, resultsSection: entry.searchSection }
          : state.search,
        pendingScrollTop: entry.scrollTop,
      };
    }
    case 'CLEAR_PENDING_SCROLL':
      return { ...state, pendingScrollTop: null };
    case 'TOGGLE_SIDEBAR_PIN':
      return { ...state, sidebar: { pinned: !state.sidebar.pinned } };
    case 'SET_ACCOUNT_MENU':
      return { ...state, accountMenu: { open: action.open } };
    case 'SET_FEED_VIEW':
      return { ...state, feed: { ...state.feed, view: action.view, viewMenuOpen: false } };
    case 'SET_FEED_SORT':
      return { ...state, feed: { ...state.feed, sort: action.sort, sortMenuOpen: false } };
    case 'SET_FEED_SCOPE': {
      // Popular/News/Home are just parameterisations of the feed: Popular
      // forces Hot (Reddit's own convention for its Popular tab), News
      // filters to the forum's configured tag (falling back to "news"),
      // Home resets to the default sort with no filter. A manual sort-dropdown
      // change afterwards only touches `sort`, not `scope`/`tagName` — so
      // picking "Top" while on News keeps the News tag filter.
      const tagName = action.scope === 'news' ? (state.forumConfig?.newsTagName ?? 'news') : null;
      const sort =
        action.scope === 'popular' ? 'Hot' :
        action.scope === 'home' ? 'Best' :
        state.feed.sort;
      return { ...state, view: 'feed', feed: { ...state.feed, scope: action.scope, tagName, sort } };
    }
    case 'SET_TOP_WINDOW':
      return { ...state, feed: { ...state.feed, topWindow: action.window } };
    case 'SET_FEED_LOADING':
      return { ...state, feed: { ...state.feed, loading: action.loading } };
    case 'SET_LOADING_MORE':
      return { ...state, feed: { ...state.feed, loadingMore: action.loading } };
    case 'APPEND_POSTS':
      return {
        ...state,
        posts: [...state.posts, ...action.posts],
        feed: { ...state.feed, page: state.feed.page + 1, hasMore: action.hasMore, loadingMore: false },
      };
    case 'SET_LATEST_RAIL':
      return { ...state, rail: { ...state.rail, latest: action.items } };
    case 'SET_SIMILAR_RAIL':
      return { ...state, rail: { ...state.rail, similar: action.items } };
    case 'SET_FEATURED_RAIL':
      return { ...state, rail: { ...state.rail, featured: action.items } };
    case 'SET_FORUM_CONFIG':
      return { ...state, forumConfig: action.config };
    case 'SET_UNREAD_COUNT':
      return { ...state, notifications: { unreadCount: action.count } };
    case 'OPEN_SHARE_MODAL':
      return { ...state, shareModal: { open: true, threadId: action.threadId } };
    case 'CLOSE_SHARE_MODAL':
      return { ...state, shareModal: { open: false, threadId: null } };
    case 'OPEN_REPORT_MODAL':
      return { ...state, reportModal: { open: true, target: action.target } };
    case 'CLOSE_REPORT_MODAL':
      return { ...state, reportModal: { open: false, target: null } };
    case 'OPEN_NOTIFICATION_SETTINGS_MODAL':
      return { ...state, notificationSettingsModal: { open: true } };
    case 'CLOSE_NOTIFICATION_SETTINGS_MODAL':
      return { ...state, notificationSettingsModal: { open: false } };
    case 'TOGGLE_SORT_MENU':
      return { ...state, feed: { ...state.feed, sortMenuOpen: !state.feed.sortMenuOpen, viewMenuOpen: false, topWindowMenuOpen: false } };
    case 'TOGGLE_VIEW_MENU':
      return { ...state, feed: { ...state.feed, viewMenuOpen: !state.feed.viewMenuOpen, sortMenuOpen: false, topWindowMenuOpen: false } };
    case 'TOGGLE_TOP_WINDOW_MENU':
      return { ...state, feed: { ...state.feed, topWindowMenuOpen: !state.feed.topWindowMenuOpen, sortMenuOpen: false, viewMenuOpen: false } };
    case 'CLOSE_FEED_MENUS':
      return { ...state, feed: { ...state.feed, sortMenuOpen: false, viewMenuOpen: false, topWindowMenuOpen: false, openPostMenuId: null } };
    case 'SET_POST_MENU':
      return { ...state, feed: { ...state.feed, openPostMenuId: action.postId } };
    case 'SET_POST_SAVED':
      return {
        ...state,
        posts: state.posts.map(p => p.id === action.postId ? { ...p, saved: action.saved } : p),
        profile: {
          ...state.profile,
          activityItems: mapActivityThread(state.profile.activityItems, action.postId, t => ({ ...t, saved: action.saved })),
        },
      };
    case 'SET_COMMENT_SAVED':
      return {
        ...state,
        comments: mapComment(state.comments, action.commentId, c => ({ ...c, isSaved: action.saved })),
      };
    case 'SET_ACCEPTED_ANSWER':
      return {
        ...state,
        comments: setAcceptedInTree(state.comments, action.commentId),
      };
    case 'POST_DELETED':
      return {
        ...state,
        posts: state.posts.filter(p => p.id !== action.postId),
        profile: {
          ...state.profile,
          activityItems: removeActivityThread(state.profile.activityItems, action.postId),
        },
      };
    case 'COMMENT_DELETED':
      return {
        ...state,
        comments: removeComment(state.comments, action.commentId),
      };
    case 'LIVE_MESSAGE':
      return applyLiveMessage(state, action.message);
    case 'SET_POST_VOTE':
      return {
        ...state,
        posts: state.posts.map(p => p.id === action.postId
          ? { ...p, voteCounts: action.voteCounts, myVote: action.myVote, votes: netVotes(action.voteCounts) }
          : p),
        profile: {
          ...state.profile,
          activityItems: mapActivityThread(state.profile.activityItems, action.postId, t => (
            { ...t, voteCounts: action.voteCounts, myVote: action.myVote, votes: netVotes(action.voteCounts) }
          )),
        },
      };
    case 'SET_COMMENT_VOTE':
      return {
        ...state,
        comments: mapComment(state.comments, action.commentId, c => ({
          ...c, voteCounts: action.voteCounts, myVote: action.myVote, votes: netVotes(action.voteCounts),
        })),
      };
    case 'SET_COMMENT_SORT':
      return { ...state, thread: { ...state.thread, commentSort: action.sort } };
    case 'TOGGLE_COMMENT_COLLAPSED':
      return {
        ...state,
        thread: {
          ...state.thread,
          collapsed: { ...state.thread.collapsed, [action.commentId]: !state.thread.collapsed[action.commentId] },
        },
      };
    case 'SET_COMMENT_INPUT':
      return { ...state, thread: { ...state.thread, commentInput: action.value } };
    case 'THREAD_LOADED': {
      const exists = state.posts.some(p => p.id === action.post.id);
      return {
        ...state,
        posts: exists
          ? state.posts.map(p => p.id === action.post.id ? action.post : p)
          : [action.post, ...state.posts],
        comments: action.comments,
      };
    }
    case 'REPLY_SUBMITTED':
      // The live event for our own comment can land first.
      if (hasComment(state.comments, action.comment.id)) return state;
      return { ...state, comments: insertReply(state.comments, action.parentId, action.comment) };
    case 'COMMENT_EDITED':
      return { ...state, comments: mapComment(state.comments, action.commentId, c => ({ ...c, body: action.body })) };
    case 'POST_EDITED':
      return {
        ...state,
        posts: state.posts.map(p => p.id === action.postId
          ? { ...p, title: action.title, body: action.body }
          : p),
      };
    case 'OPEN_COMPOSER':
      return {
        ...state,
        view: 'compose',
        sidebar: { pinned: true },
        composer: {
          open: true, activeTab: 'text', title: '', tags: '', body: '', linkUrl: '',
          attachments: [], inlineAttachmentIds: [], genTitle: false, genTags: false,
          submitting: false, error: null, draftId: null, savingDraft: false,
        },
        history: state.view === 'compose' ? state.history : [...state.history, buildNavEntry(state, action.fromScrollTop)],
      };
    case 'CLOSE_COMPOSER':
      return { ...state, view: 'feed', composer: { ...state.composer, open: false } };
    case 'OPEN_SETTINGS':
      return { ...state, settings: { open: true } };
    case 'CLOSE_SETTINGS':
      return { ...state, settings: { open: false } };
    case 'SET_COMPOSER_TAB':
      return { ...state, composer: { ...state.composer, activeTab: action.tab } };
    case 'SET_COMPOSER_FIELD':
      return { ...state, composer: { ...state.composer, [action.field]: action.value } };
    case 'SET_COMPOSER_GEN':
      return { ...state, composer: { ...state.composer, [action.field]: action.value } };
    case 'ADD_FILE':
      return { ...state, composer: { ...state.composer, attachments: [...state.composer.attachments, action.file] } };
    case 'ADD_INLINE_ATTACHMENT':
      return {
        ...state,
        composer: { ...state.composer, inlineAttachmentIds: [...state.composer.inlineAttachmentIds, action.attachmentId] },
      };
    case 'UPDATE_FILE_URL':
      return {
        ...state,
        composer: {
          ...state.composer,
          attachments: state.composer.attachments.map(a => a.id === action.id ? { ...a, url: action.url } : a),
        },
      };
    case 'UPDATE_ATTACHMENT_META':
      return {
        ...state,
        composer: {
          ...state.composer,
          attachments: state.composer.attachments.map(a =>
            a.id === action.id ? { ...a, caption: action.caption, attachmentUrl: action.attachmentUrl } : a
          ),
        },
      };
    case 'SET_ATTACHMENT_UPLOAD':
      return {
        ...state,
        composer: {
          ...state.composer,
          attachments: state.composer.attachments.map(a =>
            a.id === action.id
              ? {
                  ...a,
                  uploadStatus: action.status,
                  attachmentId: action.attachmentId ?? a.attachmentId,
                  attachmentUrl: action.attachmentUrl ?? a.attachmentUrl,
                }
              : a
          ),
        },
      };
    case 'REMOVE_FILE':
      return {
        ...state,
        composer: { ...state.composer, attachments: state.composer.attachments.filter(a => a.id !== action.id) },
      };
    case 'SUBMIT_COMPOSER_START':
      return { ...state, composer: { ...state.composer, submitting: true, error: null } };
    case 'SUBMIT_COMPOSER_SUCCESS':
      return {
        ...state,
        view: 'feed',
        posts: state.posts.some(p => p.id === action.post.id) ? state.posts : [action.post, ...state.posts],
        composer: { ...state.composer, open: false, submitting: false, error: null },
      };
    case 'SUBMIT_COMPOSER_ERROR':
      return { ...state, composer: { ...state.composer, submitting: false, error: action.message } };
    case 'SAVE_DRAFT_START':
      return { ...state, composer: { ...state.composer, savingDraft: true, error: null } };
    case 'SAVE_DRAFT_SUCCESS':
      if (action.silent) {
        return { ...state, composer: { ...state.composer, savingDraft: false, draftId: action.draftId } };
      }
      return {
        ...state,
        view: 'feed',
        composer: { ...state.composer, open: false, savingDraft: false, draftId: action.draftId },
        draftsModal: { ...state.draftsModal, open: true, highlightedDraftId: action.draftId },
      };
    case 'SAVE_DRAFT_ERROR':
      return { ...state, composer: { ...state.composer, savingDraft: false, error: action.message } };
    case 'SAVE_DRAFT_RESET':
      return { ...state, composer: { ...state.composer, savingDraft: false } };
    case 'RESUME_DRAFT': {
      const content = action.draft.content;
      return {
        ...state,
        view: 'compose',
        sidebar: { pinned: true },
        draftsModal: { ...state.draftsModal, open: false, highlightedDraftId: null },
        composer: {
          open: true,
          activeTab: content.activeTab,
          title: action.draft.title,
          tags: content.tags,
          body: content.body,
          linkUrl: content.linkUrl,
          attachments: content.attachments.map((a) => ({
            id: nextFileId(),
            name: a.name,
            kind: a.kind,
            sizeLabel: a.sizeLabel,
            url: a.attachmentUrl,
            caption: a.caption,
            attachmentUrl: a.attachmentUrl,
            attachmentId: a.attachmentId,
            uploadStatus: 'uploaded' as const,
          })),
          inlineAttachmentIds: [],
          genTitle: false, genTags: false, submitting: false, error: null,
          draftId: action.draft.id, savingDraft: false,
        },
      };
    }
    case 'OPEN_DRAFTS_MODAL':
      return { ...state, draftsModal: { ...state.draftsModal, open: true } };
    case 'CLOSE_DRAFTS_MODAL':
      return { ...state, draftsModal: { ...state.draftsModal, open: false, highlightedDraftId: null } };
    case 'SET_DRAFTS_LIST':
      return { ...state, draftsModal: { ...state.draftsModal, items: action.items } };
    case 'SET_DRAFTS_LOADING':
      return { ...state, draftsModal: { ...state.draftsModal, loading: action.loading } };
    case 'REMOVE_DRAFT_FROM_LIST':
      return {
        ...state,
        draftsModal: { ...state.draftsModal, items: state.draftsModal.items.filter((d) => d.id !== action.draftId) },
      };
    case 'SET_SEARCH_QUERY':
      return { ...state, search: { ...state.search, query: action.query } };
    case 'SET_SEARCH_RESULTS':
      return { ...state, search: { ...state.search, results: action.results } };
    case 'SET_SEARCH_LOADING':
      return { ...state, search: { ...state.search, loading: action.loading } };
    case 'SET_SEARCH_OPEN':
      return { ...state, search: { ...state.search, open: action.open } };
    // "See more results" / pressing Enter — seeds the SearchResults page
    // with the current query and always starts it on the 'all' (sectioned)
    // view, closing the dropdown since we're navigating away from it.
    case 'OPEN_SEARCH_RESULTS':
      return {
        ...state,
        view: 'search',
        search: { ...state.search, open: false, resultsQuery: action.query, resultsSection: 'all' },
        history: [...state.history, buildNavEntry(state, action.fromScrollTop)],
      };
    case 'OPEN_ASK':
      return {
        ...state,
        view: 'ask',
        ask: { query: action.query },
        search: { ...state.search, open: false },
        history: [...state.history, buildNavEntry(state, action.fromScrollTop)],
        pendingScrollTop: 0,
      };
    // "Show all →" on a section, or GO_BACK returning into one — pushes
    // history too so the back button can step from a drilled-into section
    // back to the 'all' preview instead of leaving the results page.
    case 'SET_SEARCH_RESULTS_SECTION':
      return {
        ...state,
        search: { ...state.search, resultsSection: action.section },
        history: action.section === state.search.resultsSection
          ? state.history
          : [...state.history, buildNavEntry(state, action.fromScrollTop)],
      };
    case 'SET_POSTS':
      // Always the "sort/scope/filter changed" path (or the very first
      // load) — resets pagination to page 1 since it's a full replace, not
      // an append (see APPEND_POSTS for the "load more" case).
      return { ...state, posts: action.posts, feed: { ...state.feed, page: 1, hasMore: action.hasMore } };
    case 'SET_PROFILE_TAB':
      // Keeps the previous tab's items on screen (rather than blanking to
      // empty) until the new tab's fetch resolves and SET_PROFILE_ACTIVITY
      // replaces them — clearing immediately caused the page to visibly
      // shrink then grow back on every tab switch.
      return {
        ...state,
        profile: { ...state.profile, activeTab: action.tab, activityPage: 1 },
      };
    case 'UPDATE_PROFILE':
      return {
        ...state,
        profile: {
          ...state.profile, id: action.id, displayName: action.displayName, bio: action.bio,
          socialLinks: action.socialLinks, avatarUrl: action.avatarUrl, bannerUrl: action.bannerUrl,
          joinedAt: action.joinedAt, postKarma: action.postKarma, commentKarma: action.commentKarma,
          themePreference: action.themePreference,
        },
      };
    case 'SET_THEME_PREFERENCE':
      return { ...state, profile: { ...state.profile, themePreference: action.themePreference } };
    case 'SET_NOTIFICATION_PREFS':
      return { ...state, profile: { ...state.profile, notificationPrefs: action.prefs } };
    case 'SET_ROLE':
      return { ...state, profile: { ...state.profile, role: action.role } };
    case 'SET_PROFILE_ACTIVITY':
      return {
        ...state,
        profile: { ...state.profile, activityItems: action.items, activityTotal: action.total, activityPage: action.page },
      };
    case 'APPEND_PROFILE_ACTIVITY':
      return {
        ...state,
        profile: {
          ...state.profile,
          activityItems: [...state.profile.activityItems, ...action.items],
          activityTotal: action.total,
          activityPage: action.page,
        },
      };
    case 'SET_PROFILE_ACTIVITY_LOADING':
      return { ...state, profile: { ...state.profile, activityLoading: action.loading } };
    case 'SET_PROFILE_SORT':
      return { ...state, profile: { ...state.profile, activitySort: action.sort, activityPage: 1 } };
    case 'SET_PROFILE_CONTENT_TYPE':
      return {
        ...state,
        profile: { ...state.profile, activityContentType: action.contentType, activityPage: 1 },
      };
    case 'OPEN_USER_PROFILE':
      return {
        ...state,
        view: 'profile',
        accountMenu: { open: false },
        viewedProfile: {
          userId: action.userId, activeTab: 'Overview', displayName: '', bio: '', socialLinks: [],
          avatarUrl: null, bannerUrl: null, joinedAt: null, postKarma: 0, commentKarma: 0,
          activityItems: [], activityTotal: 0, activityPage: 1, activityLoading: false,
          activitySort: 'new', activityContentType: 'all',
        },
        history: state.view === 'profile' && state.viewedProfile?.userId === action.userId
          ? state.history
          : [...state.history, buildNavEntry(state, action.fromScrollTop)],
      };
    case 'SET_VIEWED_PROFILE_DATA':
      // No-op if viewedProfile got cleared (e.g. the user navigated away)
      // before this fetch resolved — nothing to write the data into.
      if (!state.viewedProfile) return state;
      return {
        ...state,
        viewedProfile: {
          ...state.viewedProfile, displayName: action.displayName, bio: action.bio,
          socialLinks: action.socialLinks, avatarUrl: action.avatarUrl, bannerUrl: action.bannerUrl,
          joinedAt: action.joinedAt, postKarma: action.postKarma, commentKarma: action.commentKarma,
        },
      };
    case 'SET_VIEWED_PROFILE_ACTIVITY':
      if (!state.viewedProfile) return state;
      return {
        ...state,
        viewedProfile: {
          ...state.viewedProfile, activityItems: action.items, activityTotal: action.total, activityPage: action.page,
        },
      };
    case 'APPEND_VIEWED_PROFILE_ACTIVITY':
      if (!state.viewedProfile) return state;
      return {
        ...state,
        viewedProfile: {
          ...state.viewedProfile,
          activityItems: [...state.viewedProfile.activityItems, ...action.items],
          activityTotal: action.total,
          activityPage: action.page,
        },
      };
    case 'SET_VIEWED_PROFILE_ACTIVITY_LOADING':
      if (!state.viewedProfile) return state;
      return { ...state, viewedProfile: { ...state.viewedProfile, activityLoading: action.loading } };
    case 'SET_VIEWED_PROFILE_TAB':
      if (!state.viewedProfile) return state;
      return { ...state, viewedProfile: { ...state.viewedProfile, activeTab: action.tab, activityPage: 1 } };
    case 'SET_VIEWED_PROFILE_SORT':
      if (!state.viewedProfile) return state;
      return { ...state, viewedProfile: { ...state.viewedProfile, activitySort: action.sort, activityPage: 1 } };
    case 'SET_VIEWED_PROFILE_CONTENT_TYPE':
      if (!state.viewedProfile) return state;
      return { ...state, viewedProfile: { ...state.viewedProfile, activityContentType: action.contentType, activityPage: 1 } };
    case 'ASST_SUMMARIZING':
      return { ...state, asst: { ...state.asst, summarizing: true, summary: null } };
    case 'ASST_SUMMARY_POINT': {
      const prev = state.asst.summary;
      return { ...state, asst: { ...state.asst, summary: { points: [...(prev?.points ?? []), action.point], note: prev?.note ?? '' } } };
    }
    case 'ASST_SUMMARY_DONE':
      return { ...state, asst: { ...state.asst, summarizing: false, summary: { points: state.asst.summary?.points ?? [], note: action.note } } };
    case 'ASST_SUMMARY':
      return { ...state, asst: { ...state.asst, summarizing: false, summary: { points: action.points, note: action.note } } };
    case 'ASST_SUGGEST_CHUNK':
      return { ...state, asst: { ...state.asst, suggestedText: action.text } };
    case 'ASST_SUGGEST':
      return { ...state, asst: { ...state.asst, suggested: true, suggestedText: action.text } };
    case 'ASST_SURFACING':
      return { ...state, asst: { ...state.asst, surfacing: true, related: null } };
    case 'ASST_RELATED':
      return { ...state, asst: { ...state.asst, surfacing: false, related: action.threads } };
    default:
      return state;
  }
}

// ─── ID counters (module-level, stable across renders) ───────────────────────

let _nextFileId = 1;
function nextFileId(): number { return _nextFileId++; }

function seedProfile(seed: { displayName: string; avatarUrl: string | null } | null): State {
  return seed
    ? { ...initialState, profile: { ...initialState.profile, displayName: seed.displayName, avatarUrl: seed.avatarUrl } }
    : initialState;
}

// ─── Hook ────────────────────────────────────────────────────────────────────

function useForumStateInternal() {
  const session = useSession();
  // Seeded from the session response so the first paint has the real name and picture.
  const [state, dispatch] = useReducer(reducer, session.profile, seedProfile);
  const forumId = session.forumId;
  const sessionToken = session.sessionToken ?? undefined;
  const themeHost = useContext(ThemeHostContext);

  // The scrollable main column's current scrollTop, kept outside React
  // state (see reportScroll below) purely so navigating actions can read
  // "how far down was the user scrolled" at the moment they navigate away,
  // without needing a re-render on every scroll event.
  const scrollTopRef = useRef(0);
  const reportScroll = useCallback((y: number) => { scrollTopRef.current = y; }, []);
  const goBack = useCallback(() => dispatch({ type: 'GO_BACK' }), []);
  const clearPendingScroll = useCallback(() => dispatch({ type: 'CLEAR_PENDING_SCROLL' }), []);

  const setView = useCallback((view: View) => dispatch({ type: 'SET_VIEW', view, fromScrollTop: scrollTopRef.current }), []);
  const openThread = useCallback((postId: string) => dispatch({ type: 'OPEN_THREAD', postId, fromScrollTop: scrollTopRef.current }), []);
  const toggleSidebarPin = useCallback(() => dispatch({ type: 'TOGGLE_SIDEBAR_PIN' }), []);
  const setAccountMenu = useCallback((open: boolean) => dispatch({ type: 'SET_ACCOUNT_MENU', open }), []);
  const setFeedView = useCallback((view: FeedView) => dispatch({ type: 'SET_FEED_VIEW', view }), []);
  const setFeedSort = useCallback((sort: FeedSort) => dispatch({ type: 'SET_FEED_SORT', sort }), []);
  const setFeedScope = useCallback((scope: FeedScope) => dispatch({ type: 'SET_FEED_SCOPE', scope }), []);
  const setTopWindow = useCallback((window: TopWindow) => dispatch({ type: 'SET_TOP_WINDOW', window }), []);

  // Infinite-scroll "load more" — appends the next page using the *current*
  // sort/scope/window, rather than replacing state.posts (see SET_POSTS,
  // used by the "sort/scope changed" effect below, which always replaces).
  const loadMorePosts = useCallback(async () => {
    if (!sessionToken || !forumId || state.feed.loadingMore || !state.feed.hasMore) return;
    dispatch({ type: 'SET_LOADING_MORE', loading: true });
    try {
      const nextPage = state.feed.page + 1;
      const result = await apiListThreads(forumId, sessionToken, {
        sort: FEED_SORT_TO_QUERY[state.feed.sort],
        tagName: state.feed.tagName ?? undefined,
        topWindow: state.feed.topWindow,
        page: nextPage,
        limit: FEED_PAGE_SIZE,
      });
      const posts = result.threads.map(t => threadToFeedPost(t));
      const hasMore = nextPage * result.limit < result.total;
      dispatch({ type: 'APPEND_POSTS', posts, hasMore });
    } catch {
      dispatch({ type: 'SET_LOADING_MORE', loading: false });
    }
  }, [
    forumId, sessionToken,
    state.feed.loadingMore, state.feed.hasMore, state.feed.page,
    state.feed.sort, state.feed.tagName, state.feed.topWindow,
  ]);
  const toggleSortMenu = useCallback(() => dispatch({ type: 'TOGGLE_SORT_MENU' }), []);
  const toggleViewMenu = useCallback(() => dispatch({ type: 'TOGGLE_VIEW_MENU' }), []);
  const toggleTopWindowMenu = useCallback(() => dispatch({ type: 'TOGGLE_TOP_WINDOW_MENU' }), []);
  const closeFeedMenus = useCallback(() => dispatch({ type: 'CLOSE_FEED_MENUS' }), []);
  const setPostMenu = useCallback((postId: string | null) => dispatch({ type: 'SET_POST_MENU', postId }), []);

  // A thread rendered on the Profile page's activity tabs may not be in
  // state.posts at all (e.g. someone else's thread you saved/upvoted) —
  // look in both places rather than assuming the main feed already has it.
  // Both arrays are populated only from this same signed-in user's own
  // authenticated requests, so there's no cross-user data involved here.
  function findFeedPost(postId: string): FeedPost | undefined {
    return state.posts.find(p => p.id === postId)
      ?? state.profile.activityItems.find((i): i is ActivityItemView & { kind: 'thread' } => i.kind === 'thread' && i.thread.id === postId)?.thread;
  }

  const toggleSavePost = useCallback(async (postId: string) => {
    const post = findFeedPost(postId);
    if (!post) return;
    const previousSaved = post.saved;
    const nextSaved = !previousSaved;
    dispatch({ type: 'SET_POST_SAVED', postId, saved: nextSaved });
    try {
      if (nextSaved) await saveThread(forumId, postId, sessionToken);
      else await unsaveThread(forumId, postId, sessionToken);
    } catch {
      dispatch({ type: 'SET_POST_SAVED', postId, saved: previousSaved });
    }
  }, [state.posts, state.profile.activityItems, forumId, sessionToken]);

  const votePost = useCallback(async (postId: string, dir: VoteDir) => {
    const post = findFeedPost(postId);
    if (!post || dir === 0) return;
    const previousVoteCounts = post.voteCounts ?? { up: 0, down: 0 };
    const previousMyVote = post.myVote ?? null;
    const newMyVote = nextVote(previousMyVote ?? 0, dir) || null;
    dispatch({
      type: 'SET_POST_VOTE',
      postId,
      voteCounts: applyVoteDelta(previousVoteCounts, previousMyVote ?? 0, newMyVote ?? 0),
      myVote: newMyVote,
    });

    try {
      const result = newMyVote === null
        ? await removeVoteFromThread(forumId, postId, sessionToken)
        : await voteOnThread(forumId, postId, newMyVote, sessionToken);
      dispatch({ type: 'SET_POST_VOTE', postId, voteCounts: result.voteCounts, myVote: result.myVote });
    } catch {
      dispatch({ type: 'SET_POST_VOTE', postId, voteCounts: previousVoteCounts, myVote: previousMyVote });
    }
  }, [state.posts, state.profile.activityItems, forumId, sessionToken]);

  const voteComment = useCallback(async (commentId: string, dir: VoteDir) => {
    const threadId = state.thread.activePostId;
    if (!threadId || dir === 0) return;

    function findComment(list: CommentNodeData[]): CommentNodeData | undefined {
      for (const c of list) {
        if (c.id === commentId) return c;
        const found = findComment(c.replies);
        if (found) return found;
      }
      return undefined;
    }
    const comment = findComment(state.comments);
    if (!comment) return;
    const previousVoteCounts = comment.voteCounts ?? { up: 0, down: 0 };
    const previousMyVote = comment.myVote ?? null;
    const newMyVote = nextVote(previousMyVote ?? 0, dir) || null;
    dispatch({
      type: 'SET_COMMENT_VOTE',
      commentId,
      voteCounts: applyVoteDelta(previousVoteCounts, previousMyVote ?? 0, newMyVote ?? 0),
      myVote: newMyVote,
    });

    try {
      const result = newMyVote === null
        ? await removeVoteFromComment(threadId, commentId, sessionToken)
        : await voteOnComment(threadId, commentId, newMyVote, sessionToken);
      dispatch({ type: 'SET_COMMENT_VOTE', commentId, voteCounts: result.voteCounts, myVote: result.myVote });
    } catch {
      dispatch({ type: 'SET_COMMENT_VOTE', commentId, voteCounts: previousVoteCounts, myVote: previousMyVote });
    }
  }, [state.thread.activePostId, state.comments, sessionToken]);

  const toggleSaveComment = useCallback(async (commentId: string) => {
    const threadId = state.thread.activePostId;
    if (!threadId) return;

    function findComment(list: CommentNodeData[]): CommentNodeData | undefined {
      for (const c of list) {
        if (c.id === commentId) return c;
        const found = findComment(c.replies);
        if (found) return found;
      }
      return undefined;
    }
    const comment = findComment(state.comments);
    if (!comment) return;
    const previousSaved = comment.isSaved;
    const nextSaved = !previousSaved;
    dispatch({ type: 'SET_COMMENT_SAVED', commentId, saved: nextSaved });
    try {
      if (nextSaved) await saveComment(threadId, commentId, sessionToken);
      else await unsaveComment(threadId, commentId, sessionToken);
    } catch {
      dispatch({ type: 'SET_COMMENT_SAVED', commentId, saved: previousSaved });
    }
  }, [state.thread.activePostId, state.comments, sessionToken]);

  const toggleAcceptedAnswer = useCallback(async (commentId: string) => {
    const threadId = state.thread.activePostId;
    if (!threadId) return;

    function findComment(list: CommentNodeData[]): CommentNodeData | undefined {
      for (const c of list) {
        if (c.id === commentId) return c;
        const found = findComment(c.replies);
        if (found) return found;
      }
      return undefined;
    }
    const comment = findComment(state.comments);
    if (!comment) return;
    const wasAccepted = comment.isAcceptedAnswer;
    const previousAcceptedId = wasAccepted
      ? null
      : (function find(list: CommentNodeData[]): string | null {
          for (const c of list) {
            if (c.isAcceptedAnswer) return c.id;
            const found = find(c.replies);
            if (found) return found;
          }
          return null;
        })(state.comments);

    dispatch({ type: 'SET_ACCEPTED_ANSWER', commentId: wasAccepted ? null : commentId });
    try {
      if (wasAccepted) await apiUnacceptAnswer(threadId, commentId, sessionToken);
      else await apiAcceptAnswer(threadId, commentId, sessionToken);
    } catch {
      dispatch({ type: 'SET_ACCEPTED_ANSWER', commentId: previousAcceptedId });
    }
  }, [state.thread.activePostId, state.comments, sessionToken]);

  const setCommentSort = useCallback((sort: CommentSort) => dispatch({ type: 'SET_COMMENT_SORT', sort }), []);
  const toggleCommentCollapsed = useCallback((commentId: string) => dispatch({ type: 'TOGGLE_COMMENT_COLLAPSED', commentId }), []);
  const setCommentInput = useCallback((value: string) => dispatch({ type: 'SET_COMMENT_INPUT', value }), []);

  const submitReply = useCallback(async (parentId: string | null, body: string, attachmentIds?: string[]): Promise<void> => {
    const threadId = state.thread.activePostId;
    const trimmed = body.trim();
    if (!threadId || !trimmed) return;
    const raw = await createReply(threadId, { body: trimmed, parentCommentId: parentId ?? undefined, attachmentIds }, sessionToken);
    const voteCounts = raw.voteCounts ?? { up: 0, down: 0 };
    const comment: CommentNodeData = {
      id: raw.id,
      authorId: raw.authorId,
      author: raw.authorDisplayName ?? 'You',
      authorAvatarUrl: raw.authorAvatarUrl ?? null,
      time: 'now',
      body: raw.body,
      votes: netVotes(voteCounts),
      voteCounts,
      myVote: raw.myVote ?? null,
      isSaved: raw.isSaved ?? false,
      isAcceptedAnswer: raw.isAcceptedAnswer,
      attachments: raw.attachments ?? [],
      replies: [],
    };
    dispatch({ type: 'REPLY_SUBMITTED', parentId, comment });
  }, [state.thread.activePostId, sessionToken]);

  const submitComment = useCallback(async (body: string, attachmentIds?: string[]) => {
    if (!body.trim()) return;
    await submitReply(null, body, attachmentIds);
    dispatch({ type: 'SET_COMMENT_INPUT', value: '' });
  }, [submitReply]);

  const editComment = useCallback(async (commentId: string, body: string): Promise<void> => {
    const threadId = state.thread.activePostId;
    if (!threadId) return;
    const updated = await updateReply(threadId, commentId, body, sessionToken);
    dispatch({ type: 'COMMENT_EDITED', commentId, body: updated.body });
  }, [state.thread.activePostId, sessionToken]);

  const editPost = useCallback(async (title: string, body: string): Promise<void> => {
    const threadId = state.thread.activePostId;
    if (!threadId) return;
    const thread = await updateThread(forumId, threadId, { title, body }, sessionToken);
    dispatch({ type: 'POST_EDITED', postId: threadId, title: thread.title, body: thread.body });
  }, [state.thread.activePostId, forumId, sessionToken]);

  // Used from both the feed card's ellipsis menu and the thread page's own
  // Delete button, so it takes postId explicitly rather than only reading
  // state.thread.activePostId — navigates back to the feed only if the
  // deleted post was the one currently open.
  const deletePost = useCallback(async (postId: string): Promise<void> => {
    await apiDeleteThread(forumId, postId, sessionToken);
    dispatch({ type: 'POST_DELETED', postId });
    if (state.thread.activePostId === postId) setView('feed');
  }, [forumId, sessionToken, state.thread.activePostId, setView]);

  const deleteComment = useCallback(async (commentId: string): Promise<void> => {
    const threadId = state.thread.activePostId;
    if (!threadId) return;
    await apiDeleteComment(threadId, commentId, sessionToken);
    dispatch({ type: 'COMMENT_DELETED', commentId });
  }, [state.thread.activePostId, sessionToken]);

  const openComposer = useCallback(() => dispatch({ type: 'OPEN_COMPOSER', fromScrollTop: scrollTopRef.current }), []);
  // Closing the composer without ever saving a draft means every uploaded-
  // but-never-submitted attachment is now orphaned in storage — clean those
  // up. If a draft WAS saved, its content already references these same
  // attachmentIds, so deleting them here would break the draft; leave them
  // for the draft to own instead.
  const closeComposer = useCallback(() => {
    if (!state.composer.draftId) {
      for (const a of state.composer.attachments) {
        if (a.attachmentId) apiDeleteAttachment(forumId, a.attachmentId, sessionToken).catch(() => {});
      }
      // Images/video inserted via the Text tab's own toolbar buttons, not
      // the "Images & Video" tab — same orphaned-upload risk, tracked
      // separately since they're embedded straight into the body markdown
      // rather than living in the attachments array above.
      for (const attachmentId of state.composer.inlineAttachmentIds) {
        apiDeleteAttachment(forumId, attachmentId, sessionToken).catch(() => {});
      }
    }
    dispatch({ type: 'CLOSE_COMPOSER' });
  }, [state.composer.draftId, state.composer.attachments, state.composer.inlineAttachmentIds, forumId, sessionToken]);
  const addInlineAttachment = useCallback((attachmentId: string) => dispatch({ type: 'ADD_INLINE_ATTACHMENT', attachmentId }), []);
  const openSettings = useCallback(() => dispatch({ type: 'OPEN_SETTINGS' }), []);
  const closeSettings = useCallback(() => dispatch({ type: 'CLOSE_SETTINGS' }), []);
  const setComposerTab = useCallback((tab: ComposerTab) => dispatch({ type: 'SET_COMPOSER_TAB', tab }), []);
  const setComposerField = useCallback(
    (field: 'title' | 'tags' | 'body' | 'linkUrl', value: string) => dispatch({ type: 'SET_COMPOSER_FIELD', field, value }),
    [],
  );
  // Best-effort, fire-and-forget: the UI removal is what matters immediately
  // (REMOVE_FILE below), storage cleanup shouldn't block or fail visibly on it.
  const removeFile = useCallback((id: number) => {
    const attachment = state.composer.attachments.find(a => a.id === id);
    dispatch({ type: 'REMOVE_FILE', id });
    if (attachment?.attachmentId) {
      apiDeleteAttachment(forumId, attachment.attachmentId, sessionToken).catch(() => {});
    }
  }, [state.composer.attachments, forumId, sessionToken]);
  const updateAttachmentMeta = useCallback((id: number, caption: string, attachmentUrl: string) =>
    dispatch({ type: 'UPDATE_ATTACHMENT_META', id, caption, attachmentUrl }), []);
  const submitComposer = useCallback(async () => {
    const title = state.composer.title.trim();
    if (!title) return;
    const isLink = state.composer.activeTab === 'link';
    const linkUrl = state.composer.linkUrl.trim();
    const body = isLink && linkUrl ? `${state.composer.body.trim()}\n\n${linkUrl}`.trim() : state.composer.body.trim();

    // The browser already holds the full image bytes from when the file was
    // picked (used for the composer preview) — fall back to that if the real
    // upload hasn't confirmed yet by the time of submit.
    const previewImage = state.composer.attachments.find(a => a.kind === 'image' && a.url)?.url ?? null;
    const attachmentIds = state.composer.attachments
      .map(a => a.attachmentId)
      .filter((id): id is string => id !== null);

    const tagNames = state.composer.tags.split(',').map(t => t.trim()).filter(Boolean);

    dispatch({ type: 'SUBMIT_COMPOSER_START' });
    try {
      const thread = await createThread(forumId, { title, body, tagIds: [], tagNames, attachmentIds }, sessionToken);
      const newPost = threadToFeedPost(thread);
      if (!newPost.imageUrl && previewImage) {
        newPost.imageUrl = previewImage;
        newPost.imageUrls = [previewImage];
      }
      newPost.domain = isLink ? linkUrl || null : null;
      dispatch({ type: 'SUBMIT_COMPOSER_SUCCESS', post: newPost });
      // The draft this post came from is now a real thread — leaving it
      // around would just show up as a duplicate in the drafts list.
      if (state.composer.draftId) {
        apiDeleteDraft(forumId, state.composer.draftId, sessionToken).catch(() => {});
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to submit post';
      dispatch({ type: 'SUBMIT_COMPOSER_ERROR', message });
    }
  }, [state.composer, forumId, sessionToken]);

  // Mirrors submitComposer's body/attachmentIds construction, but keeps the
  // full attachment metadata (not just ids) and the raw comma-separated tags
  // string — a draft is a scratch copy of composer state, not a wire body.
  function buildDraftContent(composer: ComposeState): DraftContent {
    return {
      activeTab: composer.activeTab,
      tags: composer.tags,
      body: composer.body,
      linkUrl: composer.linkUrl,
      attachments: composer.attachments
        .filter((a): a is AttachmentFile & { attachmentId: string } => a.attachmentId !== null)
        .map((a) => ({
          attachmentId: a.attachmentId,
          attachmentUrl: a.attachmentUrl,
          caption: a.caption,
          kind: a.kind,
          name: a.name,
          sizeLabel: a.sizeLabel,
        })),
    };
  }

  const saveDraft = useCallback(async (silent = false) => {
    const title = state.composer.title.trim();
    const content = buildDraftContent(state.composer);
    if (!title || !content.body.trim()) {
      if (!silent) dispatch({ type: 'SAVE_DRAFT_ERROR', message: 'A draft needs a title and body before it can be saved' });
      return;
    }

    dispatch({ type: 'SAVE_DRAFT_START' });
    try {
      const draft = state.composer.draftId
        ? await apiUpdateDraft(forumId, state.composer.draftId, { title, content }, sessionToken)
        : await apiCreateDraft(forumId, title, content, sessionToken);
      dispatch({ type: 'SAVE_DRAFT_SUCCESS', draftId: draft.id, silent });
    } catch (err) {
      if (silent) {
        dispatch({ type: 'SAVE_DRAFT_RESET' });
      } else {
        const message = err instanceof Error ? err.message : 'Failed to save draft';
        dispatch({ type: 'SAVE_DRAFT_ERROR', message });
      }
    }
  }, [state.composer, forumId, sessionToken]);

  const resumeDraft = useCallback((draft: Draft) => dispatch({ type: 'RESUME_DRAFT', draft }), []);

  const openDraftsList = useCallback(() => dispatch({ type: 'OPEN_DRAFTS_MODAL' }), []);
  const closeDraftsList = useCallback(() => dispatch({ type: 'CLOSE_DRAFTS_MODAL' }), []);

  const deleteDraftFromList = useCallback(async (draftId: string) => {
    await apiDeleteDraft(forumId, draftId, sessionToken);
    dispatch({ type: 'REMOVE_DRAFT_FROM_LIST', draftId });
  }, [forumId, sessionToken]);

  // Loads the list lazily, only once the drafts modal is actually opened.
  useEffect(() => {
    if (!state.draftsModal.open || !sessionToken) return;
    let cancelled = false;
    dispatch({ type: 'SET_DRAFTS_LOADING', loading: true });
    apiListDrafts(forumId, sessionToken)
      .then((items) => { if (!cancelled) dispatch({ type: 'SET_DRAFTS_LIST', items }); })
      .catch(() => {})
      .finally(() => { if (!cancelled) dispatch({ type: 'SET_DRAFTS_LOADING', loading: false }); });
    return () => { cancelled = true; };
  }, [state.draftsModal.open, forumId, sessionToken]);

  const setSearchQuery = useCallback((query: string) => dispatch({ type: 'SET_SEARCH_QUERY', query }), []);
  const closeSearchDropdown = useCallback(() => dispatch({ type: 'SET_SEARCH_OPEN', open: false }), []);
  const openSearchResults = useCallback(
    (query: string) => dispatch({ type: 'OPEN_SEARCH_RESULTS', query, fromScrollTop: scrollTopRef.current }),
    [],
  );
  const openSearchResultsSection = useCallback(
    (section: SearchState['resultsSection']) => dispatch({ type: 'SET_SEARCH_RESULTS_SECTION', section, fromScrollTop: scrollTopRef.current }),
    [],
  );
  const openAsk = useCallback(
    (query: string) => dispatch({ type: 'OPEN_ASK', query, fromScrollTop: scrollTopRef.current }),
    [],
  );

  // Live top-nav dropdown: waits 300ms after the user stops typing before
  // firing the request, so we're not hitting the API on every keystroke.
  // An empty query just clears the results locally with no network call.
  useEffect(() => {
    const query = state.search.query.trim();
    if (!query || !sessionToken || !forumId) {
      dispatch({ type: 'SET_SEARCH_RESULTS', results: [] });
      return;
    }
    const timer = window.setTimeout(() => {
      dispatch({ type: 'SET_SEARCH_LOADING', loading: true });
      apiSearchThreads(forumId, query, { limit: 5 }, sessionToken)
        .then((res) => {
          dispatch({ type: 'SET_SEARCH_RESULTS', results: res.results });
          dispatch({ type: 'SET_SEARCH_OPEN', open: true });
        })
        .catch((err: unknown) => {
          console.error('[useForum] search fetch failed', err);
        })
        .finally(() => {
          dispatch({ type: 'SET_SEARCH_LOADING', loading: false });
        });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [state.search.query, sessionToken, forumId]);

  // Periodic autosave while the composer is open — silent on failure so a
  // transient network blip doesn't interrupt someone mid-sentence.
  useEffect(() => {
    if (!state.composer.open) return;
    const interval = window.setInterval(() => { void saveDraft(true); }, 20000);
    return () => window.clearInterval(interval);
  }, [state.composer.open, saveDraft]);

  const setProfileTab = useCallback((tab: string) => dispatch({ type: 'SET_PROFILE_TAB', tab }), []);
  const setProfileSort = useCallback((sort: ProfileActivitySort) => dispatch({ type: 'SET_PROFILE_SORT', sort }), []);
  const setProfileContentType = useCallback(
    (contentType: ProfileActivityContentType) => dispatch({ type: 'SET_PROFILE_CONTENT_TYPE', contentType }),
    [],
  );

  // Shared by the account menu's inline toggle and the Settings modal's
  // Preferences section — one callback, one source of truth
  // (state.profile.themePreference), so flipping it from either place
  // stays in sync with the other immediately.
  const toggleTheme = useCallback(async () => {
    const next = state.profile.themePreference === 'light' ? 'dark' : 'light';
    dispatch({ type: 'SET_THEME_PREFERENCE', themePreference: next });
    themeHost.setThemeAttr(next);
    try { localStorage.setItem('fk_theme', next); } catch { /* storage unavailable */ }
    if (forumId) await updateThemePreference(forumId, next, sessionToken);
  }, [state.profile.themePreference, themeHost, forumId, sessionToken]);

  // Same "fires immediately, not gated behind Save" pattern as toggleTheme
  // above — each Settings switch calls this directly on click.
  const setNotificationPref = useCallback(async (type: keyof NotificationPrefs, enabled: boolean) => {
    const next = { ...state.profile.notificationPrefs, [type]: enabled };
    dispatch({ type: 'SET_NOTIFICATION_PREFS', prefs: next });
    if (forumId) await apiUpdateNotificationPrefs(forumId, next, sessionToken);
  }, [state.profile.notificationPrefs, forumId, sessionToken]);

  // ForumKit never owns credentials (JWT identity delegation — see
  // CLAUDE.md); it can't log anyone out itself. The host app opts in by
  // providing ForumKitConfig.onLogout — canLogOut lets the account menu
  // hide "Log Out" entirely when no host callback was ever wired up,
  // rather than showing a button that would silently do nothing.
  const canLogOut = !!session.onLogout;
  const logOut = useCallback(() => {
    session.onLogout?.();
  }, [session.onLogout]);

  type SaveProfileFields = {
    displayName: string;
    bio: string;
    socialLinks: SocialLink[];
    avatarBlob: Blob | null;
    bannerBlob: Blob | null;
  };

  const saveProfile = useCallback(async (fields: SaveProfileFields): Promise<void> => {
    let avatarUrl: string | null = state.profile.avatarUrl;
    let bannerUrl: string | null = state.profile.bannerUrl;

    if (fields.avatarBlob) {
      const avatarFile = new File([fields.avatarBlob], 'avatar.jpg', { type: 'image/jpeg' });
      const up = await requestUploadUrl({ forumId, filename: 'avatar.jpg', mimeType: 'image/jpeg', byteSize: avatarFile.size, purpose: 'avatar', token: sessionToken });
      await putFile(up.uploadUrl, up.uploadHeaders, avatarFile);
      const att = await confirmUpload(forumId, up.attachmentId, { width: 400, height: 400 }, sessionToken);
      avatarUrl = att.downloadUrl;
    }

    if (fields.bannerBlob) {
      const bannerFile = new File([fields.bannerBlob], 'banner.jpg', { type: 'image/jpeg' });
      const up = await requestUploadUrl({ forumId, filename: 'banner.jpg', mimeType: 'image/jpeg', byteSize: bannerFile.size, purpose: 'banner', token: sessionToken });
      await putFile(up.uploadUrl, up.uploadHeaders, bannerFile);
      const att = await confirmUpload(forumId, up.attachmentId, { width: 1200, height: 300 }, sessionToken);
      bannerUrl = att.downloadUrl;
    }

    const serverLinks = fields.socialLinks.map(({ platform, url }) => ({ platform, url }));
    const profile = await updateMyProfile(forumId, {
      displayName: fields.displayName,
      bio: fields.bio || null,
      avatarUrl,
      bannerUrl,
      socialLinks: serverLinks,
    }, sessionToken);

    const clientLinks: SocialLink[] = profile.socialLinks.map((l, i) => ({
      id: Date.now() + i,
      platform: l.platform as SocialLink['platform'],
      url: l.url,
    }));

    dispatch({
      type: 'UPDATE_PROFILE',
      id: profile.id,
      displayName: profile.displayName,
      bio: profile.bio ?? '',
      socialLinks: clientLinks,
      avatarUrl: profile.avatarUrl,
      bannerUrl: profile.bannerUrl,
      joinedAt: profile.joinedAt as unknown as string,
      postKarma: profile.postKarma,
      commentKarma: profile.commentKarma,
      themePreference: profile.themePreference,
    });
  }, [state.profile.avatarUrl, state.profile.bannerUrl, forumId, sessionToken]);

  const uploadAttachment = useCallback(async (id: number, file: File, kind: AttachmentFile['kind']) => {
    dispatch({ type: 'SET_ATTACHMENT_UPLOAD', id, status: 'uploading' });
    try {
      const upload = await requestUploadUrl({ forumId, filename: file.name, mimeType: file.type, byteSize: file.size, purpose: 'attachment', token: sessionToken });
      await putFile(upload.uploadUrl, upload.uploadHeaders, file);

      let width: number | null = null;
      let height: number | null = null;
      if (kind === 'image') {
        try {
          const bitmap = await createImageBitmap(file);
          width = bitmap.width;
          height = bitmap.height;
          bitmap.close();
        } catch {
          // dimensions are a display hint only — safe to skip if unsupported
        }
      }

      const att = await confirmUpload(forumId, upload.attachmentId, { width, height }, sessionToken);
      dispatch({ type: 'SET_ATTACHMENT_UPLOAD', id, status: 'uploaded', attachmentId: upload.attachmentId, attachmentUrl: att.downloadUrl });
    } catch {
      dispatch({ type: 'SET_ATTACHMENT_UPLOAD', id, status: 'error' });
    }
  }, [forumId, sessionToken]);

  const addFiles = useCallback((fileList: FileList) => {
    Array.from(fileList).forEach(file => {
      const id = nextFileId();
      const kind: AttachmentFile['kind'] = file.type.startsWith('image/') ? 'image'
        : file.type.startsWith('video/') ? 'video' : 'file';
      dispatch({
        type: 'ADD_FILE',
        file: {
          id, name: file.name, kind, sizeLabel: fmtSize(file.size), url: null, caption: '', attachmentUrl: '',
          attachmentId: null, uploadStatus: kind === 'file' ? 'error' : 'uploading',
        },
      });
      if (kind !== 'file') {
        const reader = new FileReader();
        reader.onload = e => {
          const url = e.target?.result;
          if (typeof url === 'string') dispatch({ type: 'UPDATE_FILE_URL', id, url });
        };
        reader.readAsDataURL(file);
        void uploadAttachment(id, file, kind);
      }
    });
  }, [uploadAttachment]);

  const summarize = useCallback(async () => {
    if (state.asst.summarizing || state.thread.activePostId === null) return;
    dispatch({ type: 'ASST_SUMMARIZING' });
    const threadId = state.thread.activePostId;
    let pointCount = 0;
    try {
      await callSummariseStreaming(threadId, (event) => {
        if (event.type === 'keyPoint' || event.type === 'conclusion' || event.type === 'openQuestion') {
          pointCount++;
          dispatch({ type: 'ASST_SUMMARY_POINT', point: event.text });
        }
      }, sessionToken);
    } catch {
      // fallthrough to note
    }
    const note = pointCount > 0
      ? `Synthesized from ${state.comments.length} comment${state.comments.length !== 1 ? 's' : ''}`
      : 'AI service unavailable';
    dispatch({ type: 'ASST_SUMMARY_DONE', note });
  }, [state.asst.summarizing, state.thread.activePostId, state.comments.length, sessionToken]);

  const suggest = useCallback(async () => {
    if (state.thread.activePostId === null) return;
    const threadId = state.thread.activePostId;
    let finalText = '';
    try {
      await callSuggestStreaming(threadId, (event) => {
        if (event.type === 'chunk') {
          finalText += event.text;
          dispatch({ type: 'ASST_SUGGEST_CHUNK', text: finalText });
        }
      }, sessionToken);
    } catch {
      // fallthrough
    }
    dispatch({ type: 'ASST_SUGGEST', text: finalText });
  }, [state.thread.activePostId, sessionToken]);

  const surfaceRelated = useCallback(async () => {
    if (state.asst.surfacing || state.thread.activePostId === null) return;
    dispatch({ type: 'ASST_SURFACING' });
    const threads = await callSurfaceRelated(state.thread.activePostId, sessionToken);
    dispatch({ type: 'ASST_RELATED', threads });
  }, [state.asst.surfacing, state.thread.activePostId, sessionToken]);

  const suggestComposeMeta = useCallback(async () => {
    dispatch({ type: 'SET_COMPOSER_GEN', field: 'genTitle', value: true });
    dispatch({ type: 'SET_COMPOSER_GEN', field: 'genTags', value: true });
    const { composer } = state;
    const result = await callSuggestMetadata(
      forumId,
      composer.title,
      composer.body,
      composer.tags.split(',').map(t => t.trim()).filter(Boolean),
      sessionToken,
    );
    if (result.title) dispatch({ type: 'SET_COMPOSER_FIELD', field: 'title', value: result.title });
    if (result.tags.length > 0) dispatch({ type: 'SET_COMPOSER_FIELD', field: 'tags', value: result.tags.join(', ') });
    dispatch({ type: 'SET_COMPOSER_GEN', field: 'genTitle', value: false });
    dispatch({ type: 'SET_COMPOSER_GEN', field: 'genTags', value: false });
  }, [state, forumId, sessionToken]);

  // ─── Profile init: seed state from server on first session ───────────────────

  useEffect(() => {
    if (!sessionToken || !forumId) return;
    void getMyProfile(forumId, sessionToken).then(profile => {
      if (!profile) return;
      const clientLinks: SocialLink[] = profile.socialLinks.map((l, i) => ({
        id: Date.now() + i,
        platform: l.platform as SocialLink['platform'],
        url: l.url,
      }));
      dispatch({
        type: 'UPDATE_PROFILE',
        id: profile.id,
        displayName: profile.displayName,
        bio: profile.bio ?? '',
        socialLinks: clientLinks,
        avatarUrl: profile.avatarUrl,
        bannerUrl: profile.bannerUrl,
        joinedAt: profile.joinedAt as unknown as string,
        postKarma: profile.postKarma,
        commentKarma: profile.commentKarma,
        themePreference: profile.themePreference,
      });
      dispatch({ type: 'SET_NOTIFICATION_PREFS', prefs: profile.notificationPrefs });
      dispatch({ type: 'SET_ROLE', role: profile.role });
      // A saved server preference overrides whatever the host app initialised
      // ForumKit with — same localStorage key use-theme.ts already reads, so
      // top-nav's own theme toggle picks this up on its next mount too.
      if (profile.themePreference) {
        try { localStorage.setItem('fk_theme', profile.themePreference); } catch { /* storage unavailable */ }
        themeHost.setThemeAttr(profile.themePreference);
      }
    });
  }, [sessionToken, forumId, themeHost]);

  // ─── Profile activity: (re)load whenever the tab/sort/content-filter changes ─
  // Same "always fetch page 1 and replace" pattern as feed init below —
  // ACTIVITY_PAGE_SIZE items at a time, more loaded via loadMoreProfileActivity.
  useEffect(() => {
    if (!sessionToken || !forumId || state.view !== 'profile') return;
    const scope = PROFILE_TAB_TO_SCOPE[state.profile.activeTab];
    if (!scope) return;
    dispatch({ type: 'SET_PROFILE_ACTIVITY_LOADING', loading: true });
    void getProfileActivity(
      forumId, scope, 1, PROFILE_ACTIVITY_PAGE_SIZE, state.profile.activitySort, state.profile.activityContentType, sessionToken,
    ).then(result => {
      dispatch({ type: 'SET_PROFILE_ACTIVITY', items: result.items.map(toActivityItemView), total: result.total, page: 1 });
    }).catch(err => {
      console.error('[useForum] profile activity fetch failed', err);
    }).finally(() => {
      dispatch({ type: 'SET_PROFILE_ACTIVITY_LOADING', loading: false });
    });
  }, [
    sessionToken, forumId, state.view, state.profile.activeTab,
    state.profile.activitySort, state.profile.activityContentType,
  ]);

  const loadMoreProfileActivity = useCallback(async () => {
    if (!sessionToken || !forumId) return;
    const scope = PROFILE_TAB_TO_SCOPE[state.profile.activeTab];
    if (!scope) return;
    const nextPage = state.profile.activityPage + 1;
    dispatch({ type: 'SET_PROFILE_ACTIVITY_LOADING', loading: true });
    try {
      const result = await getProfileActivity(
        forumId, scope, nextPage, PROFILE_ACTIVITY_PAGE_SIZE, state.profile.activitySort, state.profile.activityContentType, sessionToken,
      );
      dispatch({ type: 'APPEND_PROFILE_ACTIVITY', items: result.items.map(toActivityItemView), total: result.total, page: nextPage });
    } finally {
      dispatch({ type: 'SET_PROFILE_ACTIVITY_LOADING', loading: false });
    }
  }, [
    sessionToken, forumId, state.profile.activeTab, state.profile.activityPage,
    state.profile.activitySort, state.profile.activityContentType,
  ]);

  const openUserProfile = useCallback(
    (userId: string) => dispatch({ type: 'OPEN_USER_PROFILE', userId, fromScrollTop: scrollTopRef.current }),
    [],
  );
  const setViewedProfileTab = useCallback((tab: string) => dispatch({ type: 'SET_VIEWED_PROFILE_TAB', tab }), []);
  const setViewedProfileSort = useCallback(
    (sort: ProfileActivitySort) => dispatch({ type: 'SET_VIEWED_PROFILE_SORT', sort }),
    [],
  );
  const setViewedProfileContentType = useCallback(
    (contentType: ProfileActivityContentType) => dispatch({ type: 'SET_VIEWED_PROFILE_CONTENT_TYPE', contentType }),
    [],
  );

  // ─── Viewed-profile init: fetch a public profile whenever userId changes ────
  // Same "dispatch on the resolved response" shape as the my-profile effect
  // above, but no theme-preference side effect (that's a personal setting,
  // never applicable when looking at someone else) and no localStorage.
  useEffect(() => {
    const userId = state.viewedProfile?.userId;
    if (!userId || !sessionToken || !forumId) return;
    void getUserProfile(forumId, userId, sessionToken).then(profile => {
      if (!profile) return;
      dispatch({
        type: 'SET_VIEWED_PROFILE_DATA',
        displayName: profile.displayName,
        bio: profile.bio ?? '',
        socialLinks: profile.socialLinks.map((l, i) => ({
          id: Date.now() + i,
          platform: l.platform as SocialLink['platform'],
          url: l.url,
        })),
        avatarUrl: profile.avatarUrl,
        bannerUrl: profile.bannerUrl,
        joinedAt: profile.joinedAt as unknown as string,
        postKarma: profile.postKarma,
        commentKarma: profile.commentKarma,
      });
    }).catch(err => {
      console.error('[useForum] viewed profile fetch failed', err);
    });
  }, [state.viewedProfile?.userId, sessionToken, forumId]);

  // ─── Viewed-profile activity: same reload-on-change pattern as my own ───────
  useEffect(() => {
    const viewed = state.viewedProfile;
    if (!viewed || !sessionToken || !forumId || state.view !== 'profile') return;
    const scope = PROFILE_TAB_TO_SCOPE[viewed.activeTab];
    // 'saved' is never offered as a tab when viewing someone else (see
    // Profile.tsx), but guard here too rather than trust the UI alone —
    // the backend would 400 it anyway (publicActivityQuerySchema).
    if (!scope || scope === 'saved') return;
    dispatch({ type: 'SET_VIEWED_PROFILE_ACTIVITY_LOADING', loading: true });
    void getUserActivity(
      forumId, viewed.userId, scope, 1, PROFILE_ACTIVITY_PAGE_SIZE, viewed.activitySort, viewed.activityContentType, sessionToken,
    ).then(result => {
      dispatch({ type: 'SET_VIEWED_PROFILE_ACTIVITY', items: result.items.map(toActivityItemView), total: result.total, page: 1 });
    }).catch(err => {
      console.error('[useForum] viewed profile activity fetch failed', err);
    }).finally(() => {
      dispatch({ type: 'SET_VIEWED_PROFILE_ACTIVITY_LOADING', loading: false });
    });
  }, [
    state.viewedProfile?.userId, sessionToken, forumId, state.view, state.viewedProfile?.activeTab,
    state.viewedProfile?.activitySort, state.viewedProfile?.activityContentType,
  ]);

  const loadMoreViewedProfileActivity = useCallback(async () => {
    const viewed = state.viewedProfile;
    if (!viewed || !sessionToken || !forumId) return;
    const scope = PROFILE_TAB_TO_SCOPE[viewed.activeTab];
    if (!scope || scope === 'saved') return;
    const nextPage = viewed.activityPage + 1;
    dispatch({ type: 'SET_VIEWED_PROFILE_ACTIVITY_LOADING', loading: true });
    try {
      const result = await getUserActivity(
        forumId, viewed.userId, scope, nextPage, PROFILE_ACTIVITY_PAGE_SIZE,
        viewed.activitySort, viewed.activityContentType, sessionToken,
      );
      dispatch({ type: 'APPEND_VIEWED_PROFILE_ACTIVITY', items: result.items.map(toActivityItemView), total: result.total, page: nextPage });
    } finally {
      dispatch({ type: 'SET_VIEWED_PROFILE_ACTIVITY_LOADING', loading: false });
    }
  }, [state.viewedProfile, sessionToken, forumId]);

  // ─── Feed init: (re)load real threads whenever the sort/scope/window changes ─
  // Ranking is now computed server-side (see repositories/thread.ts
  // SORT_CLAUSES) — this always fetches page 1 and replaces state.posts;
  // "load more" (loadMorePosts above) is a separate append-only path.

  useEffect(() => {
    if (!sessionToken || !forumId) return;
    dispatch({ type: 'SET_FEED_LOADING', loading: true });
    void apiListThreads(forumId, sessionToken, {
      sort: FEED_SORT_TO_QUERY[state.feed.sort],
      tagName: state.feed.tagName ?? undefined,
      topWindow: state.feed.topWindow,
      page: 1,
      limit: FEED_PAGE_SIZE,
    }).then(result => {
      const posts = result.threads.map(t => threadToFeedPost(t));
      const hasMore = result.page * result.limit < result.total;
      dispatch({ type: 'SET_POSTS', posts, hasMore });
    }).catch(err => {
      console.error('[useForum] feed fetch failed', err);
    }).finally(() => {
      dispatch({ type: 'SET_FEED_LOADING', loading: false });
    });
  }, [sessionToken, forumId, state.feed.sort, state.feed.tagName, state.feed.topWindow]);

  // ─── Forum config init: needed to resolve the News scope's tag name ─────────

  useEffect(() => {
    if (!sessionToken || !forumId) return;
    void getForum(forumId, sessionToken).then(forum => {
      dispatch({ type: 'SET_FORUM_CONFIG', config: forum.config });
    }).catch(err => {
      console.error('[useForum] forum config fetch failed', err);
    });
  }, [sessionToken, forumId]);

  // ─── Notifications: unread count for the bell dot ───────────────────────────
  // Pull-based, not push (see Notifications backend plan) — fetched once the
  // session is ready, and again whenever refreshUnreadCount is called
  // explicitly (Notifications.tsx does this after any mark-read action).

  const refreshUnreadCount = useCallback(() => {
    if (!sessionToken || !forumId) return;
    void apiGetUnreadCount(forumId, sessionToken).then(count => {
      dispatch({ type: 'SET_UNREAD_COUNT', count });
    }).catch(err => {
      console.error('[useForum] unread notification count fetch failed', err);
    });
  }, [sessionToken, forumId]);

  useEffect(() => {
    refreshUnreadCount();
  }, [refreshUnreadCount]);

  // ─── Share ────────────────────────────────────────────────────────────────
  // Web mode offers both a link and in-app member sharing; native mode offers
  // only member sharing (see ForumKitConfig.platform's own doc comment for
  // why there's no reliable way to auto-detect this instead).

  const openShareModal = useCallback((threadId: string) => dispatch({ type: 'OPEN_SHARE_MODAL', threadId }), []);
  const closeShareModal = useCallback(() => dispatch({ type: 'CLOSE_SHARE_MODAL' }), []);

  // Builds a URL that, when loaded, auto-opens this thread (see the fk_thread
  // bootstrap effect below) — the current location's own params are kept so
  // sharing a link doesn't drop whatever other query state a host page has.
  const copyShareLink = useCallback((threadId: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set('fk_thread', threadId);
    const shareUrl = url.toString();
    if (navigator.share) {
      navigator.share({ url: shareUrl }).catch(() => {});
    } else {
      void navigator.clipboard.writeText(shareUrl);
    }
  }, []);

  const shareThreadWithMembers = useCallback(async (recipientUserIds: string[], message: string | undefined) => {
    const threadId = state.shareModal.threadId;
    if (!threadId) throw new Error('No thread selected to share');
    await apiShareThreadWithUsers(forumId, threadId, recipientUserIds, message, sessionToken);
  }, [state.shareModal.threadId, forumId, sessionToken]);

  // One-shot: a shared link lands here with ?fk_thread=<id> in the URL, and
  // this opens that thread automatically once the session is ready. Guarded
  // by a ref (not state) so it fires exactly once and doesn't re-trigger on
  // use-session's own 80%-TTL refresh cycle.
  const firedThreadBootstrap = useRef(false);
  useEffect(() => {
    if (firedThreadBootstrap.current || !sessionToken || !forumId) return;
    const threadId = new URLSearchParams(window.location.search).get('fk_thread');
    if (!threadId) return;
    firedThreadBootstrap.current = true;
    openThread(threadId);
  }, [sessionToken, forumId, openThread]);

  // ─── Report ───────────────────────────────────────────────────────────────

  const openReportModal = useCallback((target: ReportTarget) => dispatch({ type: 'OPEN_REPORT_MODAL', target }), []);
  const closeReportModal = useCallback(() => dispatch({ type: 'CLOSE_REPORT_MODAL' }), []);

  const submitReport = useCallback(async (reason: string) => {
    const target = state.reportModal.target;
    if (!target) throw new Error('No report target selected');
    if (target.type === 'thread') {
      await apiReportThread(forumId, target.threadId, reason, sessionToken);
    } else {
      await apiReportComment(target.threadId, target.commentId, reason, sessionToken);
    }
  }, [state.reportModal.target, forumId, sessionToken]);

  // ─── Notification settings modal ─────────────────────────────────────────

  const openNotificationSettingsModal = useCallback(() => dispatch({ type: 'OPEN_NOTIFICATION_SETTINGS_MODAL' }), []);
  const closeNotificationSettingsModal = useCallback(() => dispatch({ type: 'CLOSE_NOTIFICATION_SETTINGS_MODAL' }), []);

  // ─── Featured rail: pinned threads, admin-curated so it rarely changes ──────

  useEffect(() => {
    if (!sessionToken || !forumId) return;
    void apiListThreads(forumId, sessionToken, { pinned: true, limit: 5 }).then(result => {
      const items = result.threads.map(t => threadToRailItem(t));
      dispatch({ type: 'SET_FEATURED_RAIL', items });
    }).catch(err => {
      console.error('[useForum] featured rail fetch failed', err);
    });
  }, [sessionToken, forumId]);

  // ─── Latest rail: feed screens only ──────────────────────────────────────────

  useEffect(() => {
    if (!sessionToken || !forumId || state.view !== 'feed') return;
    void apiListThreads(forumId, sessionToken, { sort: 'new', limit: 5 }).then(result => {
      const items = result.threads.map(t => threadToRailItem(t));
      dispatch({ type: 'SET_LATEST_RAIL', items });
    }).catch(err => {
      console.error('[useForum] latest rail fetch failed', err);
    });
  }, [sessionToken, forumId, state.view]);

  // ─── Similar rail: single-thread view only, keyed on the open thread ─────────

  useEffect(() => {
    const threadId = state.thread.activePostId;
    if (!threadId || !sessionToken || !forumId) return;
    void getSimilarThreads(forumId, threadId, sessionToken, 5).then(result => {
      const items = result.threads.map(t => relatedToRailItem(t));
      dispatch({ type: 'SET_SIMILAR_RAIL', items });
    }).catch(err => {
      console.error('[useForum] similar rail fetch failed', err);
    });
  }, [state.thread.activePostId, sessionToken, forumId]);

  // ─── Thread init: load the real thread + its replies whenever one opens ──────

  useEffect(() => {
    const threadId = state.thread.activePostId;
    if (!threadId || !sessionToken || !forumId) return;
    void apiGetThread(forumId, threadId, sessionToken).then(({ thread, comments: rawComments }) => {
      const post = threadToFeedPost(thread);
      const comments = commentsToCommentTree(rawComments);
      dispatch({ type: 'THREAD_LOADED', post, comments });
    }).catch(err => {
      console.error('[useForum] thread/comments fetch failed', err);
    });
  }, [state.thread.activePostId, sessionToken, forumId]);

  // ─── Live updates: one socket per session, plus a room for the open thread ───

  const realtimeRef = useRef<RealtimeClient | null>(null);
  const resyncRef = useRef<() => void>(() => {});
  resyncRef.current = () => {
    if (!sessionToken || !forumId) return;
    void apiListThreads(forumId, sessionToken, {
      sort: FEED_SORT_TO_QUERY[state.feed.sort],
      tagName: state.feed.tagName ?? undefined,
      topWindow: state.feed.topWindow,
      page: 1,
      limit: FEED_PAGE_SIZE,
    }).then(result => {
      dispatch({ type: 'SET_POSTS', posts: result.threads.map(t => threadToFeedPost(t)), hasMore: result.page * result.limit < result.total });
    }).catch(() => {});
    const threadId = state.thread.activePostId;
    if (!threadId) return;
    void apiGetThread(forumId, threadId, sessionToken).then(({ thread, comments: raw }) => {
      dispatch({ type: 'THREAD_LOADED', post: threadToFeedPost(thread), comments: commentsToCommentTree(raw) });
    }).catch(() => {});
  };

  const hasSession = Boolean(sessionToken);
  useEffect(() => {
    if (!hasSession || !forumId) return;
    const base = (session.apiUrl || window.location.origin).replace(/^http/, 'ws');
    const client = createRealtimeClient({
      url: `${base}/forums/${forumId}/ws`,
      onMessage: message => dispatch({ type: 'LIVE_MESSAGE', message }),
      onResync: () => resyncRef.current(),
    });
    realtimeRef.current = client;
    const onVisible = () => { if (document.visibilityState === 'visible') client.recheck(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      client.stop();
      realtimeRef.current = null;
    };
  }, [hasSession, forumId, session.apiUrl]);

  useEffect(() => {
    const threadId = state.thread.activePostId;
    if (!hasSession || !threadId) return;
    return realtimeRef.current?.subscribeToThread(threadId);
  }, [hasSession, forumId, session.apiUrl, state.thread.activePostId]);

  // ─── Derived data ──────────────────────────────────────────────────────────

  // Ranking is computed server-side (repositories/thread.ts SORT_CLAUSES) —
  // state.posts already arrives in the correct order for the active sort/scope.
  const sortedPosts = state.posts;

  function sortComments(list: CommentNodeData[], mode: CommentSort): CommentNodeData[] {
    const sorted = list.slice();
    if (mode === 'Best' || mode === 'Top') sorted.sort((a, b) => netVotes(b.voteCounts) - netVotes(a.voteCounts));
    else if (mode === 'Controversial') sorted.sort((a, b) => controversyScore(b.voteCounts) - controversyScore(a.voteCounts));
    else sorted.reverse();
    // The accepted answer (if any) always floats to the top, on top of
    // whichever sort mode is active — Array.sort is spec-stable, so this
    // second pass only moves the accepted comment and otherwise preserves
    // the ordering the mode-based sort above just established. Only
    // top-level comments can ever be accepted, so this is a no-op once
    // recursed into replies below.
    sorted.sort((a, b) => (b.isAcceptedAnswer ? 1 : 0) - (a.isAcceptedAnswer ? 1 : 0));
    return sorted.map(c => ({ ...c, replies: sortComments(c.replies, mode) }));
  }
  const sortedComments = sortComments(state.comments, state.thread.commentSort);

  const activePost = state.posts.find(p => p.id === state.thread.activePostId) ?? null;

  return {
    state,
    sortedPosts,
    sortedComments,
    activePost,
    currentUserId: state.profile.id,
    setView,
    openThread,
    toggleSidebarPin,
    setAccountMenu,
    setFeedView,
    setFeedSort,
    setFeedScope,
    setTopWindow,
    loadMorePosts,
    toggleSortMenu,
    toggleViewMenu,
    toggleTopWindowMenu,
    closeFeedMenus,
    setPostMenu,
    toggleSavePost,
    votePost,
    voteComment,
    toggleSaveComment,
    toggleAcceptedAnswer,
    setCommentSort,
    toggleCommentCollapsed,
    setCommentInput,
    submitComment,
    submitReply,
    editComment,
    editPost,
    deletePost,
    deleteComment,
    openComposer,
    closeComposer,
    openSettings,
    closeSettings,
    setComposerTab,
    setComposerField,
    addFiles,
    removeFile,
    addInlineAttachment,
    updateAttachmentMeta,
    submitComposer,
    saveDraft,
    resumeDraft,
    openDraftsList,
    closeDraftsList,
    deleteDraftFromList,
    setSearchQuery,
    closeSearchDropdown,
    openSearchResults,
    openSearchResultsSection,
    openAsk,
    setProfileTab,
    setProfileSort,
    setProfileContentType,
    loadMoreProfileActivity,
    openUserProfile,
    setViewedProfileTab,
    setViewedProfileSort,
    setViewedProfileContentType,
    loadMoreViewedProfileActivity,
    toggleTheme,
    logOut,
    canLogOut,
    saveProfile,
    summarize,
    suggest,
    surfaceRelated,
    suggestComposeMeta,
    forumId,
    sessionToken,
    reportScroll,
    goBack,
    clearPendingScroll,
    refreshUnreadCount,
    openShareModal,
    closeShareModal,
    copyShareLink,
    shareThreadWithMembers,
    openReportModal,
    closeReportModal,
    submitReport,
    setNotificationPref,
    openNotificationSettingsModal,
    closeNotificationSettingsModal,
  };
}

// ─── Context ─────────────────────────────────────────────────────────────────

export type ForumStateValue = ReturnType<typeof useForumStateInternal>;

const ForumContext = createContext<ForumStateValue | null>(null);

export function ForumProvider({ children }: { children: ReactNode }) {
  const value = useForumStateInternal();
  return (
    <ForumContext.Provider value={value}>
      {children}
    </ForumContext.Provider>
  );
}

export function useForum(): ForumStateValue {
  const ctx = useContext(ForumContext);
  if (ctx === null) throw new Error('useForum must be used inside ForumProvider');
  return ctx;
}

export type { FeedPost, CommentNodeData, RailItem };
