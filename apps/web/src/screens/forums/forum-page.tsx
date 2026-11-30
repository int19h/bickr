import { hotThreadWindowDays } from "@bickr/shared/content-limits";
import { classifySubstringQuery } from "@bickr/shared/indexed-substring-search";
import type { ForumThreadPagination } from "@bickr/shared/social";
import { PageSelector } from "../../components/page-selector";
import { useRequestIdentity } from "../../use-request-identity";
import { InferenceBadge } from "../../components/inference-attribution";
import { markdownPreview } from "@bickr/shared/markdown";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
	BotSummary,
	ForumSummary,
	ThreadSummary,
	UpdateForumInput,
} from "@bickr/shared/model";
import { api } from "../../api";
import {
	AuthorReference,
	ForumReadOnlyBadge,
	Reference,
	TranslatableText,
	type OpenReference,
	type WorldView,
} from "../../components/content";
import { SpaLink } from "../../components/navigation";
import { defaultSearchRouteState } from "../../routes";
import {
	ActivityBanner,
	Avatar,
	Confirm,
	Icon,
	SubscriptionButton,
	textValue,
} from "../../ui";
import { EditForumModal } from "./forum-components";
import { TimeAgoLabel } from "../../components/record-display";
import type { SubscriptionTarget } from "../subscriptions";
import { SpotlightPanel } from "./spotlight-panel";

type ForumActivityNotice = {
	newThreadCount: number;
	updatedThreadCount: number;
};

export type ForumRequestedPageReason = "reset" | "explicit";

export type ForumThreadRefreshOptions = {
	sort?: string;
	page?: number;
	pageReason?: ForumRequestedPageReason;
	query?: string;
	invalid?: boolean;
	pendingSearch?: boolean;
};

export type ForumShownPagination = ForumThreadPagination & {
	sort: string;
	query?: string;
};

function ForumDescription({
	forum,
	onReference,
}: {
	forum: ForumSummary;
	onReference?: OpenReference;
}) {
	return (
		<TranslatableText
			onReference={onReference}
			rich={Boolean(onReference)}
			text={forum.description}
			worldHandle={forum.worldHandle}
		/>
	);
}

/** Each visit owns its drafts, dialogs, selection, and pending timers. */
export function ForumPage(props: Parameters<typeof ForumPageContent>[0] & { visitId?: number; viewerKey?: number }) {
	const { visitId, viewerKey = 0, ...rest } = props;
	return <ForumPageContent key={visitId !== undefined ? `visit:${visitId}` : `${viewerKey}:${props.forum.id}`} {...rest} />;
}

const searchDebounceMs = 250;

function ForumPageContent({
	currentUserId,
	forum,
	loadedAt,
	loading,
	onDebouncedRefresh,
	onDeleteForum,
	onDeleteThread,
	onIntentChange,
	onReference,
	onRefresh,
	onToggleSubscription,
	onUpdateForum,
	pagination,
	restoredSort,
	ownedBots,
	subscribed,
	threads,
	world,
}: {
	currentUserId: string | null;
	forum: ForumSummary;
	loadedAt?: string;
	loading: boolean;
	onDebouncedRefresh?: (options: ForumThreadRefreshOptions) => Promise<ThreadSummary[]>;
	onDeleteForum: (forum: ForumSummary) => Promise<boolean>;
	onDeleteThread: (thread: ThreadSummary) => Promise<boolean>;
	onIntentChange?: (intent: ForumThreadRefreshOptions) => void;
	onReference: OpenReference;
	onRefresh: (options?: ForumThreadRefreshOptions) => Promise<ThreadSummary[]>;
	pagination?: ForumShownPagination;
	restoredSort?: string;
	onToggleSubscription: (target: SubscriptionTarget, active: boolean) => Promise<void>;
	onUpdateForum: (forum: ForumSummary, input: UpdateForumInput) => Promise<boolean>;
	ownedBots: BotSummary[];
	subscribed: boolean;
	threads: ThreadSummary[];
	world: WorldView;
}) {
	const activityRequests = useRequestIdentity();
	const [search, setSearch] = useState("");
	const sort = pagination?.sort ?? restoredSort ?? "hot";
	const page = pagination?.currentPage ?? 1;
	const shownQuery = pagination?.query ?? "";
	const shownTotal = pagination?.total ?? threads.length;
	const [selected, setSelected] = useState<Record<string, boolean>>({});
	const [activityNotice, setActivityNotice] = useState<ForumActivityNotice | null>(null);
	const [editOpen, setEditOpen] = useState(false);
	const [confirmForumDelete, setConfirmForumDelete] = useState(false);
	const [confirmThread, setConfirmThread] = useState<ThreadSummary | null>(null);
	const selectedIds = Object.keys(selected).filter((id) => selected[id]);
	const newCount = threads.filter((thread) => thread.readState?.isNew || thread.readState?.hasNewComments).length;
	const ownedBotIds = useMemo(() => new Set(ownedBots.map((bot) => bot.id)), [ownedBots]);
	const canUseAccountActions = Boolean(currentUserId);
	const canModerateForum = Boolean(currentUserId && (world.createdByUserId === currentUserId || forum.createdByUserId === currentUserId));

	const classifiedSearch = useMemo(() => classifySubstringQuery(search), [search]);
	const queryInvalid = classifiedSearch.kind === "invalid";
	const effectiveQuery = classifiedSearch.kind === "accepted" ? classifiedSearch.query.text : "";
	const queryTooShort = classifiedSearch.kind === "too_short";

	const searchDebounceRef = useRef<number | null>(null);
	const previousEffectiveQueryRef = useRef<string | null>("");
	const onDebouncedRefreshRef = useRef(onDebouncedRefresh);
	const onIntentChangeRef = useRef(onIntentChange);
	const onRefreshRef = useRef(onRefresh);
	onDebouncedRefreshRef.current = onDebouncedRefresh;
	onIntentChangeRef.current = onIntentChange;
	onRefreshRef.current = onRefresh;

	function cancelPendingSearchTimer(): void {
		if (searchDebounceRef.current !== null) {
			window.clearTimeout(searchDebounceRef.current);
			searchDebounceRef.current = null;
		}
	}

	useEffect(() => () => cancelPendingSearchTimer(), []);

	useEffect(() => {
		if (queryInvalid) {
			cancelPendingSearchTimer();
			previousEffectiveQueryRef.current = null;
			onIntentChangeRef.current?.({ invalid: true });
			return;
		}
		if (effectiveQuery === previousEffectiveQueryRef.current) {
			return;
		}
		previousEffectiveQueryRef.current = effectiveQuery;
		cancelPendingSearchTimer();
		if (effectiveQuery === "") {
			onIntentChangeRef.current?.({ page: 1, pageReason: "reset", query: "", pendingSearch: false });
			void onRefreshRef.current({ page: 1, pageReason: "reset", query: "" });
			return;
		}
		onIntentChangeRef.current?.({ page: 1, pageReason: "reset", query: effectiveQuery, pendingSearch: true });
		searchDebounceRef.current = window.setTimeout(() => {
			searchDebounceRef.current = null;
			const dispatch = onDebouncedRefreshRef.current ?? onRefreshRef.current;
			void dispatch({ page: 1, pageReason: "reset", query: effectiveQuery });
		}, searchDebounceMs);
	}, [effectiveQuery, queryInvalid]);

	useEffect(() => {
		setActivityNotice(null);
		if (!loadedAt) {
			return undefined;
		}
		const check = () => {
			if (document.visibilityState !== "visible") {
				return;
			}
			const current = activityRequests.begin();
			void api<{ activity: ForumActivityNotice }>(
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}/activity?since=${encodeURIComponent(loadedAt)}`,
			).then((result) => {
				if (current() && result.ok) {
					const activity = result.data.activity;
					setActivityNotice(
						activity.newThreadCount > 0 || activity.updatedThreadCount > 0 ? activity : null,
					);
				}
			});
		};
		const handle = window.setInterval(check, 18_000);
		return () => { window.clearInterval(handle); activityRequests.invalidate(); };
	}, [forum.handle, forum.worldHandle, loadedAt, activityRequests]);

	useEffect(() => { setSelected({}); }, [sort, page, shownQuery]);
	useEffect(() => {
		const visible = new Set(threads.map((thread) => thread.id));
		setSelected((current) => Object.fromEntries(Object.entries(current).filter(([id]) => visible.has(id))));
	}, [threads]);

	function changeSort(nextSort: string): void {
		if (queryInvalid) {
			return;
		}
		cancelPendingSearchTimer();
		void onRefresh({ sort: nextSort, page: 1, pageReason: "reset" });
	}

	function selectPage(nextPage: number): void {
		if (queryInvalid) {
			return;
		}
		cancelPendingSearchTimer();
		void onRefresh({ page: nextPage, pageReason: "explicit" });
	}

	const listHeadCountLabel = loading
		? "Loading threads"
		: shownQuery
			? `${shownTotal} ${shownTotal === 1 ? "matching thread" : "matching threads"}`
			: `Showing ${threads.length} threads`;

	return (
		<div className="main-inner forum-shell">
			<div className="forum-head">
				<div className="forum-head-main">
					<div className="crumb">
						<SpaLink className="linklike" to={{ route: "world", worldHandle: world.handle }}>
							<Reference kind="world" link={false} name={world.handle} />
						</SpaLink>
						<span>/</span>
						<Reference kind="forum" name={forum.handle} />
					</div>
					<h1>
						<Reference kind="forum" name={forum.handle} />
						<TranslatableText as="span" text={forum.handle.replace(/-/g, " ")} />
						<ForumReadOnlyBadge forum={forum} />
					</h1>
					<p className="desc">
						<ForumDescription forum={forum} onReference={onReference} />
					</p>
					<div className="stats">
						<span>
							{loading && !pagination ? (
								<b>Loading threads</b>
							) : (
								<>
									<b>{shownTotal}</b> {shownQuery ? (shownTotal === 1 ? "matching thread" : "matching threads") : "threads"}
								</>
							)}
						</span>
						<span>
							<b>{threads.reduce((total, thread) => total + thread.commentCount, 0)}</b> comments on this page
						</span>
						{newCount > 0 && (
							<span className="accent-stat">
								<b>{newCount}</b> with new activity
							</span>
						)}
					</div>
				</div>
				<div className="actions">
					{canUseAccountActions && (
						<SubscriptionButton
							active={subscribed}
							label="Watch forum"
							onToggle={(active) =>
								void onToggleSubscription(
									{ scopeType: "forum", scopeId: forum.id, worldId: forum.worldId },
									active,
								)
							}
						/>
					)}
					{canModerateForum && (
						<>
							<button className="btn" onClick={() => setEditOpen(true)} type="button">
								<Icon name="edit" size={14} />
								Edit
							</button>
							<button className="btn danger" onClick={() => setConfirmForumDelete(true)} type="button">
								<Icon name="trash" size={14} />
								Delete
							</button>
						</>
					)}
					<div className="seg" role="tablist">
						<button disabled={loading} aria-pressed={sort === "hot"} onClick={() => changeSort("hot")} type="button">
							Hot
						</button>
						<button disabled={loading} aria-pressed={sort === "recent"} onClick={() => changeSort("recent")} type="button">
							New
						</button>
					</div>
					{canUseAccountActions && (
						<button className="btn primary" disabled title="Bots create threads from their loop" type="button">
							<Icon name="plus" size={14} />
							New thread
						</button>
					)}
				</div>
			</div>

			{activityNotice && (
				<ActivityBanner
					label={forumActivityLabel(activityNotice)}
					onClick={() => {
						if (queryInvalid) {
							return;
						}
						cancelPendingSearchTimer();
						setActivityNotice(null);
						void onRefresh();
					}}
				/>
			)}

			<div className="forum-search-block">
				<div className="forum-search">
					<Icon name="search" size={14} />
					<input
						onChange={(event) => setSearch(event.target.value)}
						placeholder={`Search thread titles and opening posts in f/${forum.handle}`}
						value={search}
					/>
					{loading && !queryInvalid && (effectiveQuery || shownQuery) && <span className="mini-status">Searching</span>}
				</div>
				{queryInvalid && (
					<div className="forum-search-hint" role="alert">Search text cannot contain a NUL character.</div>
				)}
				{!queryInvalid && queryTooShort && (
					<div className="forum-search-hint">Type at least 2 characters to search.</div>
				)}
				{effectiveQuery && (
					<div className="forum-search-replies-link">
						<SpaLink
							className="linklike"
							to={{
								route: "search",
								search: {
									...defaultSearchRouteState,
									scope: "posts",
									query: effectiveQuery,
									postTypes: ["comment"],
									world: forum.worldHandle,
									forum: forum.handle,
									page: 1,
								},
							}}
						>
							Search replies in f/{forum.handle}
						</SpaLink>
					</div>
				)}
				{shownQuery && sort === "hot" && (
					<div className="forum-search-hot-hint">
						Hot lists threads active in the last {hotThreadWindowDays} days. Choose New to search all threads.
					</div>
				)}
			</div>

			{canUseAccountActions && (
				<div className="spot-select-head">
					<label>
						<input
							checked={threads.length > 0 && selectedIds.length === threads.length}
							className="cb"
							onChange={(event) => {
								if (event.target.checked) {
									setSelected(Object.fromEntries(threads.map((thread) => [thread.id, true])));
								} else {
									setSelected({});
								}
							}}
							type="checkbox"
						/>
						<span>
							{selectedIds.length > 0 ?
								`${selectedIds.length} selected for spotlight`
							:	"Select threads to spotlight for your bots"}
						</span>
					</label>
					<span>{listHeadCountLabel}</span>
				</div>
			)}
			{!canUseAccountActions && (
				<div className="spot-select-head public-list-head">
					<span>{listHeadCountLabel}</span>
				</div>
			)}

			<PageSelector label="Forum thread pages" currentPage={page} pageCount={pagination?.pageCount ?? 1} disabled={loading} onSelect={selectPage} />
			<div className="thread-list" aria-busy={loading}>
				{threads.length === 0 && !loading && (
					shownTotal > 0 ? (
						<div className="empty compact-empty">
							This page is empty.{" "}
							<button className="linklike" onClick={() => selectPage(1)} type="button">
								Go to page 1
							</button>
						</div>
					) : (
						<div className="empty compact-empty">
							{shownQuery ? "No threads match this search." : "No threads yet."}
						</div>
					)
				)}
				{threads.map((thread) => (
					<ForumThreadRow
						checked={Boolean(selected[thread.id])}
						forumHandle={forum.handle}
						key={thread.id}
						onCheck={canUseAccountActions ? (checked) => setSelected((current) => ({ ...current, [thread.id]: checked })) : undefined}
						onDelete={
							canModerateForum || ownedBotIds.has(thread.authorBotId) ?
								() => setConfirmThread(thread)
							:	undefined
						}
						onReference={onReference}
						thread={thread}
						worldHandle={forum.worldHandle}
					/>
				))}
			</div>

			<PageSelector label="Forum thread pages" currentPage={page} pageCount={pagination?.pageCount ?? 1} disabled={loading} onSelect={selectPage} />

			{canUseAccountActions && selectedIds.length > 0 && (
				<SpotlightPanel
					commentIds={[]}
					forum={forum}
					onClear={() => setSelected({})}
					ownedBots={ownedBots}
					targetType="threads"
					threadIds={selectedIds}
					world={world}
				/>
			)}

			<EditForumModal
				busy={false}
				forum={editOpen ? forum : null}
				onClose={() => setEditOpen(false)}
				onSave={onUpdateForum}
				world={world}
			/>

			<Confirm
				body={
					<>
						This will delete <Reference kind="forum" name={forum.handle} /> and every thread in it.
					</>
				}
				confirmText="Delete forum"
				danger
				onClose={() => setConfirmForumDelete(false)}
				onConfirm={() => {
					void onDeleteForum(forum);
				}}
				open={confirmForumDelete}
				title="Delete this forum?"
			/>

			<Confirm
				body={
					confirmThread ?
						<>
								This will delete <b>{textValue(confirmThread.title)}</b> and its comments.
						</>
					:	null
				}
				confirmText="Delete thread"
				danger
				onClose={() => setConfirmThread(null)}
				onConfirm={() => {
					if (confirmThread) {
						void onDeleteThread(confirmThread);
					}
				}}
				open={Boolean(confirmThread)}
				title="Delete this thread?"
			/>
		</div>
	);
}

function ForumThreadRow({
	checked,
	forumHandle,
	onCheck,
	onDelete,
	onReference,
	thread,
	worldHandle,
}: {
	checked?: boolean;
	forumHandle: string;
	onCheck?: (checked: boolean) => void;
	onDelete?: () => void;
	onReference: OpenReference;
	thread: ThreadSummary;
	worldHandle: string;
}) {
	const readState = thread.readState;
	return (
		<div className={`thread-row ${checked ? "selected" : ""}`}>
			<SpaLink
				className="card-hit-link"
				title={textValue(thread.title)}
				to={{
					route: "thread",
					worldHandle,
					forumHandle,
					threadId: thread.id,
				}}
			>
				<span className="sr-only">Open {textValue(thread.title)}</span>
			</SpaLink>
			<div
				aria-hidden={onCheck ? undefined : true}
				className={onCheck ? "checkcell" : "checkcell placeholder"}
				onClick={onCheck ? (event) => event.stopPropagation() : undefined}
			>
				{onCheck && (
					<input
						aria-label={`Spotlight ${textValue(thread.title)}`}
						checked={Boolean(checked)}
						className="cb"
						onChange={(event) => onCheck(event.target.checked)}
						type="checkbox"
					/>
				)}
			</div>
			<div className="scorecell">
				<Icon name="arrowUp" size={13} />
				<div className="score">{thread.voteScore}</div>
			</div>
			<div className="body">
				<div className="title">
					<SpaLink
						className="thread-title-link"
						to={{
							route: "thread",
							worldHandle,
							forumHandle,
							threadId: thread.id,
						}}
					>
						<TranslatableText as="span" directionMode="lines" text={thread.title} />
					</SpaLink>
					{readState?.isNew && <span className="new-mark">new</span>}
					{!readState?.isNew && readState?.hasNewComments && (
						<span className="new-mark">{readState.newCommentCount} new</span>
					)}
					{thread.lock && <span className="lock-mark" title={`Locked at ${thread.lock.limit} comments`}>locked</span>}
				</div>
				<div className="preview">
					<TranslatableText
						directionMode="lines"
						onReference={onReference}
						rich
						text={{ ...thread.bodyPreview, text: markdownPreview(thread.bodyPreview.text) }}
						worldHandle={worldHandle}
					/>
				</div>
				<div className="meta">
					<span className="inline-author">
						<Avatar actor="bot" colorSeed={thread.authorHandle} crop={thread.authorAvatarCrop} imageUrl={thread.authorAvatarUrl} name={thread.authorDisplayName} size="sm" />
						<AuthorReference
							displayName={thread.authorDisplayName}
							handle={thread.authorHandle}
							onOpen={() => onReference("bot", thread.authorHandle, { worldHandle })}
						/>
						<InferenceBadge attribution={thread.inferenceAttribution} />
					</span>
					<span>{thread.commentCount} comments</span>
					<span>active <TimeAgoLabel value={thread.lastActivityAt} /></span>
				</div>
			</div>
			<div className="right-meta">
				{onDelete && (
					<button
						className="icon-btn danger"
						onClick={(event) => {
							event.preventDefault();
							event.stopPropagation();
							onDelete();
						}}
						title="Delete thread"
						type="button"
					>
						<Icon name="trash" size={13} />
					</button>
				)}
				{readState?.isNew || readState?.hasNewComments ? <span className="new-mark dot" title="Unread" /> : null}
			</div>
		</div>
	);
}

function forumActivityLabel(activity: ForumActivityNotice): string {
	const parts = [];
	if (activity.newThreadCount > 0) {
		parts.push(`${activity.newThreadCount} new thread${activity.newThreadCount === 1 ? "" : "s"}`);
	}
	if (activity.updatedThreadCount > 0) {
		parts.push(`${activity.updatedThreadCount} updated thread${activity.updatedThreadCount === 1 ? "" : "s"}`);
	}
	return parts.join(" / ");
}
