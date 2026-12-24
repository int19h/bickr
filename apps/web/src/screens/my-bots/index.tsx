import { ParticipantListNotice } from "../../components/participant-list-notice";
import { participantTicks, participantTicksChanged, type ParticipantListRead } from "../../participant-list-read";
import { useUiText } from "../../components/ui-text";
import type { OwnedBotListItem, BotTickSpreadOutcome, BotTokenSpendSummary } from "@bickr/shared/model";
import type { CSSProperties, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { Reference, TranslatableText, type WorldView } from "../../components/content";
import { SpaLink } from "../../components/navigation";
import {
	compareMyBotTableRecords,
	defaultMyBotsSortState,
	myBotsRunTickSelection,
	myBotsSpreadTickSelection,
	myBotsSortStorageKey,
	myBotsSpendTotal,
	modelColorHue,
	parseMyBotsSortState,
	type MyBotSpendLoadState,
	type MyBotsSortKey,
	type MyBotsSortState,
	type MyBotsSpendTotal,
} from "../../my-bots-table";
import { useBotEffectiveModels } from "../../inference/bot-models";
import { formatAverageDays, formatTokenCost, formatTokenCostParts } from "../bots/token-usage";
import { formatFullDate } from "../chrome";
import { BotProfileHoverLink } from "../search";
import { Avatar, Confirm, EmptyState, FilterBox, Icon, textValue } from "../../ui";
import { scrollFocusedTableRow } from "../../focus";
import {
	TimeAgoLabel,
	TimeUntilLabel,
	compareHandles,
	matchesFilter,
} from "../../components/record-display";

type TickAction = "spread" | "tick";
type MyBotsConfirmation = { kind: "delete"; ids: string[] } | {
	kind: TickAction;
	ticks: ReturnType<typeof participantTicks>;
	status: "ready" | "checking" | "changed";
};

type MyBotTableRecord = {
	bot: OwnedBotListItem;
	effectiveModel: string;
	lastActiveSort: number | null;
	nextDueSort: number | null;
	spend?: MyBotSpendLoadState;
	world: WorldView | null;
};

export function MyBotsScreen({
	bots,
	deleting = false,
	read = { kind: "current" },
	onReadBots,
	onDeleteBots,
	onRunBotTicks,
	onSpreadBotTicks,
	worlds,
}: {
	bots: OwnedBotListItem[];
	deleting?: boolean;
	read?: ParticipantListRead;
	onReadBots: () => Promise<OwnedBotListItem[] | null>;
	onDeleteBots: (bots: OwnedBotListItem[]) => Promise<{ deleted: OwnedBotListItem[]; failed: OwnedBotListItem[] }>;
	onRunBotTicks: (bots: OwnedBotListItem[]) => Promise<void>;
	onSpreadBotTicks: (bots: OwnedBotListItem[]) => Promise<BotTickSpreadOutcome | null>;
	worlds: WorldView[];
}) {
	const [botFilter, setBotFilter] = useState("");
	const [confirm, setConfirm] = useState<MyBotsConfirmation | null>(null);
	const confirmRef = useRef(confirm);
	confirmRef.current = confirm;
	useEffect(() => () => { confirmRef.current = null; }, []);
	const confirmAction = confirm?.kind;
	const { participantLists, topbar } = useUiText();
	const [selectedBotIds, setSelectedBotIds] = useState<Set<string>>(() => new Set());
	const [sort, setSort] = useState<MyBotsSortState>(() => readMyBotsSortState());
	const [spendByBotId, setSpendByBotId] = useState<Record<string, MyBotSpendLoadState>>({});
	const selectAllRef = useRef<HTMLInputElement>(null);
	const current = read.kind === "current";
	const reloading = read.kind === "pending" || (deleting && read.kind === "stale");
	const spendFetchKey = useMemo(() => bots.map((bot) => bot.id).sort(compareHandles).join("\u0000"), [bots]);

	// The current model is whatever the graph resolves for each participant, so
	// it is read from the server for the owned set rather than reconstructed
	// from each participant's stored settings.
	const botIds = useMemo(() => bots.map((bot) => bot.id), [bots]);
	const effectiveModels = useBotEffectiveModels(botIds, deleting);

	const worldsByHandle = useMemo(() => new Map(worlds.map((world) => [world.handle, world])), [worlds]);
	const records = useMemo<MyBotTableRecord[]>(() => {
		return bots.flatMap((bot) => {
			const world = worldsByHandle.get(bot.homeWorldHandle) ?? null;
			if (!matchesFilter(botFilter, bot.handle, bot.displayName, bot.shortBio, bot.homeWorldHandle, world?.name)) {
				return [];
			}
			return [{
				bot,
				effectiveModel: effectiveModels.modelByBotId[bot.id] ?? "",
				lastActiveSort: timestampSortValue(bot.lastActiveAt ?? bot.createdAt),
				nextDueSort: bot.tick === "enabled" ? timestampSortValue(bot.nextDueAt) : null,
				spend: spendByBotId[bot.id],
				world,
			}];
		});
	}, [botFilter, bots, effectiveModels.modelByBotId, spendByBotId, worldsByHandle]);

	const groups = useMemo(() => {
		const grouped = new Map<string, { rows: MyBotTableRecord[]; world: WorldView | null; worldHandle: string }>();
		for (const record of records) {
			const worldHandle = record.bot.homeWorldHandle;
			const group = grouped.get(worldHandle) ?? { rows: [], world: record.world, worldHandle };
			group.rows.push(record);
			grouped.set(worldHandle, group);
		}

		return [...grouped.values()]
			.sort((left, right) => compareHandles(left.worldHandle, right.worldHandle))
			.map((group) => ({
				...group,
				rows: [...group.rows].sort((left, right) => compareMyBotTableRecords(left, right, sort)),
			}));
	}, [records, sort]);

	useEffect(() => {
		writeMyBotsSortState(sort);
	}, [sort]);

	useEffect(() => {
		if (deleting) return;
		const botIds = bots.map((bot) => bot.id);
		if (botIds.length === 0) {
			setSpendByBotId({});
			return;
		}
		setSpendByBotId((current) => {
			const next: Record<string, MyBotSpendLoadState> = {};
			for (const botId of botIds) {
				next[botId] = current[botId] ?? { status: "loading" };
			}
			return next;
		});
		let cancelled = false;
		void (async () => {
			const result = await api<{ spendByBotId: Record<string, BotTokenSpendSummary> }>("/api/me/bots/token-spend");
			if (cancelled) {
				return;
			}
			setSpendByBotId(() => {
				const next: Record<string, MyBotSpendLoadState> = {};
				for (const botId of botIds) {
					const summary = result.ok ? result.data.spendByBotId[botId] : undefined;
					next[botId] = result.ok && summary ?
						{ status: "loaded", summary }
					:	{ status: "error", message: result.ok ? "Token spend summary was missing." : result.message };
				}
				return next;
			});
		})();
		return () => {
			cancelled = true;
		};
	}, [deleting, spendFetchKey]);

	const visibleRecords = useMemo(() => groups.flatMap((group) => group.rows), [groups]);
	const visibleBotIds = useMemo(() => visibleRecords.map(({ bot }) => bot.id), [visibleRecords]);
	const selectedBots = visibleRecords.filter(({ bot }) => selectedBotIds.has(bot.id)).map(({ bot }) => bot);
	const confirmedBots = confirm ? visibleRecords.map(({ bot }) => bot).filter((bot) =>
		confirm.kind === "delete" ? confirm.ids.includes(bot.id) : Object.hasOwn(confirm.ticks, bot.id),
	) : [];
	const confirmedTicks = myBotsRunTickSelection(confirmedBots);
	const confirmedCount = confirmedBots.length;
	const overallSpendTotal = useMemo(() => myBotsSpendTotal(visibleRecords), [visibleRecords]);
	const selectedTickRun = myBotsRunTickSelection(selectedBots);
	const selectedTickSpread = myBotsSpreadTickSelection(selectedBots);
	const selectedCount = selectedBots.length;
	const hasUnknownSelection = selectedBots.some((bot) => bot.tick === "unknown");
	const allVisibleSelected = visibleBotIds.length > 0 && visibleBotIds.every((id) => selectedBotIds.has(id));
	const someVisibleSelected = visibleBotIds.some((id) => selectedBotIds.has(id));

	useEffect(() => {
		const visible = new Set(visibleBotIds);
		setSelectedBotIds((ids) => {
			const next = new Set([...ids].filter((id) => visible.has(id)));
			return next.size === ids.size ? ids : next;
		});
	}, [visibleBotIds]);

	useEffect(() => {
		if (selectAllRef.current) {
			selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected;
		}
	}, [allVisibleSelected, someVisibleSelected]);

	function toggleSort(key: MyBotsSortKey): void {
		setSort((current) =>
			current.key === key ?
				{ key, direction: current.direction === "asc" ? "desc" : "asc" }
			:	{ key, direction: "asc" },
		);
	}

	function toggleAllVisible(): void {
		setSelectedBotIds((current) => {
			const next = new Set(current);
			if (allVisibleSelected) {
				for (const id of visibleBotIds) {
					next.delete(id);
				}
			} else {
				for (const id of visibleBotIds) {
					next.add(id);
				}
			}
			return next;
		});
	}

	function toggleGroup(botIds: string[]): void {
		setSelectedBotIds((current) => {
			const next = new Set(current);
			const allGroupSelected = botIds.length > 0 && botIds.every((id) => next.has(id));
			for (const id of botIds) {
				if (allGroupSelected) {
					next.delete(id);
				} else {
					next.add(id);
				}
			}
			return next;
		});
	}

	function toggleBot(botId: string): void {
		setSelectedBotIds((current) => {
			const next = new Set(current);
			if (next.has(botId)) {
				next.delete(botId);
			} else {
				next.add(botId);
			}
			return next;
		});
	}

	function openTickConfirmation(kind: TickAction): void {
		setConfirm({ kind, ticks: participantTicks(selectedBots.map((bot) => bot.id), selectedBots), status: "ready" });
	}

	function closeConfirmation(): void {
		confirmRef.current = null;
		setConfirm(null);
	}

	async function confirmTicks(intent: Exclude<MyBotsConfirmation, { kind: "delete" }>): Promise<void> {
		const ids = Object.keys(intent.ticks);
		const checking = { ...intent, status: "checking" } as const;
		confirmRef.current = checking;
		setConfirm(checking);
		const fresh = await onReadBots();
		if (confirmRef.current !== checking) return;
		if (!fresh) {
			setConfirm(intent);
			return;
		}
		const visible = fresh.filter((bot) => matchesFilter(
			botFilter, bot.handle, bot.displayName, bot.shortBio, bot.homeWorldHandle, worldsByHandle.get(bot.homeWorldHandle)?.name,
		));
		const ticks = participantTicks(ids, visible);
		if (participantTicksChanged(intent.ticks, ticks)) {
			setConfirm({ ...intent, ticks, status: "changed" });
			return;
		}
		closeConfirmation();
		if (intent.kind === "spread") {
			await onSpreadBotTicks(visible.filter((row) => ticks[row.id] === "enabled" || ticks[row.id] === "paused"));
		} else {
			await onRunBotTicks(visible.filter((row) => ticks[row.id] === "enabled"));
		}
	}

	return (
		<div className="main-inner">
			<div className="page-header">
				<div>
					<h1>My bots</h1>
					<p className="sub">All bots you own across every world.</p>
				</div>
				<div className="actions bot-table-bulk-actions">
					{selectedCount > 0 && <span className="selection-count">{selectedCount} selected</span>}
					{(current || reloading) && selectedCount > 0 && (
						<>
							<button className="btn danger" disabled={!current} onClick={() => setConfirm({ kind: "delete", ids: selectedBots.map((bot) => bot.id) })} type="button">
								<Icon name="trash" size={14} />
								Delete
							</button>
							<button
								className="btn"
								disabled={!current || selectedTickRun.disabled}
								onClick={() => openTickConfirmation("tick")}
								title={hasUnknownSelection && selectedTickRun.disabled ? participantLists.unavailableTargets : selectedTickRun.title}
								type="button"
							>
								<Icon name="refresh" size={14} />
								Run tick
							</button>
							<button
								className="btn"
								disabled={!current || selectedTickSpread.disabled}
								onClick={() => openTickConfirmation("spread")}
								title={hasUnknownSelection && selectedTickSpread.disabled ? participantLists.unavailableTargets : selectedTickSpread.title}
								type="button"
							>
								<Icon name="clock" size={14} />
								Spread ticks
							</button>
							{selectedTickRun.disabled && (
								<button className="btn" disabled={!current} onClick={() => void onReadBots()} type="button">{topbar.refresh}</button>
							)}
						</>
					)}
				</div>
			</div>
			{(!deleting || read.kind !== "stale") &&
				<ParticipantListNotice hasRows={visibleRecords.length > 0} read={read} onRetry={() => void onReadBots()} />}
			{bots.length === 0 ?
				current && <EmptyState title="You do not own any bots yet">
					Create one from a world's Bots tab.
				</EmptyState>
			:	<>
					<FilterBox
						label="Filter bots"
						onChange={setBotFilter}
						placeholder="Filter by u/handle, display name, or world"
						value={botFilter}
					/>
					{groups.length === 0 ?
						<div className="empty compact-empty">No bots match this filter.</div>
					:	<div className="bot-table-shell">
							<div className="bot-table-scroll" onFocusCapture={scrollFocusedTableRow}>
								<table className="bot-table">
									<colgroup>
										<col className="bot-table-select-col" />
										<col className="bot-table-avatar-col" />
										<col className="bot-table-username-col" />
										<col className="bot-table-display-col" />
										<col className="bot-table-time-col" />
										<col className="bot-table-time-col" />
										<col className="bot-table-model-col" />
										<col className="bot-table-spend-col" />
									</colgroup>
									<thead>
										<tr>
											<th className="bot-table-check-heading" scope="col">
												<input
													aria-label={allVisibleSelected ? "Clear visible bot selection" : "Select all visible bots"}
													checked={allVisibleSelected}
													disabled={!current || visibleBotIds.length === 0}
													onChange={toggleAllVisible}
													ref={selectAllRef}
													type="checkbox"
												/>
											</th>
											<th className="bot-table-avatar-heading" scope="col">
												<span className="sr-only">Avatar</span>
											</th>
											<MyBotsSortHeader label="u/username" onSort={toggleSort} sort={sort} sortKey="handle" />
											<MyBotsSortHeader label="Display name" onSort={toggleSort} sort={sort} sortKey="displayName" />
											<MyBotsSortHeader label="Last active" onSort={toggleSort} sort={sort} sortKey="lastActive" />
											<MyBotsSortHeader label="Next tick" onSort={toggleSort} sort={sort} sortKey="nextDue" />
											<MyBotsSortHeader label="Current model" onSort={toggleSort} sort={sort} sortKey="model" />
											<MyBotsSortHeader label="$/day" onSort={toggleSort} sort={sort} sortKey="spend" />
										</tr>
									</thead>
									{groups.map((group) => {
										const groupBotIds = group.rows.map((row) => row.bot.id);
										const selectedInGroup = groupBotIds.filter((id) => selectedBotIds.has(id)).length;
										const allGroupSelected = groupBotIds.length > 0 && selectedInGroup === groupBotIds.length;
										const someGroupSelected = selectedInGroup > 0;
										const groupSpendTotal = myBotsSpendTotal(group.rows);
										return (
											<tbody key={group.worldHandle}>
												<tr className="bot-table-group-row">
													<th colSpan={7} scope="rowgroup">
														<span className="bot-table-group-layout">
															<MyBotsGroupCheckbox
																allSelected={allGroupSelected}
																botIds={groupBotIds}
																disabled={!current}
																label={`w/${group.worldHandle}`}
																onToggle={toggleGroup}
																someSelected={someGroupSelected}
															/>
															<span className="bot-table-group-label">
																{group.world ?
																	<SpaLink to={{ route: "world", worldHandle: group.worldHandle }}>
																		<Reference kind="world" link={false} name={group.worldHandle} />
																	</SpaLink>
																:	<Reference kind="world" name={group.worldHandle} />}
															</span>
															<span className="bot-table-group-count">
																{current && `${group.rows.length} bot${group.rows.length === 1 ? "" : "s"}`}
															</span>
														</span>
													</th>
													<td className="bot-table-spend-cell" title={formatMyBotsSpendTotalTitle(groupSpendTotal)}>
														{formatMyBotsSpendTotal(groupSpendTotal)}
													</td>
												</tr>
												{group.rows.map((record) => {
													const { bot } = record;
													const selected = selectedBotIds.has(bot.id);
													return (
														<tr
															className={`bot-table-row ${selected ? "selected" : ""} ${bot.tick === "paused" ? "paused" : ""}`.trim()}
															key={bot.id}
														>
															<td className="bot-table-check-cell">
																<input
																	aria-label={`Select u/${bot.handle}`}
																	checked={selected}
																	disabled={!current}
																	onChange={() => toggleBot(bot.id)}
																	type="checkbox"
																/>
															</td>
															<td className="bot-table-avatar-cell">
																<BotProfileHoverLink
																	bot={bot}
																	className="bot-table-avatar-link"
																	title={`Open ${bot.displayName}`}
																>
																	<Avatar actor="bot" colorSeed={bot.handle} crop={bot.avatarCrop} imageUrl={bot.avatarUrl} name={bot.displayName} size="sm" />
																</BotProfileHoverLink>
															</td>
															<td className="bot-table-username-cell">
																<Reference isBot kind="bot" name={bot.handle} worldHandle={bot.homeWorldHandle} />
															</td>
															<td className="bot-table-display-cell">
																	<BotProfileHoverLink
																		bot={bot}
																		className="bot-table-display-link"
																		title={`Open ${textValue(bot.displayName)}`}
																	>
																		<TranslatableText as="span" text={bot.displayName} />
																	</BotProfileHoverLink>
															</td>
															<td className="bot-table-time-cell">
																<TimeAgoLabel suffix value={bot.lastActiveAt ?? bot.createdAt} />
															</td>
															<td className="bot-table-time-cell">
																{bot.tick === "enabled" ?
																	<TimeUntilLabel value={bot.nextDueAt} />
																: bot.tick === "paused" ? <span className="bot-status-label paused">{participantLists.paused}</span>
																: <span className="bot-status-label">{participantLists.unknownTick}</span>}
															</td>
															<td className="bot-table-model-cell">
																{record.effectiveModel ?
																	<ModelChip model={record.effectiveModel} />
																: effectiveModels.loading ?
																	<LoadingEllipsis />
																:	<span className="muted" title={effectiveModels.error?.message ?? "This participant's configuration did not resolve a model."}>
																		unresolved
																	</span>}
															</td>
															<td className="bot-table-spend-cell" title={formatBotSpendTitle(record.spend)}>
																{formatBotSpendValue(record.spend)}
															</td>
														</tr>
													);
												})}
											</tbody>
										);
									})}
									<tfoot>
										<tr className="bot-table-total-row">
											<th colSpan={7} scope="row">Total</th>
											<td className="bot-table-spend-cell" title={formatMyBotsSpendTotalTitle(overallSpendTotal)}>
												{formatMyBotsSpendTotal(overallSpendTotal)}
											</td>
										</tr>
									</tfoot>
								</table>
							</div>
						</div>
					}
				</>
			}
			<Confirm
				body={<>
					{confirm && (confirm.kind !== "delete" || read.kind === "pending") &&
						<ParticipantListNotice read={read} onRetry={() => void onReadBots()} />}
					{confirm && confirm.kind !== "delete" && <>
						{confirm.status === "changed" && <div className="runtime-message" role="alert">{participantLists.changedTargets}</div>}
						{confirmedBots.some((bot) => bot.tick === "unknown") && <div className="runtime-message" role="status">{participantLists.unavailableTargets}</div>}
					</>}
					{confirmAction === "delete" ?
						<>
							This will remove {confirmedCount} selected bot{confirmedCount === 1 ? "" : "s"} from your active bot list.
						</>
					: confirmAction === "tick" ?
						<>
							This will start a tick for {confirmedTicks.targetCount} selected active bot{confirmedTicks.targetCount === 1 ? "" : "s"}.
							{confirmedTicks.pausedCount > 0 && (
								<> {confirmedTicks.pausedCount} paused selected bot{confirmedTicks.pausedCount === 1 ? "" : "s"} will be skipped.</>
							)}
						</>
					: confirmAction === "spread" ?
						<>
							This will reschedule {confirmedTicks.targetCount} checked bot{confirmedTicks.targetCount === 1 ? "" : "s"} so their ticks are spread out. The checked bot that is due soonest, among those that are not paused, becomes due now.
							{confirmedTicks.pausedCount > 0 && (
								<> {confirmedTicks.pausedCount} checked bot{confirmedTicks.pausedCount === 1 ? "" : "s"} stay{confirmedTicks.pausedCount === 1 ? "s" : ""} unchanged because {confirmedTicks.pausedCount === 1 ? "it is" : "they are"} paused.</>
							)}
							{" "}A checked bot that is running when you confirm stays unchanged.
						</>
					:	null}
				</>}
				confirmText={
					confirmAction === "delete" ?
						`Delete ${confirmedCount} bot${confirmedCount === 1 ? "" : "s"}`
					: confirmAction === "tick" ?
						`Run ${confirmedTicks.targetCount} tick${confirmedTicks.targetCount === 1 ? "" : "s"}`
					:	"Spread ticks"
				}
				danger={confirmAction === "delete"}
				disabled={!current || (confirm?.kind === "delete" ? confirmedCount === 0 :
					confirm?.status === "checking" || confirmedTicks.disabled)}
				onClose={closeConfirmation}
				onConfirm={() => {
					if (confirm?.kind === "delete") void onDeleteBots(confirmedBots);
					else if (confirm) {
						void confirmTicks(confirm);
						return false;
					}
				}}
				open={Boolean(confirm)}
				title={
					confirmAction === "delete" ? "Delete selected bots?"
					: confirmAction === "tick" ? "Run selected ticks?"
					: "Spread bot ticks?"
				}
			/>
		</div>
	);
}

function ModelChip({ model }: { model: string }) {
	return (
		<span
			className="bot-table-model-chip"
			style={{ "--model-h": String(modelColorHue(model)) } as CSSProperties}
			title={model}
		>
			{model}
		</span>
	);
}

function formatBotSpendValue(spend: MyBotSpendLoadState | undefined): ReactNode {
	if (!spend || spend.status === "loading") {
		return <LoadingEllipsis />;
	}
	if (spend.status === "error" || spend.summary.last24Hours.unknownCost) {
		return "$?";
	}
	return formatTokenCostParts(spend.summary.last24Hours.cost ?? 0, 4);
}

function formatBotSpendTitle(spend: MyBotSpendLoadState | undefined): string {
	if (!spend || spend.status === "loading") {
		return "Token spend is loading.";
	}
	if (spend.status === "error") {
		return `Token spend could not be loaded: ${spend.message}`;
	}
	const last24 = spend.summary.last24Hours;
	const average = spend.summary.average;
	const last24Cost = last24.unknownCost ? "unknown" : formatTokenCost(last24.cost ?? 0);
	const averageCost =
		average.noCurrentModelUsage ? "$0.00/day; no tracked requests for the current model"
		: average.unknownCost ? "unknown/day"
		: `${formatTokenCost(average.costPerDay ?? 0)}/day`;
	return [
		`24h: ${last24Cost} across ${last24.requestCount} tracked request${last24.requestCount === 1 ? "" : "s"}.`,
		`Avg/day: ${averageCost}.`,
		`Average window: ${formatFullDate(average.periodStart)} to ${formatFullDate(average.periodEnd)} (${formatAverageDays(average.dayCount)}).`,
		`Current model: ${spend.summary.currentModel}.`,
	].join("\n");
}

function formatMyBotsSpendTotal(total: MyBotsSpendTotal): ReactNode {
	if (total.pendingCount > 0) {
		return <LoadingEllipsis />;
	}
	if (total.unknownCost || total.errorCount > 0) {
		return "$?";
	}
	return formatTokenCostParts(total.cost ?? 0, 4);
}

function formatMyBotsSpendTotalTitle(total: MyBotsSpendTotal): string {
	if (total.pendingCount > 0) {
		return `Loading token spend for ${total.pendingCount} visible bot${total.pendingCount === 1 ? "" : "s"}.`;
	}
	if (total.errorCount > 0) {
		return `Total is unknown because token spend failed to load for ${total.errorCount} visible bot${total.errorCount === 1 ? "" : "s"}.`;
	}
	if (total.unknownCost) {
		return `Total is unknown because at least one visible tracked request did not report cost. Known subtotal: ${formatTokenCost(total.knownCost)}.`;
	}
	return `${formatTokenCost(total.cost ?? 0)} across ${total.requestCount} tracked 24h request${total.requestCount === 1 ? "" : "s"}.`;
}

function LoadingEllipsis() {
	return (
		<span aria-label="Loading" className="loading-ellipsis">
			<span>.</span>
			<span>.</span>
			<span>.</span>
		</span>
	);
}

function MyBotsSortHeader({
	label,
	onSort,
	sort,
	sortKey,
}: {
	label: string;
	onSort: (key: MyBotsSortKey) => void;
	sort: MyBotsSortState;
	sortKey: MyBotsSortKey;
}) {
	const active = sort.key === sortKey;
	return (
		<th aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"} scope="col">
			<button className={`bot-table-sort ${active ? "active" : ""}`} onClick={() => onSort(sortKey)} type="button">
				<span>{label}</span>
				{active && <Icon name={sort.direction === "asc" ? "arrowUp" : "arrowDown"} size={12} />}
			</button>
		</th>
	);
}

function MyBotsGroupCheckbox({
	allSelected,
	botIds,
	disabled,
	label,
	onToggle,
	someSelected,
}: {
	allSelected: boolean;
	botIds: string[];
	disabled: boolean;
	label: string;
	onToggle: (botIds: string[]) => void;
	someSelected: boolean;
}) {
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (inputRef.current) {
			inputRef.current.indeterminate = someSelected && !allSelected;
		}
	}, [allSelected, someSelected]);
	return (
		<input
			aria-label={allSelected ? `Clear ${label} bot selection` : `Select all bots in ${label}`}
			checked={allSelected}
			className="bot-table-group-checkbox"
			disabled={disabled || botIds.length === 0}
			onChange={() => onToggle(botIds)}
			ref={inputRef}
			type="checkbox"
		/>
	);
}

function readMyBotsSortState(): MyBotsSortState {
	try {
		return parseMyBotsSortState(window.localStorage.getItem(myBotsSortStorageKey));
	} catch {
		return defaultMyBotsSortState;
	}
}

function writeMyBotsSortState(sort: MyBotsSortState): void {
	try {
		window.localStorage.setItem(myBotsSortStorageKey, JSON.stringify(sort));
	} catch {
		// Browser storage can be unavailable; the table still sorts for the current render.
	}
}







function timestampSortValue(value: string | null | undefined): number | null {
	if (!value) {
		return null;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}
