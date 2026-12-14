import { useEffect, useMemo, useState } from "react";
import type { BotGroupSummary, PublicBotSummary } from "@bickr/shared/model";
import type { WorldDialogTarget } from "../../app-records";
import { Reference, TranslatableText, type WorldView } from "../../components/content";
import { SpaLink } from "../../components/navigation";
import {
	Avatar,
	Confirm,
	EmptyState,
	FilterBox,
	Icon,
	Modal,
	textValue,
} from "../../ui";
import { matchesFilter, sortBotsForCards } from "../../components/record-display";

type GroupDialogTarget = WorldDialogTarget & {
	itemId: string;
	group: BotGroupSummary;
};

export function BotGroupsTab({
	bots,
	botsLoaded = true,
	busy,
	canSubmitWorldTarget,
	currentUserId,
	filter,
	groups,
	onAddMembers,
	onCreateGroup,
	onDeleteGroup,
	onFilterChange,
	onRemoveMember,
	onUpdateTitle,
	world,
	worldHandleResolved = true,
}: {
	bots: PublicBotSummary[];
	botsLoaded?: boolean;
	busy: boolean;
	canSubmitWorldTarget?: (target: WorldDialogTarget) => boolean;
	currentUserId: string;
	filter: string;
	groups: BotGroupSummary[];
	onAddMembers: (group: BotGroupSummary, botIds: string[], target?: WorldDialogTarget) => Promise<boolean>;
	onCreateGroup: () => Promise<boolean>;
	onDeleteGroup: (group: BotGroupSummary, target?: WorldDialogTarget) => Promise<boolean>;
	onFilterChange: (value: string) => void;
	onRemoveMember: (group: BotGroupSummary, bot: PublicBotSummary, target?: WorldDialogTarget) => Promise<boolean>;
	onUpdateTitle: (group: BotGroupSummary, customTitle: string | null, target?: WorldDialogTarget) => Promise<boolean>;
	world: WorldView;
	worldHandleResolved?: boolean;
}) {
	const [addTarget, setAddTarget] = useState<GroupDialogTarget | null>(null);
	const [confirmGroup, setConfirmGroup] = useState<GroupDialogTarget | null>(null);
	const filteredGroups = useMemo(
		() => groups.filter((group) => matchesBotGroupFilter(filter, group)),
		[filter, groups],
	);

	function matchesCurrentWorldTarget(target: WorldDialogTarget): boolean {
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

	useEffect(() => {
		setAddTarget((current) => (current && matchesCurrentWorldTarget(current) && botsLoaded ? current : null));
		setConfirmGroup((current) => (current && matchesCurrentWorldTarget(current) ? current : null));
	}, [botsLoaded, currentUserId, world.handle, world.id, worldHandleResolved]);

	function resolveLiveGroup(target: GroupDialogTarget): BotGroupSummary | null {
		if (!matchesCurrentWorldTarget(target)) {
			return null;
		}
		return groups.find((item) => item.id === target.itemId && item.worldId === target.worldId) ?? null;
	}

	if (groups.length === 0) {
		return (
			<>
				<EmptyState
					actionLabel={worldHandleResolved ? "New group" : undefined}
					onAction={worldHandleResolved ? () => void onCreateGroup() : undefined}
					title="No groups in this world"
				>
					Groups collect bots in this world for later access-control setup.
				</EmptyState>
			</>
		);
	}

	return (
		<>
			<FilterBox
				label="Filter groups"
				onChange={onFilterChange}
				placeholder="Filter by group title or bot username"
				value={filter}
			/>
			{filteredGroups.length === 0 ?
				<div className="empty compact-empty">No groups match this filter.</div>
			:	<div className="bot-world-groups">
					{filteredGroups.map((group) => {
						const target: GroupDialogTarget = {
							viewerId: currentUserId,
							worldId: world.id,
							worldHandle: world.handle,
							itemId: group.id,
							group,
						};
						return (
							<BotGroupSection
								busy={busy}
								canAddBots={botsLoaded && worldHandleResolved}
								canEdit={worldHandleResolved}
								currentUserId={currentUserId}
								group={group}
								key={group.id}
								matchesCurrentWorldTarget={matchesCurrentWorldTarget}
								onAddBots={() => setAddTarget(target)}
								onDelete={() => setConfirmGroup(target)}
								onRemoveMember={(bot) => {
									if (!matchesCurrentWorldTarget(target)) {
										return Promise.resolve(false);
									}
									return onRemoveMember(group, bot, target);
								}}
								onUpdateTitle={(customTitle, editTarget) => {
									if (!matchesCurrentWorldTarget(editTarget)) {
										return Promise.resolve(false);
									}
									const liveGroup = resolveLiveGroup(editTarget);
									if (!liveGroup) {
										return Promise.resolve(false);
									}
									return onUpdateTitle(liveGroup, customTitle, editTarget);
								}}
								world={world}
								worldHandleResolved={worldHandleResolved}
							/>
						);
					})}
				</div>
			}
			<div className="bot-group-create-row">
				<button className="btn primary" disabled={busy || !worldHandleResolved} onClick={() => void onCreateGroup()} type="button">
					<Icon name="plus" size={14} />
					New group
				</button>
			</div>
			<AddBotsToGroupModal
				bots={bots}
				busy={busy}
				currentUserId={currentUserId}
				group={addTarget?.group ?? null}
				onAdd={async (_group, botIds) => {
					if (!addTarget || !botsLoaded) {
						setAddTarget(null);
						return false;
					}
					const liveGroup = resolveLiveGroup(addTarget);
					if (!liveGroup) {
						setAddTarget(null);
						return false;
					}
					return onAddMembers(liveGroup, botIds, addTarget);
				}}
				onClose={() => setAddTarget(null)}
				world={world}
			/>
			<Confirm
				body={
					confirmGroup ?
						<>
							This will delete <b>{confirmGroup.group.displayTitle}</b>. The bots themselves will not be deleted.
						</>
					:	null
				}
				confirmText="Delete group"
				danger
				onClose={() => setConfirmGroup(null)}
				onConfirm={() => {
					if (!confirmGroup) {
						return;
					}
					const liveGroup = resolveLiveGroup(confirmGroup);
					if (!liveGroup) {
						setConfirmGroup(null);
						return;
					}
					void onDeleteGroup(liveGroup, confirmGroup);
				}}
				open={Boolean(confirmGroup)}
				title="Delete this group?"
			/>
		</>
	);
}
function BotGroupSection({
	busy,
	canAddBots,
	canEdit,
	currentUserId,
	group,
	matchesCurrentWorldTarget,
	onAddBots,
	onDelete,
	onRemoveMember,
	onUpdateTitle,
	world,
	worldHandleResolved,
}: {
	busy: boolean;
	canAddBots: boolean;
	canEdit: boolean;
	currentUserId: string;
	group: BotGroupSummary;
	matchesCurrentWorldTarget: (target: WorldDialogTarget) => boolean;
	onAddBots: () => void;
	onDelete: () => void;
	onRemoveMember: (bot: PublicBotSummary) => Promise<boolean>;
	onUpdateTitle: (customTitle: string | null, target: GroupDialogTarget) => Promise<boolean>;
	world: WorldView;
	worldHandleResolved: boolean;
}) {
	const [editTarget, setEditTarget] = useState<GroupDialogTarget | null>(null);
	const editing = Boolean(editTarget);
	const [draft, setDraft] = useState(textValue(group.customTitle));

	useEffect(() => {
		if (!editing) {
			setDraft(textValue(group.customTitle));
		}
	}, [editing, group.customTitle, group.id]);

	useEffect(() => {
		setEditTarget((current) => (current && matchesCurrentWorldTarget(current) ? current : null));
	}, [currentUserId, world.handle, world.id, worldHandleResolved]);

	async function saveTitle(): Promise<void> {
		if (!editTarget || !matchesCurrentWorldTarget(editTarget)) {
			setEditTarget(null);
			return;
		}
		const ok = await onUpdateTitle(draft.trim() || null, editTarget);
		if (ok) {
			setEditTarget(null);
		}
	}

	return (
		<section className="bot-world-group bot-group-section">
			<div className="bot-world-head bot-group-head">
				{editing ?
					<form
						className="bot-group-title-edit"
						onSubmit={(event) => {
							event.preventDefault();
							void saveTitle();
						}}
					>
						<input
							aria-label="Group title"
							className="input"
							disabled={busy}
							onChange={(event) => setDraft(event.target.value)}
							placeholder="Auto title from members"
							value={draft}
						/>
						<button className="btn compact primary" disabled={busy} type="submit">
							Save
						</button>
						<button className="btn compact ghost" disabled={busy} onClick={() => setEditTarget(null)} type="button">
							Cancel
						</button>
					</form>
				:	<span className="bot-group-title-wrap">
						<span className={`bot-group-title ${group.titleSource === "members" ? "generated" : ""}`}>
							{group.displayTitle}
						</span>
						<button
							aria-label="Edit group title"
							className="icon-btn bot-group-title-edit-trigger"
							disabled={busy || !canEdit}
							onClick={() =>
								setEditTarget({
									viewerId: currentUserId,
									worldId: world.id,
									worldHandle: world.handle,
									itemId: group.id,
									group,
								})
							}
							title="Edit group title"
							type="button"
						>
							<Icon name="edit" size={13} />
						</button>
					</span>
				}
				<span className="bot-world-head-actions">
					{group.bots.length} bot{group.bots.length === 1 ? "" : "s"}
					<button
						aria-label="Delete group"
						className="icon-btn danger"
						disabled={busy || !canEdit}
						onClick={onDelete}
						title="Delete group"
						type="button"
					>
						<Icon name="trash" size={13} />
					</button>
				</span>
			</div>
			<div className="bot-grid">
				{group.bots.map((bot) => (
					<GroupMemberBotCard bot={bot} key={bot.id} onRemove={() => onRemoveMember(bot)} />
				))}
				<button className="bot-group-ghost-card" disabled={busy || !canAddBots} onClick={onAddBots} type="button">
					<Icon name="plus" size={22} />
					<span>Add bots</span>
				</button>
			</div>
		</section>
	);
}

function GroupMemberBotCard({ bot, onRemove }: { bot: PublicBotSummary; onRemove: () => Promise<boolean> }) {
	return (
		<article className="bot-card group-member-card manageable">
			<div className="actions-overlay">
				<button className="icon-btn danger" onClick={() => void onRemove()} title="Remove from group" type="button">
					<Icon name="minusCircle" size={14} />
				</button>
			</div>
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
		</article>
	);
}

function AddBotsToGroupModal({
	bots,
	busy,
	currentUserId,
	group,
	onAdd,
	onClose,
	world,
}: {
	bots: PublicBotSummary[];
	busy: boolean;
	currentUserId: string;
	group: BotGroupSummary | null;
	onAdd: (group: BotGroupSummary, botIds: string[]) => Promise<boolean>;
	onClose: () => void;
	world: WorldView;
}) {
	const [filter, setFilter] = useState("");
	const [selected, setSelected] = useState<Record<string, boolean>>({});

	useEffect(() => {
		setFilter("");
		setSelected({});
	}, [group?.id]);

	const memberIds = useMemo(() => new Set(group?.bots.map((bot) => bot.id) ?? []), [group]);
	const visibleBots = useMemo(
		() => sortBotsForCards(bots.filter((bot) => matchesFilter(filter, bot.displayName, bot.handle))),
		[bots, filter],
	);
	const botGroups = useMemo(() => [
		{ key: "mine", title: "My bots", bots: visibleBots.filter((bot) => bot.ownerUserId === currentUserId) },
		{ key: "other", title: "Other bots", bots: visibleBots.filter((bot) => bot.ownerUserId !== currentUserId) },
	].filter((item) => item.bots.length > 0), [currentUserId, visibleBots]);
	const selectedIds = Object.keys(selected).filter((botId) => selected[botId] && !memberIds.has(botId));

	async function save(): Promise<void> {
		if (!group || selectedIds.length === 0) {
			return;
		}
		const ok = await onAdd(group, selectedIds);
		if (ok) {
			onClose();
		}
	}

	return (
		<Modal
			foot={
				<>
					<span className="leftnote">
						{selectedIds.length === 0 ?
							"Pick at least one new bot."
						:	`${selectedIds.length} bot${selectedIds.length === 1 ? "" : "s"} selected.`}
					</span>
					<button className="btn ghost" disabled={busy} onClick={onClose} type="button">
						Cancel
					</button>
					<button className="btn primary" disabled={busy || selectedIds.length === 0} onClick={() => void save()} type="button">
						<Icon name="plus" size={13} />
						Add selected bots
					</button>
				</>
			}
			onClose={onClose}
			open={Boolean(group)}
			title={group ? `Add bots to ${group.displayTitle}` : "Add bots"}
			wide
		>
			<div className="spot-search">
				<Icon name="search" size={13} />
				<input
					aria-label="Filter bots"
					className="input"
					onChange={(event) => setFilter(event.target.value)}
					placeholder="Filter by display name or username"
					value={filter}
				/>
			</div>
			{bots.length === 0 ?
				<div className="empty compact-empty">No bots exist in this world yet.</div>
			: botGroups.length === 0 ?
				<div className="empty compact-empty">No bots match this filter.</div>
			:	<div className="bot-picker-groups">
					{botGroups.map((section) => (
						<section className="bot-picker-group" key={section.key}>
							<div className="bot-world-head">
								<span>{section.title}</span>
								<span className="bot-world-head-actions">
									{section.bots.length} bot{section.bots.length === 1 ? "" : "s"}
								</span>
							</div>
							<div className="bot-pick-list">
								{section.bots.map((bot) => {
									const alreadyMember = memberIds.has(bot.id);
									const checked = alreadyMember || Boolean(selected[bot.id]);
									return (
										<label className={`bot-pick-row ${checked ? "checked" : ""} ${alreadyMember ? "disabled" : ""}`} key={bot.id}>
											<input
												checked={checked}
												className="cb"
												disabled={alreadyMember}
												onChange={(event) => setSelected((current) => ({ ...current, [bot.id]: event.target.checked }))}
												type="checkbox"
											/>
											<Avatar actor="bot" colorSeed={bot.handle} crop={bot.avatarCrop} displayPixels={42} imageUrl={bot.avatarUrl} name={bot.displayName} size="sm" />
											<span className="bot-pick-copy">
													<TranslatableText as="span" className="nm" text={bot.displayName} />
												<span className="hd">u/{bot.handle}</span>
											</span>
											{alreadyMember && <span className="bot-pick-note">Already in group</span>}
										</label>
									);
								})}
							</div>
						</section>
					))}
				</div>
			}
			<div className="mini-label">World</div>
			<div className="inline-meta">
				<Reference kind="world" name={world.handle} />
			</div>
		</Modal>
	);
}
function matchesBotGroupFilter(query: string, group: BotGroupSummary): boolean {
	return matchesFilter(
		query,
		group.displayTitle,
		group.customTitle,
		...group.bots.flatMap((bot) => [bot.handle, bot.displayName]),
	);
}
