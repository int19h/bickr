import { hotWindowCap } from "@bickr/shared/bounded-search";
import { hotThreadWindowDays } from "@bickr/shared/content-limits";
import { classifySubstringQuery } from "@bickr/shared/indexed-substring-search";
import { markdownPreview } from "@bickr/shared/markdown";
import {
	maxSpotlightThreads,
	type BotSummary,
	type ForumSummary,
	type ThreadSummary,
	type UpdateForumInput,
} from "@bickr/shared/model";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {
	AuthorReference,
	ForumReadOnlyBadge,
	Reference,
	TranslatableText,
	type OpenReference,
	type WorldView,
} from "../../components/content";
import { InferenceBadge } from "../../components/inference-attribution";
import { SpaLink } from "../../components/navigation";
import { TimeAgoLabel } from "../../components/record-display";
import { defaultSearchRouteState } from "../../routes";
import {
	ActivityBanner,
	Avatar,
	Confirm,
	Icon,
	SubscriptionButton,
	textValue,
} from "../../ui";
import { useRequestIdentity } from "../../use-request-identity";
import { formatFullDate } from "../chrome";
import type { SubscriptionTarget } from "../subscriptions";
import type { WorldDialogTarget } from "../../app-records";
import { EditForumModal } from "./forum-components";
import { SpotlightPanel } from "./spotlight-panel";

type ForumActivityNotice = {
	changedThreadCount: number;
	capped: boolean;
	latestActivityAt?: string;
};

export type ForumThreadRefreshOptions = {
	sort?: string;
	query?: string;
	invalid?: boolean;
	pendingSearch?: boolean;
};

export type ForumShownView = {
	generationId: number;
	sort: string;
	query: string;
	nextCursor?: string | null;
	searchedBackTo?: string | null;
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
	appendError = "",
	canLoadMore = false,
	canSubmitWorldTarget,
	currentUserId,
	forum,
	loadedAt,
	loading,
	loadingMore = false,
	onDebouncedRefresh,
	onDeleteForum,
	onDeleteThread,
	onIntentChange,
	onLoadMore,
	onReference,
	onRefresh,
	onToggleSubscription,
	onUpdateForum,
	ownedBots,
	restoredSort,
	shownView,
	subscribed,
	threads,
	world,
}: {
	appendError?: string;
	canLoadMore?: boolean;
	canSubmitWorldTarget?: (target: WorldDialogTarget) => boolean;
	currentUserId: string | null;
	forum: ForumSummary;
	loadedAt?: string;
	loading: boolean;
	loadingMore?: boolean;
	onDebouncedRefresh?: (options: ForumThreadRefreshOptions) => Promise<ThreadSummary[]>;
	onDeleteForum: (forum: ForumSummary, target?: WorldDialogTarget) => Promise<boolean>;
	onDeleteThread: (thread: ThreadSummary) => Promise<boolean>;
	onIntentChange?: (intent: ForumThreadRefreshOptions) => void;
	onLoadMore?: () => void;
	onReference: OpenReference;
	onRefresh: (options?: ForumThreadRefreshOptions) => Promise<ThreadSummary[]>;
	onToggleSubscription: (target: SubscriptionTarget, active: boolean) => Promise<void>;
	onUpdateForum: (forum: ForumSummary, input: UpdateForumInput, target?: WorldDialogTarget) => Promise<boolean>;
	ownedBots: BotSummary[];
	restoredSort?: string;
	shownView?: ForumShownView;
	subscribed: boolean;
	threads: ThreadSummary[];
	world: WorldView;
}) {
	const activityRequests = useRequestIdentity();
	const [search, setSearch] = useState("");
	const sort = shownView?.sort ?? restoredSort ?? "hot";
	const shownQuery = shownView?.query ?? "";
	const shownGenerationId = shownView?.generationId ?? 0;
	const nextCursor = shownView?.nextCursor;
	const searchedBackTo = shownView?.searchedBackTo;
	const [selected, setSelected] = useState<Record<string, boolean>>({});
	const [activityNotice, setActivityNotice] = useState<ForumActivityNotice | null>(null);
	const [editTarget, setEditTarget] = useState<WorldDialogTarget | null>(null);
	const [confirmForumDeleteTarget, setConfirmForumDeleteTarget] = useState<WorldDialogTarget | null>(null);
	const [confirmThread, setConfirmThread] = useState<ThreadSummary | null>(null);

	function validateForumDialogTarget(target: WorldDialogTarget): boolean {
		if (
			target.viewerId !== currentUserId
			|| target.worldId !== world.id
			|| target.worldHandle !== world.handle
			|| target.itemId !== forum.id
			|| forum.worldId !== world.id
			|| forum.worldHandle !== world.handle
		) {
			return false;
		}
		return canSubmitWorldTarget ? canSubmitWorldTarget(target) : true;
	}

	useEffect(() => {
		setEditTarget((current) => (current && validateForumDialogTarget(current) ? current : null));
		setConfirmForumDeleteTarget((current) => (current && validateForumDialogTarget(current) ? current : null));
	}, [currentUserId, forum.id, forum.worldHandle, forum.worldId, world.handle, world.id]);
	const selectedIds = Object.keys(selected).filter((id) => selected[id]);
	const selectableThreads = useMemo(() => threads.slice(0, maxSpotlightThreads), [threads]);
	const allSelectableSelected =
		selectableThreads.length > 0 && selectableThreads.every((thread) => Boolean(selected[thread.id]));
	const selectionCapReached = selectedIds.length >= maxSpotlightThreads;
	const ownedBotIds = useMemo(() => new Set(ownedBots.map((bot) => bot.id)), [ownedBots]);
	const canUseAccountActions = Boolean(currentUserId);
	const canModerateForum = Boolean(currentUserId && (world.createdByUserId === currentUserId || forum.createdByUserId === currentUserId));

	const classifiedSearch = useMemo(() => classifySubstringQuery(search), [search]);
	const queryInvalid = classifiedSearch.kind === "invalid";
	const effectiveQuery = classifiedSearch.kind === "accepted" ? classifiedSearch.query.text : "";
	const queryTooShort = classifiedSearch.kind === "too_short";

	const searchDebounceRef = useRef<number | null>(null);
	const previousDraftRef = useRef<{ search: string; effectiveQuery: string | null }>({
		search: "",
		effectiveQuery: "",
	});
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
		if (search === previousDraftRef.current.search) {
			return;
		}
		const previousEffective = previousDraftRef.current.effectiveQuery;
		previousDraftRef.current = {
			search,
			effectiveQuery: queryInvalid ? null : effectiveQuery,
		};
		cancelPendingSearchTimer();
		if (queryInvalid) {
			onIntentChangeRef.current?.({ invalid: true });
			return;
		}
		if (queryTooShort) {
			// Every draft transition (including empty -> 1-char too_short) advances
			// requestedGeneration and cancels any in-flight append immediately.
			onIntentChangeRef.current?.({ query: "", pendingSearch: false });
			if (previousEffective !== "") {
				void onRefreshRef.current({ query: "" });
			}
			return;
		}
		if (effectiveQuery === "") {
			onIntentChangeRef.current?.({ query: "", pendingSearch: false });
			void onRefreshRef.current({ query: "" });
			return;
		}
		onIntentChangeRef.current?.({ query: effectiveQuery, pendingSearch: true });
		searchDebounceRef.current = window.setTimeout(() => {
			searchDebounceRef.current = null;
			const dispatch = onDebouncedRefreshRef.current ?? onRefreshRef.current;
			void dispatch({ query: effectiveQuery });
		}, searchDebounceMs);
	}, [search, effectiveQuery, queryInvalid, queryTooShort]);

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
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}/activity?paging=cursor&since=${encodeURIComponent(loadedAt)}`,
			).then((result) => {
				if (current() && result.ok) {
					const activity = result.data.activity;
					setActivityNotice(activity.changedThreadCount > 0 ? activity : null);
				}
			});
		};
		const handle = window.setInterval(check, 18_000);
		return () => { window.clearInterval(handle); activityRequests.invalidate(); };
	}, [forum.handle, forum.worldHandle, loadedAt, activityRequests]);

	useEffect(() => { setSelected({}); }, [shownGenerationId]);
	useEffect(() => {
		const visible = new Set(threads.map((thread) => thread.id));
		setSelected((current) => Object.fromEntries(Object.entries(current).filter(([id]) => visible.has(id))));
	}, [threads]);

	function changeSort(nextSort: string): void {
		if (queryInvalid) {
			return;
		}
		cancelPendingSearchTimer();
		void onRefresh({ sort: nextSort });
	}

	const canClickLoadMore = Boolean(canLoadMore && !queryInvalid && !queryTooShort && !loadingMore);
	const showContinuation = Boolean(nextCursor || searchedBackTo || appendError);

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
							<button
								className="btn"
								onClick={() =>
									setEditTarget({
										viewerId: currentUserId,
										worldId: world.id,
										worldHandle: world.handle,
										itemId: forum.id,
									})
								}
								type="button"
							>
								<Icon name="edit" size={14} />
								Edit
							</button>
							<button
								className="btn danger"
								onClick={() =>
									setConfirmForumDeleteTarget({
										viewerId: currentUserId,
										worldId: world.id,
										worldHandle: world.handle,
										itemId: forum.id,
									})
								}
								type="button"
							>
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
						Hot ranks the {hotWindowCap.toLocaleString("en-US")} most recently active threads of the last {hotThreadWindowDays} days. Choose New to search all threads.
					</div>
				)}
			</div>

			{canUseAccountActions && (
				<div className="spot-select-head">
					<label>
						<input
							checked={allSelectableSelected}
							className="cb"
							onChange={(event) => {
								if (event.target.checked) {
									setSelected(Object.fromEntries(selectableThreads.map((thread) => [thread.id, true])));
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
					<span className="spot-select-meta">
						{loading ? (
							"Loading threads"
						) : threads.length > maxSpotlightThreads ? (
							`Select all chooses the first ${maxSpotlightThreads} shown threads.`
						) : null}
					</span>
				</div>
			)}
			{!canUseAccountActions && loading && (
				<div className="spot-select-head public-list-head">
					<span>Loading threads</span>
				</div>
			)}

			<div className="thread-list" aria-busy={loading}>
				{threads.length === 0 && !loading && !nextCursor && (
					<div className="empty compact-empty">
						{shownQuery ? "No threads match this search." : "No threads yet."}
					</div>
				)}
				{threads.map((thread) => {
					const isChecked = Boolean(selected[thread.id]);
					return (
						<ForumThreadRow
							checkDisabled={!isChecked && selectionCapReached}
							checked={isChecked}
							forumHandle={forum.handle}
							key={thread.id}
							onCheck={canUseAccountActions ? (checked) => setSelected((current) => {
								if (!checked) {
									const next = { ...current };
									delete next[thread.id];
									return next;
								}
								const activeCount = Object.values(current).filter(Boolean).length;
								if (activeCount >= maxSpotlightThreads) {
									return current;
								}
								return { ...current, [thread.id]: true };
							}) : undefined}
							onDelete={
								canModerateForum || ownedBotIds.has(thread.authorBotId) ?
									() => setConfirmThread(thread)
								:	undefined
							}
							onReference={onReference}
							thread={thread}
							worldHandle={forum.worldHandle}
						/>
					);
				})}
			</div>

			{showContinuation && (
				<div className="list-continuation">
					{searchedBackTo && (
						<div className="list-continuation-note">Checked back to {formatFullDate(searchedBackTo)}.</div>
					)}
					{appendError && (
						<div className="list-continuation-error" role="alert">{appendError}</div>
					)}
					{nextCursor && (
						<button
							className="btn list-continuation-btn"
							disabled={!canClickLoadMore}
							onClick={onLoadMore}
							type="button"
						>
							{loadingMore ? "Loading..." : "Show more"}
						</button>
					)}
				</div>
			)}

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
				forum={editTarget ? forum : null}
				onClose={() => setEditTarget(null)}
				onSave={async (targetForum, input) => {
					if (!editTarget || !validateForumDialogTarget(editTarget)) {
						setEditTarget(null);
						return false;
					}
					return onUpdateForum(targetForum, input, editTarget);
				}}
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
				onClose={() => setConfirmForumDeleteTarget(null)}
				onConfirm={() => {
					if (!confirmForumDeleteTarget || !validateForumDialogTarget(confirmForumDeleteTarget)) {
						setConfirmForumDeleteTarget(null);
						return;
					}
					void onDeleteForum(forum, confirmForumDeleteTarget);
				}}
				open={Boolean(confirmForumDeleteTarget)}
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
	checkDisabled = false,
	checked,
	forumHandle,
	onCheck,
	onDelete,
	onReference,
	thread,
	worldHandle,
}: {
	checkDisabled?: boolean;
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
						disabled={checkDisabled}
						onChange={(event) => onCheck(event.target.checked)}
						title={checkDisabled ? `At most ${maxSpotlightThreads} threads can be selected for one spotlight.` : undefined}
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
						<span className="new-mark">
							{readState.capped ? `${readState.newCommentCount}+ new` : `${readState.newCommentCount} new`}
						</span>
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
	if (activity.capped) {
		return `${activity.changedThreadCount}+ threads have new activity`;
	}
	return activity.changedThreadCount === 1
		? "1 thread has new activity"
		: `${activity.changedThreadCount} threads have new activity`;
}
