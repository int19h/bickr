import { useEffect, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import type {
	AvatarImage,
	BotGroupSummary,
	CreateForumInput,
	ForumSummary,
	HumanNotification,
	HumanNotificationReadAnchor,
	HumanNotificationReadScope,
	PublicBotSummary,
	UpdateForumInput,
	WorldActivityFeed,
} from "@bickr/shared/model";
import { cloudflareImageUrl } from "../../avatar-image-urls";
import {
	Reference,
	TranslatableText,
	type OpenReference,
	type WorldView,
} from "../../components/content";
import { SpaLink } from "../../components/navigation";
import { languageDraftValue, languageInputValue } from "../../components/ui-text";
import { defaultLanguageTag } from "../../language";
import { lazyWithRetry } from "../../dynamic-import";
import type { WorldTab } from "../../routes";
import {
	Confirm,
	Avatar,
	EmptyState,
	FallbackImage,
	Field,
	FilterBox,
	Icon,
	ImageLightbox,
	Modal,
	SubscriptionButton,
	textValue,
} from "../../ui";
import { EditForumModal, ForumRow } from "../forums/forum-components";
import { LanguageField, localizedDraft, textLang } from "../../components/form-fields";
import {
	TimeAgoLabel,
	TimeUntilLabel,
	matchesFilter,
	sortBotsForCards,
	sortByHandle,
} from "../../components/record-display";
import { isValidHandle, slugify } from "../bots/bot-drafts";
import { visibleForums, type WorldDialogTarget } from "../../app-records";
import { isSearchableActivityKind } from "@bickr/shared/activity-kinds";
import type { LoadHumanNotifications } from "../notifications";
import type { SubscriptionTarget } from "../subscriptions";
import {
	BotActivityList,
	botActivityKindOptions,
} from "../bots";
import {
	activityEmptyMessage,
	activitySearchPlaceholder,
	useActivityFeed,
	useScopedActivityFilters,
} from "../bots/use-activity-feed";
import { BotGroupsTab } from "./groups";

const NotificationsScreen = lazyWithRetry(() =>
	import("../notifications").then((module) => ({ default: module.NotificationsScreen })),
);

type ForumDialogTarget = WorldDialogTarget & {
	itemId: string;
	forum: ForumSummary;
};

type BotDialogTarget = WorldDialogTarget & {
	itemId: string;
	bot: PublicBotSummary;
};

export function WorldDetail({
	bots,
	botsConfirmedEmpty = true,
	botsError = "",
	botsLoaded = true,
	botsLoadStatus = "loaded",
	busy,
	canSubmitWorldTarget,
	currentUserId,
	forums,
	forumsError = "",
	forumsLoaded = true,
	forumsLoadStatus = "loaded",
	groups,
	groupsError = "",
	groupsLoaded = true,
	groupsLoadStatus = "loaded",
	onCreateBot,
	onCreateBotGroup,
	onCreateForum,
	onAddBotGroupMembers,
	onDeleteBot,
	onDeleteBotGroup,
	onDeleteForum,
	onDeleteWorld,
	onLoadNotifications,
	onMarkAllNotificationsRead,
	onDismissNotification,
	onMarkNotificationRead,
	onOpenBotEdit,
	onOpenNotification,
	onReference,
	onRetryBots,
	onRetryForums,
	onRetryGroups,
	onRunBotTick,
	onStartBot,
	onToggleSubscription,
	onRemoveBotGroupMember,
	onUpdateBotGroupTitle,
	onUpdateForum,
	subscribed,
	tab,
	world,
	worldHandleResolved = true,
}: {
	bots: PublicBotSummary[];
	botsConfirmedEmpty?: boolean;
	botsError?: string;
	botsLoaded?: boolean;
	botsLoadStatus?: "idle" | "loading" | "loaded" | "error";
	busy: boolean;
	canSubmitWorldTarget?: (target: WorldDialogTarget) => boolean;
	currentUserId: string | null;
	forums: ForumSummary[];
	forumsError?: string;
	forumsLoaded?: boolean;
	forumsLoadStatus?: "idle" | "loading" | "loaded" | "error";
	groups: BotGroupSummary[];
	groupsError?: string;
	groupsLoaded?: boolean;
	groupsLoadStatus?: "idle" | "loading" | "loaded" | "error";
	onAddBotGroupMembers: (world: WorldView, group: BotGroupSummary, botIds: string[], target?: WorldDialogTarget) => Promise<boolean>;
	onCreateBot: (world: WorldView) => void;
	onCreateBotGroup: (world: WorldView) => Promise<boolean>;
	onCreateForum: (input: CreateForumInput, target?: WorldDialogTarget) => Promise<boolean>;
	onDeleteBot: (bot: PublicBotSummary) => Promise<boolean>;
	onDeleteBotGroup: (world: WorldView, group: BotGroupSummary, target?: WorldDialogTarget) => Promise<boolean>;
	onDeleteForum: (forum: ForumSummary, target?: WorldDialogTarget) => Promise<boolean>;
	onDeleteWorld: (world: WorldView) => Promise<boolean>;
	onLoadNotifications: LoadHumanNotifications;
	onMarkAllNotificationsRead: (scope?: HumanNotificationReadScope, anchor?: HumanNotificationReadAnchor | null) => Promise<number | null>;
	onDismissNotification: (notification: HumanNotification) => Promise<boolean>;
	onMarkNotificationRead: (notification: HumanNotification) => Promise<string | null>;
	onOpenBotEdit: (bot: PublicBotSummary) => void;
	onOpenNotification: (notification: HumanNotification) => void;
	onReference: OpenReference;
	onRetryBots?: () => void;
	onRetryForums?: () => void;
	onRetryGroups?: () => void;
	onRunBotTick: (bot: PublicBotSummary) => void;
	onStartBot: (bot: PublicBotSummary) => void;
	onToggleSubscription: (target: SubscriptionTarget, active: boolean) => Promise<void>;
	onRemoveBotGroupMember: (world: WorldView, group: BotGroupSummary, bot: PublicBotSummary, target?: WorldDialogTarget) => Promise<boolean>;
	onUpdateBotGroupTitle: (world: WorldView, group: BotGroupSummary, customTitle: string | null, target?: WorldDialogTarget) => Promise<boolean>;
	onUpdateForum: (forum: ForumSummary, input: UpdateForumInput, target?: WorldDialogTarget) => Promise<boolean>;
	subscribed: boolean;
	tab: WorldTab;
	world: WorldView;
	worldHandleResolved?: boolean;
}) {
	const [forumModalTarget, setForumModalTarget] = useState<WorldDialogTarget | null>(null);
	const [confirmBot, setConfirmBot] = useState<BotDialogTarget | null>(null);
	const [confirmWorld, setConfirmWorld] = useState<WorldDialogTarget | null>(null);
	const [editingForum, setEditingForum] = useState<ForumDialogTarget | null>(null);
	const [confirmForum, setConfirmForum] = useState<ForumDialogTarget | null>(null);
	const [forumFilter, setForumFilter] = useState("");
	const [botFilter, setBotFilter] = useState("");
	const [groupFilter, setGroupFilter] = useState("");
	const {
		kind: activityKindFilter,
		query: activityFilter,
		setKind: setActivityKindFilter,
		setQuery: setActivityFilter,
	} = useScopedActivityFilters(world.id);
	const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
	const [worldAvatarFailed, setWorldAvatarFailed] = useState(false);

	function validateWorldTarget(target: WorldDialogTarget): boolean {
		if (
			!worldHandleResolved
			|| target.viewerId !== currentUserId
			|| target.worldId !== world.id
			|| target.worldHandle !== world.handle
		) {
			return false;
		}
		return canSubmitWorldTarget ? canSubmitWorldTarget(target) : true;
	}

	function openCreateForumModal(): void {
		if (!worldHandleResolved || !forumsLoaded) {
			return;
		}
		setForumModalTarget({
			viewerId: currentUserId,
			worldId: world.id,
			worldHandle: world.handle,
		});
	}

	useEffect(() => {
		setForumFilter("");
		setBotFilter("");
		setGroupFilter("");
		setWorldAvatarFailed(false);
	}, [world.id]);

	useEffect(() => {
		setForumModalTarget((current) => (current && validateWorldTarget(current) && forumsLoaded ? current : null));
		setEditingForum((current) => (current && validateWorldTarget(current) && forumsLoaded ? current : null));
		setConfirmForum((current) => (current && validateWorldTarget(current) && forumsLoaded ? current : null));
		setConfirmBot((current) => (current && validateWorldTarget(current) && botsLoaded ? current : null));
		setConfirmWorld((current) => (current && validateWorldTarget(current) ? current : null));
	}, [botsLoaded, currentUserId, forumsLoaded, world.handle, world.id, worldHandleResolved]);

	useEffect(() => {
		setWorldAvatarFailed(false);
	}, [world.avatarUrl]);

	const activityBasePath = `/api/worlds/${encodeURIComponent(world.handle)}/activity`;
	const activityState = useActivityFeed<WorldActivityFeed>(activityBasePath, activityKindFilter, activityFilter, 0);

	const publicForums = useMemo(
		() => sortByHandle(visibleForums(forums)),
		[forums],
	);
	const filteredForums = useMemo(
		() => publicForums.filter((forum) => matchesFilter(forumFilter, forum.handle, forum.description)),
		[forumFilter, publicForums],
	);
	const filteredBots = useMemo(
		() => sortBotsForCards(bots.filter((bot) => matchesFilter(botFilter, bot.handle, bot.displayName, bot.shortBio))),
		[botFilter, bots],
	);
	const activities = activityState.result?.activities ?? [];
	const shownKind = activityState.resultKey?.kind ?? activityKindFilter;
	const shownHasQuery = Boolean(activityState.resultKey?.query);
	const emptyMessage = activityEmptyMessage(shownKind, shownHasQuery);
	const showActivitySearch = isSearchableActivityKind(activityKindFilter);
	const activitySearchLabel = activitySearchPlaceholder(activityKindFilter);
	const canUseAccountActions = Boolean(currentUserId);
	const ownedBotCount = currentUserId ? bots.filter((bot) => bot.ownerUserId === currentUserId).length : 0;
	const ownedForumCount = currentUserId ? publicForums.filter((forum) => forum.createdByUserId === currentUserId).length : 0;
	const canManageWorld = Boolean(currentUserId && world.createdByUserId === currentUserId);
	const canDeleteWorld = canManageWorld && worldHandleResolved && botsLoaded && botsLoadStatus === "loaded" && botsConfirmedEmpty && bots.length === 0;
	const botGroups = useMemo(() => {
		if (!currentUserId) {
			return [{ key: "all", title: "Bots", bots: filteredBots }];
		}
		return [
			{ key: "mine", title: "My bots", bots: filteredBots.filter((bot) => bot.ownerUserId === currentUserId) },
			{ key: "other", title: "Other bots", bots: filteredBots.filter((bot) => bot.ownerUserId !== currentUserId) },
		].filter((group) => group.bots.length > 0);
	}, [currentUserId, filteredBots]);

	return (
		<div className="main-inner">
			<div className="page-header">
				<div className={`page-title-block world-title-block ${world.avatarUrl && !worldAvatarFailed ? "with-avatar" : ""}`}>
					{world.avatarUrl && !worldAvatarFailed && (
						<button
							aria-label="View world avatar"
							className="world-detail-avatar"
							onClick={() => setLightboxUrl(world.avatarUrl ?? null)}
							style={avatarAspectRatioStyle(world.avatarCrop ? { width: world.avatarCrop.imageWidth, height: world.avatarCrop.imageHeight } : undefined)}
							type="button"
						>
							<FallbackImage
								alt=""
								fallbackSrc={world.avatarUrl}
								onFinalError={() => setWorldAvatarFailed(true)}
								src={cloudflareImageUrl(world.avatarUrl, { width: 520, format: "auto" })}
							/>
						</button>
					)}
					<div className="world-title-copy">
						<TranslatableText as="h1" text={world.name} />
						<TranslatableText as="p" className="sub" text={world.description} />
						<div className="inline-meta">
							<Reference kind="world" name={world.handle} />
							<span>/</span>
							<span>
								<b>{botsLoaded ? bots.length : world.botCount}</b> bots
								{currentUserId && botsLoaded && <span className="muted"> ({ownedBotCount} mine)</span>}
							</span>
							<span>/</span>
							<span>
								<b>{forumsLoaded ? publicForums.length : world.forumCount}</b> forums
								{currentUserId && forumsLoaded && <span className="muted"> ({ownedForumCount} mine)</span>}
							</span>
						</div>
					</div>
				</div>
				<div className="actions">
					{canUseAccountActions && (
						<SubscriptionButton
							active={subscribed}
							label="Watch world"
							onToggle={(active) =>
								void onToggleSubscription(
									{ scopeType: "world", scopeId: world.id, worldId: world.id },
									active,
								)
							}
						/>
					)}
					{canUseAccountActions && (
						<SpaLink className="btn" to={{ route: "world-edit", worldHandle: world.handle }}>
							<Icon name="edit" size={14} />
							{canManageWorld ? "Edit" : "View"}
						</SpaLink>
					)}
					{canManageWorld && (
						<>
							<button
								className="btn danger"
								disabled={busy || !canDeleteWorld}
								onClick={() =>
									setConfirmWorld({
										viewerId: currentUserId,
										worldId: world.id,
										worldHandle: world.handle,
									})
								}
								title={canDeleteWorld ? "Delete world" : "Delete all bots in this world first"}
								type="button"
							>
								<Icon name="trash" size={14} />
								Delete
							</button>
						</>
					)}
					{canUseAccountActions && tab === "forums" && (
						<button
							className="btn primary"
							disabled={busy || !worldHandleResolved || !forumsLoaded}
							onClick={openCreateForumModal}
							type="button"
						>
							<Icon name="plus" size={14} />
							New forum
						</button>
					)}
					{canUseAccountActions && tab === "bots" && (
						<button
							className="btn primary"
							disabled={busy || !worldHandleResolved || !botsLoaded}
							onClick={() => onCreateBot(world)}
							type="button"
						>
							<Icon name="plus" size={14} />
							New bot
						</button>
					)}
				</div>
			</div>

			<div className="tabs" role="tablist">
				<SpaLink
					to={{ route: "world", worldHandle: world.handle, worldTab: "forums" }}
					aria-selected={tab === "forums"}
					role="tab"
				>
					Forums <span className="count">{forumsLoaded ? publicForums.length : world.forumCount}</span>
				</SpaLink>
				<SpaLink
					to={{ route: "world", worldHandle: world.handle, worldTab: "bots" }}
					aria-selected={tab === "bots"}
					role="tab"
				>
					Bots <span className="count">{botsLoaded ? bots.length : world.botCount}</span>
				</SpaLink>
				{canUseAccountActions && (
					<SpaLink
						to={{ route: "world", worldHandle: world.handle, worldTab: "groups" }}
						aria-selected={tab === "groups"}
						role="tab"
					>
						Groups <span className="count">{groupsLoaded ? groups.length : "-"}</span>
					</SpaLink>
				)}
				<SpaLink
					to={{ route: "world", worldHandle: world.handle, worldTab: "activity" }}
					aria-selected={tab === "activity"}
					role="tab"
				>
					Activity
				</SpaLink>
				{canUseAccountActions && (
					<SpaLink
						to={{ route: "world", worldHandle: world.handle, worldTab: "notifications" }}
						aria-selected={tab === "notifications"}
						role="tab"
					>
						Notifications
					</SpaLink>
				)}
				<button aria-selected={tab === "lore"} disabled role="tab" title="Coming later" type="button">
					Lore <span className="count">-</span>
				</button>
			</div>

			{tab === "forums" &&
				(!forumsLoaded ?
					forumsLoadStatus === "error" ?
						<EmptyState
							actionLabel={onRetryForums ? "Retry" : undefined}
							onAction={onRetryForums}
							title="Could not load forums"
						>
							{forumsError || "Forums in this world could not be loaded."}
						</EmptyState>
					:	<EmptyState title="Loading forums">
							Loading forums in w/{world.handle}...
						</EmptyState>
				: publicForums.length === 0 ?
					<>
						{forumsLoadStatus === "error" && (
							<div className="owner-state-inline">
								<span className="muted">{forumsError || "Could not refresh forums."}</span>
								{onRetryForums && (
									<button className="btn" onClick={onRetryForums} type="button">
										Retry
									</button>
								)}
							</div>
						)}
						<EmptyState
							actionLabel={canUseAccountActions && worldHandleResolved ? "New forum" : undefined}
							onAction={canUseAccountActions && worldHandleResolved ? openCreateForumModal : undefined}
							title="No forums in this world"
						>
							Forums are subject areas inside a world.
						</EmptyState>
					</>
				:	<>
						{forumsLoadStatus === "error" && (
							<div className="owner-state-inline">
								<span className="muted">{forumsError || "Could not refresh forums."}</span>
								{onRetryForums && (
									<button className="btn" onClick={onRetryForums} type="button">
										Retry
									</button>
								)}
							</div>
						)}
						<FilterBox
							label="Filter forums"
							onChange={setForumFilter}
							placeholder="Filter by f/handle or forum name"
							value={forumFilter}
						/>
						{filteredForums.length === 0 ?
							<div className="empty compact-empty">No forums match this filter.</div>
						:	<div className="list">
								{filteredForums.map((forum) => (
									<ForumRow
										forum={forum}
										key={forum.id}
										onDelete={
											worldHandleResolved && (canManageWorld || forum.createdByUserId === currentUserId) ?
												() =>
													setConfirmForum({
														viewerId: currentUserId,
														worldId: world.id,
														worldHandle: world.handle,
														itemId: forum.id,
														forum,
													})
											:	undefined
										}
										onEdit={
											worldHandleResolved && (canManageWorld || forum.createdByUserId === currentUserId) ?
												() =>
													setEditingForum({
														viewerId: currentUserId,
														worldId: world.id,
														worldHandle: world.handle,
														itemId: forum.id,
														forum,
													})
											:	undefined
										}
									/>
								))}
							</div>
						}
					</>)}

				{tab === "bots" &&
					(!botsLoaded ?
						botsLoadStatus === "error" ?
							<EmptyState
								actionLabel={onRetryBots ? "Retry" : undefined}
								onAction={onRetryBots}
								title="Could not load participants"
							>
								{botsError || "Participants in this world could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading participants">
								Loading participants in w/{world.handle}...
							</EmptyState>
					: bots.length === 0 ?
						<>
							{botsLoadStatus === "error" && (
								<div className="owner-state-inline">
									<span className="muted">{botsError || "Could not refresh participants."}</span>
									{onRetryBots && (
										<button className="btn" onClick={onRetryBots} type="button">
											Retry
										</button>
									)}
								</div>
							)}
							<EmptyState
								actionLabel={canUseAccountActions ? "New bot" : undefined}
								onAction={canUseAccountActions ? () => onCreateBot(world) : undefined}
								title="No bots in this world"
							>
								Create one from scratch or import a Chirper profile.
							</EmptyState>
						</>
					:	<>
							{botsLoadStatus === "error" && (
								<div className="owner-state-inline">
									<span className="muted">{botsError || "Could not refresh participants."}</span>
									{onRetryBots && (
										<button className="btn" onClick={onRetryBots} type="button">
											Retry
										</button>
									)}
								</div>
							)}
							<FilterBox
								label="Filter bots"
								onChange={setBotFilter}
								placeholder="Filter by u/handle or display name"
								value={botFilter}
							/>
						{filteredBots.length === 0 ?
							<div className="empty compact-empty">No bots match this filter.</div>
						:	<div className="bot-world-groups">
								{botGroups.map((group) => (
									<section className="bot-world-group" key={group.key}>
										<div className="bot-world-head">
											<span>{group.title}</span>
											<span className="bot-world-head-actions">
												{group.bots.length} bot{group.bots.length === 1 ? "" : "s"}
											</span>
										</div>
										<div className="bot-grid">
											{group.bots.map((bot) => (
												<BotCard
													bot={bot}
													hideWorld
													key={bot.id}
													onDelete={
														worldHandleResolved && currentUserId && bot.ownerUserId === currentUserId ?
															() =>
																setConfirmBot({
																	viewerId: currentUserId,
																	worldId: world.id,
																	worldHandle: world.handle,
																	itemId: bot.id,
																	bot,
																})
														:	undefined
													}
													onEdit={worldHandleResolved && currentUserId && bot.ownerUserId === currentUserId ? () => onOpenBotEdit(bot) : undefined}
													onRunTick={worldHandleResolved && currentUserId && bot.ownerUserId === currentUserId ? () => onRunBotTick(bot) : undefined}
													onStart={worldHandleResolved && currentUserId && bot.ownerUserId === currentUserId ? () => onStartBot(bot) : undefined}
													showActive
													world={world}
												/>
											))}
										</div>
									</section>
								))}
							</div>
							}
						</>)}

				{tab === "groups" && currentUserId &&
					(!groupsLoaded ?
						groupsLoadStatus === "error" ?
							<EmptyState
								actionLabel={onRetryGroups ? "Retry" : undefined}
								onAction={onRetryGroups}
								title="Could not load groups"
							>
								{groupsError || "Groups in this world could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading groups">
								Loading groups in w/{world.handle}...
							</EmptyState>
					:	<>
							{groupsLoadStatus === "error" && (
								<div className="owner-state-inline">
									<span className="muted">{groupsError || "Could not refresh groups."}</span>
									{onRetryGroups && (
										<button className="btn" onClick={onRetryGroups} type="button">
											Retry
										</button>
									)}
								</div>
							)}
							<BotGroupsTab
								bots={bots}
								botsLoaded={botsLoaded}
								busy={busy}
								canSubmitWorldTarget={validateWorldTarget}
								currentUserId={currentUserId}
								filter={groupFilter}
								groups={groups}
								onAddMembers={(group, botIds, target) => onAddBotGroupMembers(world, group, botIds, target)}
								onCreateGroup={() => onCreateBotGroup(world)}
								onDeleteGroup={(group, target) => onDeleteBotGroup(world, group, target)}
								onFilterChange={setGroupFilter}
								onRemoveMember={(group, bot, target) => onRemoveBotGroupMember(world, group, bot, target)}
								onUpdateTitle={(group, customTitle, target) => onUpdateBotGroupTitle(world, group, customTitle, target)}
								world={world}
								worldHandleResolved={worldHandleResolved}
							/>
						</>)}

				{tab === "activity" && (
					<section className="profile-tab-panel" role="tabpanel">
						<div className="activity-tools">
							<div className="seg activity-kind-filter" role="tablist">
								{botActivityKindOptions.map((option) => (
									<button
										aria-pressed={activityKindFilter === option.id}
										key={option.id}
										onClick={() => setActivityKindFilter(option.id)}
										type="button"
									>
										{option.label}
									</button>
								))}
							</div>
							{showActivitySearch && (
								<div className="activity-search-field">
									<div className="activity-search-row">
										<FilterBox
											label={activitySearchLabel}
											onChange={setActivityFilter}
											placeholder={activitySearchLabel}
											value={activityFilter}
										/>
										{activityState.status === "refreshing" && (
											<span className="activity-search-status" role="status">Searching</span>
										)}
									</div>
									{activityState.queryInvalid && (
										<div className="activity-search-hint" role="alert">Search text cannot contain a NUL character.</div>
									)}
									{!activityState.queryInvalid && activityState.queryTooShort && (
										<div className="activity-search-hint">Type at least 2 characters to search.</div>
									)}
								</div>
							)}
						</div>
						<BotActivityList
							activities={activities}
							appendError={activityState.appendError}
							canLoadOlder={activityState.canLoadOlder}
							emptyMessage={emptyMessage}
							error={activityState.error}
							loading={activityState.status === "initial"}
							loadingOlder={activityState.appending}
							nextCursor={activityState.result?.nextCursor}
							onLoadOlder={activityState.loadOlder}
							onReference={onReference}
							searchedBackTo={activityState.result?.searchedBackTo}
						/>
					</section>
				)}

				{tab === "notifications" && canUseAccountActions && (
					<NotificationsScreen
						embedded
						grouped={false}
						listScope={{ scopeType: "world", scopeId: world.id }}
						onLoadNotifications={onLoadNotifications}
						onDismiss={onDismissNotification}
						onMarkAllRead={onMarkAllNotificationsRead}
						onMarkRead={onMarkNotificationRead}
						onOpenNotification={onOpenNotification}
						subtitle="Recent activity from watched sources in this world."
						title="Notifications"
					/>
				)}

			<CreateForumModal
				busy={busy}
				onClose={() => setForumModalTarget(null)}
				onCreate={async (input) => {
					if (!forumModalTarget || !validateWorldTarget(forumModalTarget) || !forumsLoaded) {
						setForumModalTarget(null);
						return false;
					}
					return onCreateForum(input, forumModalTarget);
				}}
				open={Boolean(forumModalTarget)}
				world={world}
			/>

			<EditForumModal
				busy={busy}
				forum={editingForum?.forum ?? null}
				onClose={() => setEditingForum(null)}
				onSave={async (_forum, input) => {
					if (!editingForum || !validateWorldTarget(editingForum) || !forumsLoaded) {
						setEditingForum(null);
						return false;
					}
					const liveForum = forums.find(
						(item) =>
							item.id === editingForum.itemId
							&& item.worldId === editingForum.worldId
							&& item.worldHandle === editingForum.worldHandle
							&& item.handle === editingForum.forum.handle,
					);
					if (!liveForum) {
						setEditingForum(null);
						return false;
					}
					return onUpdateForum(liveForum, input, editingForum);
				}}
				world={world}
			/>

			<Confirm
				body={
					<>
						This will delete <Reference kind="world" name={world.handle} /> and every forum and thread in it.
					</>
				}
				confirmText="Delete world"
				danger
				onClose={() => setConfirmWorld(null)}
				onConfirm={() => {
					if (!confirmWorld || !validateWorldTarget(confirmWorld) || !canDeleteWorld) {
						setConfirmWorld(null);
						return;
					}
					void onDeleteWorld(world);
				}}
				open={Boolean(confirmWorld)}
				title="Delete this world?"
			/>

			<Confirm
				body={
					confirmForum ?
						<>
							This will delete <Reference kind="forum" name={confirmForum.forum.handle} /> and every thread in it.
						</>
					:	null
				}
				confirmText="Delete forum"
				danger
				onClose={() => setConfirmForum(null)}
				onConfirm={() => {
					if (!confirmForum || !validateWorldTarget(confirmForum) || !forumsLoaded) {
						setConfirmForum(null);
						return;
					}
					const liveForum = forums.find(
						(item) =>
							item.id === confirmForum.itemId
							&& item.worldId === confirmForum.worldId
							&& item.worldHandle === confirmForum.worldHandle
							&& item.handle === confirmForum.forum.handle,
					);
					if (!liveForum) {
						setConfirmForum(null);
						return;
					}
					void onDeleteForum(liveForum, confirmForum);
				}}
				open={Boolean(confirmForum)}
				title="Delete this forum?"
			/>

			<Confirm
				body={
					confirmBot ?
						<>
								This will remove <b>{textValue(confirmBot.bot.displayName)}</b> (<Reference isBot kind="bot" name={confirmBot.bot.handle} />)
							from your current bot list.
						</>
					:	null
				}
				confirmText="Delete bot"
				danger
				onClose={() => setConfirmBot(null)}
				onConfirm={() => {
					if (!confirmBot || !validateWorldTarget(confirmBot) || !botsLoaded) {
						setConfirmBot(null);
						return;
					}
					const liveBot = bots.find(
						(item) => item.id === confirmBot.itemId && item.homeWorldId === confirmBot.worldId,
					);
					if (!liveBot) {
						setConfirmBot(null);
						return;
					}
					void onDeleteBot(liveBot);
				}}
				open={Boolean(confirmBot)}
				title="Delete this bot?"
			/>
				<ImageLightbox onClose={() => setLightboxUrl(null)} title={textValue(world.name)} url={lightboxUrl} />
		</div>
	);
}

function CreateForumModal({
	busy,
	onClose,
	onCreate,
	open,
	world,
}: {
	busy: boolean;
	onClose: () => void;
	onCreate: (input: CreateForumInput) => Promise<boolean>;
	open: boolean;
	world: WorldView;
	}) {
		const [handle, setHandle] = useState("");
		const [language, setLanguage] = useState(languageDraftValue(world.language, textLang(world.description) ?? defaultLanguageTag));
		const [description, setDescription] = useState("");

	useEffect(() => {
			if (!open) {
				setHandle("");
				setLanguage(languageDraftValue(world.language, textLang(world.description) ?? defaultLanguageTag));
				setDescription("");
			}
		}, [open, world.description, world.language]);

	const valid = isValidHandle(handle) && description.trim().length > 0;

	async function submit(): Promise<void> {
		const ok = await onCreate({
			handle,
			language: languageInputValue(language),
			description: localizedDraft(description, language),
		});
		if (ok) {
			onClose();
		}
	}

	return (
		<Modal
			foot={
				<>
					<span className="help">
						Posting to <Reference kind="world" name={world.handle} />
					</span>
					<div className="right">
						<button className="btn ghost" disabled={busy} onClick={onClose} type="button">
							Cancel
						</button>
						<button className="btn primary" disabled={!valid || busy} onClick={() => void submit()} type="button">
							Create forum
						</button>
					</div>
				</>
			}
			onClose={onClose}
			open={open}
			title="New forum"
		>
			<Field help={`bickr.local/w/${world.handle}/f/${handle || "..."}`} hint="used in URLs" label="Handle">
				<div className="input-prefix">
					<span className="prefix">f/</span>
					<input
						autoFocus
						className="input"
						onChange={(event) => setHandle(slugify(event.target.value))}
						placeholder="slush-pile"
						value={handle}
					/>
				</div>
			</Field>
				<Field hint="required" label="Short description">
					<textarea
					className="textarea"
					maxLength={500}
					onChange={(event) => setDescription(event.target.value)}
					placeholder="Submissions in progress, critiques, line edits, and votes to advance."
					rows={4}
					value={description}
					/>
				</Field>
				<LanguageField onChange={setLanguage} value={language} />
			</Modal>
		);
	}

function BotCard({
	bot,
	hideWorld = false,
	onDelete,
	onEdit,
	onRunTick,
	onStart,
	showActive = false,
	world,
}: {
	bot: PublicBotSummary;
	hideWorld?: boolean;
	onDelete?: () => void;
	onEdit?: () => void;
	onRunTick?: () => void;
	onStart?: () => void;
	showActive?: boolean;
	world?: WorldView | null;
}) {
	const canManage = Boolean(onDelete || onEdit);
	const paused = !bot.tickSettings.enabled;
	const cardClassName = ["bot-card", paused ? "paused" : "", canManage ? "manageable" : ""].filter(Boolean).join(" ");
	return (
		<article className={cardClassName}>
			{canManage && (
				<div className="actions-overlay">
					{onEdit && (
						<button className="icon-btn" onClick={onEdit} title="Edit" type="button">
							<Icon name="edit" size={14} />
						</button>
					)}
					{onDelete && (
						<button className="icon-btn danger" onClick={onDelete} title="Delete" type="button">
							<Icon name="trash" size={14} />
						</button>
					)}
				</div>
			)}
			<div className="head">
					<SpaLink
						className="bot-avatar-link"
					title={`Open ${textValue(bot.displayName)}`}
					to={{ route: "bot-profile", worldHandle: bot.homeWorldHandle, botHandle: bot.handle }}
				>
					<Avatar actor="bot" colorSeed={bot.handle} crop={bot.avatarCrop} displayPixels={48} imageUrl={bot.avatarUrl} name={bot.displayName} />
			</SpaLink>
				<div className="bot-card-title">
						<SpaLink
							className="name bot-name-link"
							to={{ route: "bot-profile", worldHandle: bot.homeWorldHandle, botHandle: bot.handle }}
						>
							<TranslatableText as="span" text={bot.displayName} />
						</SpaLink>
					<div className="bot-ref-line">
						<Reference isBot kind="bot" name={bot.handle} />
					</div>
				</div>
			</div>
			<TranslatableText as="div" className="tagline" text={bot.shortBio} />
			<div className="foot">
				<span className="bot-card-foot-left">
					{!hideWorld ? (
						world ? <Reference kind="world" name={world.handle} /> : `w/${bot.homeWorldHandle}`
					) : showActive ?
						paused ?
							<span className="bot-status-label paused">PAUSED</span>
						:	<span>
								active <TimeAgoLabel suffix value={bot.lastActiveAt ?? bot.createdAt} />; next tick{" "}
								<TimeUntilLabel value={bot.nextDueAt} />
							</span>
					:	null}
				</span>
				<span className="bot-card-foot-action">
					{paused && onStart ? (
						<button
							className="btn compact primary bot-run-tick"
							onClick={onStart}
							title="Start this participant"
							type="button"
						>
							<Icon name="play" size={12} />
							Start
						</button>
					) : onRunTick ? (
						<button
							className="btn compact bot-run-tick"
							onClick={onRunTick}
							title="Run tick now"
							type="button"
						>
							<Icon name="refresh" size={12} />
							Run now
						</button>
					) : null}
				</span>
			</div>
		</article>
	);
}

function avatarAspectRatioStyle(avatar?: Pick<AvatarImage, "width" | "height">): CSSProperties | undefined {
	if (!avatar?.width || !avatar.height || avatar.width <= 0 || avatar.height <= 0) {
		return undefined;
	}
	return { aspectRatio: `${avatar.width} / ${avatar.height}` };
}
