import { useEffect, useMemo, useState } from "react";
import type { BotGroupListMember, BotListItem } from "@bickr/shared/model";
import { ParticipantListNotice } from "../../components/participant-list-notice";
import { useUiText } from "../../components/ui-text";
import type { ParticipantGroup, ParticipantListRead } from "../../participant-list-read";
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

export function BotGroupsTab({
	bots,
	botsRead,
	groupsRead,
	onListRetry,
	onGroupsRetry,
	busy,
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
}: {
	bots: BotListItem[];
	botsRead: ParticipantListRead;
	groupsRead: ParticipantListRead;
	onListRetry: () => void;
	onGroupsRetry: () => void;
	busy: boolean;
	currentUserId: string;
	filter: string;
	groups: ParticipantGroup[];
	onAddMembers: (group: ParticipantGroup, botIds: string[]) => Promise<boolean>;
	onCreateGroup: () => Promise<boolean>;
	onDeleteGroup: (group: ParticipantGroup) => Promise<boolean>;
	onFilterChange: (value: string) => void;
	onRemoveMember: (group: ParticipantGroup, bot: BotGroupListMember) => Promise<boolean>;
	onUpdateTitle: (group: ParticipantGroup, customTitle: string | null) => Promise<boolean>;
	world: WorldView;
}) {
	const [addTargetId, setAddTargetId] = useState<string | null>(null);
	const addTarget = groups.find((group) => group.id === addTargetId) ?? null;
	const [confirmGroupId, setConfirmGroupId] = useState<string | null>(null);
	useEffect(() => {
		if (groupsRead.kind === "denied") {
			setAddTargetId(null);
			setConfirmGroupId(null);
		}
	}, [groupsRead.kind]);
	const confirmGroup = groups.find((group) => group.id === confirmGroupId) ?? null;
	const groupsCurrent = groupsRead.kind === "current";
	const filteredGroups = useMemo(
		() => groups.filter((group) => matchesBotGroupFilter(filter, group)),
		[filter, groups],
	);

	if (groups.length === 0) {
		return (
			!groupsCurrent ? <ParticipantListNotice read={groupsRead} onRetry={onGroupsRetry} /> :
				<EmptyState actionLabel="New group" onAction={() => void onCreateGroup()} title="No groups in this world">
					Groups collect bots in this world for later access-control setup.
				</EmptyState>
		);
	}

	return (
		<>
			<ParticipantListNotice hasRows={filteredGroups.length > 0} read={groupsRead} onRetry={onGroupsRetry} />
			<ParticipantListNotice hasRows={filteredGroups.length > 0} read={botsRead} onRetry={onListRetry} />
			<FilterBox
				label="Filter groups"
				onChange={onFilterChange}
				placeholder="Filter by group title or bot username"
				value={filter}
			/>
			{filteredGroups.length === 0 ?
				<div className="empty compact-empty">No groups match this filter.</div>
			:	<div className="bot-world-groups">
					{filteredGroups.map((group) => (
						<BotGroupSection
							busy={busy || !groupsCurrent}
							showCount={groupsCurrent}
							canAdd={botsRead.kind === "current"}
							canRemove={groupsCurrent && botsRead.kind === "current"}
							group={group}
							key={group.id}
							onAddBots={() => setAddTargetId(group.id)}
							onDelete={() => setConfirmGroupId(group.id)}
							onRemoveMember={(bot) => onRemoveMember(group, bot)}
							onUpdateTitle={(customTitle) => onUpdateTitle(group, customTitle)}
						/>
					))}
				</div>
			}
			<div className="bot-group-create-row">
				<button className="btn primary" disabled={busy || !groupsCurrent} onClick={() => void onCreateGroup()} type="button">
					<Icon name="plus" size={14} />
					New group
				</button>
			</div>
			<AddBotsToGroupModal
				bots={bots}
				botsRead={botsRead}
				groupsRead={groupsRead}
				onListRetry={onListRetry}
				onGroupsRetry={onGroupsRetry}
				busy={busy}
				currentUserId={currentUserId}
				group={addTarget}
				onAdd={onAddMembers}
				onClose={() => setAddTargetId(null)}
				world={world}
			/>
			<Confirm
				body={
					confirmGroup ?
						<>
							This will delete <b>{confirmGroup.displayTitle}</b>. The bots themselves will not be deleted.
						</>
					:	null
				}
				confirmText="Delete group"
				danger
				onClose={() => setConfirmGroupId(null)}
				onConfirm={() => {
					if (confirmGroup && groupsCurrent) {
						void onDeleteGroup(confirmGroup);
					}
				}}
				open={Boolean(confirmGroup) && groupsCurrent}
				title="Delete this group?"
			/>
		</>
	);
}
function BotGroupSection({
	busy,
	canAdd,
	canRemove,
	group,
	showCount,
	onAddBots,
	onDelete,
	onRemoveMember,
	onUpdateTitle,
}: {
	busy: boolean;
	canAdd: boolean;
	canRemove: boolean;
	group: ParticipantGroup;
	showCount: boolean;
	onAddBots: () => void;
	onDelete: () => void;
	onRemoveMember: (bot: BotGroupListMember) => Promise<boolean>;
	onUpdateTitle: (customTitle: string | null) => Promise<boolean>;
}) {
	const [editing, setEditing] = useState(false);
		const [draft, setDraft] = useState(textValue(group.customTitle));

	useEffect(() => {
			if (!editing) {
				setDraft(textValue(group.customTitle));
			}
	}, [editing, group.customTitle, group.id]);

	async function saveTitle(): Promise<void> {
		const ok = await onUpdateTitle(draft.trim() || null);
		if (ok) {
			setEditing(false);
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
							if (!busy) void saveTitle();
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
						<button className="btn compact ghost" disabled={busy} onClick={() => setEditing(false)} type="button">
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
							disabled={busy}
							onClick={() => setEditing(true)}
							title="Edit group title"
							type="button"
						>
							<Icon name="edit" size={13} />
						</button>
					</span>
				}
				<span className="bot-world-head-actions">
					{showCount && `${group.bots.length} bot${group.bots.length === 1 ? "" : "s"}`}
					<button
						aria-label="Delete group"
						className="icon-btn danger"
						disabled={busy}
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
					<GroupMemberBotCard bot={bot} disabled={!canRemove} key={bot.id} onRemove={() => onRemoveMember(bot)} />
				))}
				<button className="bot-group-ghost-card" disabled={busy || !canAdd} onClick={onAddBots} type="button">
					<Icon name="plus" size={22} />
					<span>Add bots</span>
				</button>
			</div>
		</section>
	);
}

function GroupMemberBotCard({ bot, disabled, onRemove }: { bot: BotGroupListMember; disabled: boolean; onRemove: () => Promise<boolean> }) {
	return (
		<article className="bot-card group-member-card manageable">
			<div className="actions-overlay">
				<button className="icon-btn danger" disabled={disabled} onClick={() => void onRemove()} title="Remove from group" type="button">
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
	botsRead,
	groupsRead,
	onListRetry,
	onGroupsRetry,
	busy,
	currentUserId,
	group,
	onAdd,
	onClose,
	world,
}: {
	bots: BotListItem[];
	botsRead: ParticipantListRead;
	groupsRead: ParticipantListRead;
	onListRetry: () => void;
	onGroupsRetry: () => void;
	busy: boolean;
	currentUserId: string;
	group: ParticipantGroup | null;
	onAdd: (group: ParticipantGroup, botIds: string[]) => Promise<boolean>;
	onClose: () => void;
	world: WorldView;
}) {
	const { participantLists } = useUiText();
	const [filter, setFilter] = useState("");
	const [selected, setSelected] = useState<Record<string, boolean>>({});

	useEffect(() => {
		setFilter("");
		setSelected({});
		setAcceptedChange(false);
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
	const selectedIds = bots.filter((bot) => selected[bot.id] && !memberIds.has(bot.id)).map((bot) => bot.id);
	const changed = Object.keys(selected).some((id) => selected[id] && !selectedIds.includes(id));
	const [acceptedChange, setAcceptedChange] = useState(false);
	const botsCurrent = botsRead.kind === "current";
	const listsCurrent = botsCurrent && groupsRead.kind === "current";
	const canAdd = listsCurrent && selectedIds.length > 0 && selectedIds.length <= 96;

	async function save(): Promise<void> {
		if (!group || !canAdd) {
			return;
		}
		if (changed) {
			setAcceptedChange(true);
			setSelected(Object.fromEntries(selectedIds.map((id) => [id, true])));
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
						{listsCurrent && (selectedIds.length === 0 ?
							"Pick at least one new bot."
						:	`${selectedIds.length} bot${selectedIds.length === 1 ? "" : "s"} selected.`)}
					</span>
					<button className="btn ghost" disabled={busy} onClick={onClose} type="button">
						Cancel
					</button>
					<button className="btn primary" disabled={busy || !canAdd} onClick={() => void save()} type="button">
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
			<ParticipantListNotice read={groupsRead} onRetry={onGroupsRetry} />
			<ParticipantListNotice read={botsRead} onRetry={onListRetry} />
			{selectedIds.length > 96 && <div role="alert" className="runtime-message">{participantLists.tooMany.replace("{cap}", "96")}</div>}
			{(changed || acceptedChange) && <div role="alert" className="runtime-message">{participantLists.changedTargets}</div>}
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
				botsCurrent && <div className="empty compact-empty">No bots exist in this world yet.</div>
			: botGroups.length === 0 ?
				botsCurrent && <div className="empty compact-empty">No bots match this filter.</div>
			:	<div className="bot-picker-groups">
					{botGroups.map((section) => (
						<section className="bot-picker-group" key={section.key}>
							<div className="bot-world-head">
								<span>{section.title}</span>
								<span className="bot-world-head-actions">
									{botsCurrent && `${section.bots.length} bot${section.bots.length === 1 ? "" : "s"}`}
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
												disabled={alreadyMember || botsRead.kind !== "current" || groupsRead.kind !== "current"}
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
function matchesBotGroupFilter(query: string, group: ParticipantGroup): boolean {
	return matchesFilter(
		query,
		group.displayTitle,
		group.customTitle,
		...group.bots.flatMap((bot) => [bot.handle, bot.displayName]),
	);
}
