import { ParticipantListNotice } from "../../components/participant-list-notice";
import { useUiText } from "../../components/ui-text";
import { participantTicks, participantTicksChanged, type ParticipantListRead } from "../../participant-list-read";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { maxSpotlightFocusLength } from "@bickr/shared/validation";
import { makeId } from "@bickr/shared/ids";
import type { OwnedBotListItem, ForumSummary, SpotlightTargetType } from "@bickr/shared/model";
import {
	TranslatableText,
	type WorldView,
} from "../../components/content";
import {
	Avatar,
	Field,
	Icon,
	ToastContext,
} from "../../ui";
import { matchesFilter, sortByHandle } from "../../components/record-display";
import {
	sendSpotlightInBatches,
	type SpotlightDeliveryFailure,
} from "./spotlight-delivery";

const focusHint = "Injected thought in first person.";

type SpotlightRun = {
	/** The participants this run was started for; later selection edits cannot change it. */
	botIds: string[];
	processed: number;
};

export function SpotlightPanel({
	commentIds,
	forum,
	initialFocusText = "",
	onClear,
	ownedBots,
	ownedBotsRead,
	onReadOwnedBots,
	targetType,
	threadId,
	threadIds,
	world,
}: {
	commentIds: string[];
	forum: ForumSummary;
	initialFocusText?: string;
	onClear: () => void;
	ownedBots: OwnedBotListItem[];
	ownedBotsRead: ParticipantListRead;
	onReadOwnedBots: () => Promise<OwnedBotListItem[] | null>;
	targetType: SpotlightTargetType;
	threadId?: string;
	threadIds: string[];
	world: WorldView;
}) {
	const toast = useContext(ToastContext);
	const [selectedBots, setSelectedBots] = useState<Record<string, boolean>>({});
	const [botSearch, setBotSearch] = useState("");
	const [focusText, setFocusText] = useState(() => initialFocusText);
	const [checking, setChecking] = useState(false);
	const [run, setRun] = useState<SpotlightRun | null>(null);
	// Keyed by participant rather than accumulated: a participant has one
	// current reason for still being owed the spotlight, and a retry replaces it
	// rather than listing it again beside the reason it superseded.
	const [failures, setFailures] = useState<Record<string, string>>({});
	const [message, setMessage] = useState("");
	// The run's identity, minted here rather than by the server: a first batch
	// whose response is lost has to be retryable under the same id, and the
	// server can only recognise the retry as the same run if the id predates the
	// request. Retained across retries so a participant an earlier attempt
	// already reached is skipped instead of spotlighted twice, and re-minted
	// when the spotlight itself changes — a different selection or focus is a
	// different run, and the server refuses to continue one under the other's
	// id.
	const spotlightRunRef = useRef<{ key: string; spotlightId: string } | null>(null);
	const abortRef = useRef<AbortController | null>(null);
	const focusRef = useRef<HTMLTextAreaElement>(null);
	const sending = checking || run !== null;
	const current = ownedBotsRead.kind === "current";
	const { participantLists, topbar } = useUiText();
	const focusTooLong = focusText.length > maxSpotlightFocusLength;
	useEffect(() => {
		if (ownedBotsRead.kind !== "denied") return;
		abortRef.current?.abort();
		setSelectedBots({});
		setChecking(false);
		setFailures({});
		setMessage("");
	}, [ownedBotsRead.kind]);
	const worldOwnedBots = useMemo(
		() => ownedBots.filter((bot) => bot.homeWorldId === world.id),
		[ownedBots, world.handle, world.id],
	);
	const eligibleBots = useMemo(
		() =>
			sortByHandle(worldOwnedBots.filter((bot) => bot.tick === "enabled")),
		[worldOwnedBots],
	);
	const pickedIds = Object.keys(selectedBots).filter((id) => selectedBots[id]);
	const unavailable = pickedIds.some((id) => !worldOwnedBots.some((bot) => bot.id === id));
	const visibleBots = useMemo(
		() => sortByHandle(worldOwnedBots.filter((bot) => (bot.tick !== "paused" || selectedBots[bot.id])
			&& matchesFilter(botSearch, bot.displayName, bot.handle))),
		[botSearch, selectedBots, worldOwnedBots],
	);
	const botIds = eligibleBots.filter((bot) => selectedBots[bot.id]).map((bot) => bot.id);
	const targetIds = targetType === "threads" ? threadIds : commentIds;
	const handleById = useMemo(() => new Map(ownedBots.map((bot) => [bot.id, bot.handle])), [ownedBots]);
	const sendDisabled = !current || sending || botIds.length === 0 || targetIds.length === 0 || focusTooLong;
	const failureEntries = Object.entries(failures);
	const selectable = visibleBots.filter((bot) => bot.tick === "enabled");
	const allVisibleSelected = selectable.length > 0 && selectable.every((bot) => selectedBots[bot.id]);

	useEffect(() => {
		if (!initialFocusText) {
			return;
		}
		setFocusText((current) => current.trim() ? current : initialFocusText);
	}, [initialFocusText]);

	useLayoutEffect(() => {
		const box = focusRef.current;
		if (!box?.parentElement) return;
		breakLinesAgain(box);
		dropLeftoverScrollbar(box, box.parentElement);
	}, [focusText]);

	// The panel width and the font size also change how many lines the text
	// needs. The wrapper has the height that the text needs without a scrollbar,
	// so it changes size whenever a scrollbar can become unnecessary.
	useEffect(() => {
		const box = focusRef.current;
		const wrapper = box?.parentElement;
		if (!wrapper || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => dropLeftoverScrollbar(box, wrapper));
		observer.observe(wrapper);
		return () => observer.disconnect();
	}, []);

	// A run outlives the panel only as far as the batch already in flight; the
	// rest is cancelled so closing really does stop the delivery.
	useEffect(() => () => abortRef.current?.abort(), []);

	function close(): void {
		abortRef.current?.abort();
		onClear();
	}

	function toggleVisibleSelection(): void {
		setSelectedBots((current) => {
			const next = { ...current };
			for (const bot of selectable) {
				next[bot.id] = !allVisibleSelected;
			}
			return next;
		});
	}

	async function send({ autoStartTick }: { autoStartTick: boolean }): Promise<void> {
		if (!current || pickedIds.length === 0 || targetIds.length === 0 || sending || focusTooLong) {
			return;
		}
		const controller = new AbortController();
		abortRef.current = controller;
		setChecking(true);
		const before = participantTicks(pickedIds, worldOwnedBots);
		const fresh = await onReadOwnedBots();
		if (controller.signal.aborted) return;
		setChecking(false);
		if (!fresh) return;
		const ticks = participantTicks(pickedIds, fresh.filter((bot) => bot.homeWorldId === world.id));
		if (participantTicksChanged(before, ticks)) {
			setMessage(participantLists.changedTargets);
			return;
		}
		const snapshot = pickedIds.filter((id) => ticks[id] === "enabled");
		if (snapshot.length === 0) return;
		const runKey = JSON.stringify([targetType, [...targetIds].sort(), focusText.trim() ? focusText : ""]);
		if (spotlightRunRef.current?.key !== runKey) {
			spotlightRunRef.current = { key: runKey, spotlightId: makeId("spt") };
		}
		const spotlightId = spotlightRunRef.current.spotlightId;
		setRun({ botIds: snapshot, processed: 0 });
		setFailures({});
		setMessage("");
		// The rendered list is what the owner sees; this one is what the run
		// decides with, since the state updates below land after each await.
		const runFailures: SpotlightDeliveryFailure[] = [];

		const result = await sendSpotlightInBatches({
			target: {
				worldHandle: world.handle,
				forumHandle: forum.handle,
				targetType,
				threadIds,
				threadId,
				commentIds,
				focusText,
				autoStartTick,
			},
			botIds: snapshot,
			spotlightId,
			signal: controller.signal,
			onBatch: (update) => {
				runFailures.push(...update.failures);
				// Only participants this batch finished with are unchecked, so a
				// one-click retry covers exactly what is still owed.
				const completed = new Set(update.completedBotIds);
				setSelectedBots((current) => Object.fromEntries(
					Object.entries(current).map(([botId, selected]) => [botId, selected && !completed.has(botId)]),
				));
				setFailures((current) => ({ ...current, ...failuresByBotId(update.failures) }));
				setRun((current) =>
					current === null ? current : (
						{ ...current, processed: current.processed + update.completedBotIds.length + update.failures.length }
					),
				);
			},
		});
		abortRef.current = null;
		setRun(null);
		if (result.kind === "aborted") {
			return;
		}
		if (result.kind === "request_failed") {
			setFailures((current) => ({ ...current, ...failuresByBotId(result.failures) }));
			setMessage(result.message);
			toast.push(`Spotlight stopped: ${result.message}`);
			return;
		}
		const alreadyDelivered = result.alreadyDeliveredBotIds.length;
		const delivered = snapshot.length - runFailures.length - alreadyDelivered;
		const resultMessage = spotlightResultMessage({
			autoStartTick,
			delivered,
			alreadyDelivered,
			failures: runFailures.length,
			total: snapshot.length,
		});
		if (runFailures.length > 0) {
			toast.push(resultMessage);
			return;
		}
		toast.push(resultMessage, "success");
		onClear();
	}

	return (
		<aside className="spot-panel" aria-label="Spotlight panel" data-spotlight-ui="true">
			<div className="spot-chrome">
				<div className="spot-head">
					<span className="spot-head-copy">
						Spotlight <b>{targetIds.length}</b> selected {targetType === "threads" ? "thread" : "comment"}
						{targetIds.length === 1 ? "" : "s"} to
					</span>
					<button aria-label="Close spotlight panel" className="icon-btn danger" onClick={close} type="button">
						<Icon name="x" size={14} />
					</button>
				</div>
				<div className="spot-search">
					<Icon name="search" size={13} />
					<input
						aria-label="Filter spotlight recipients"
						className="input"
						disabled={sending}
						onChange={(event) => setBotSearch(event.target.value)}
						placeholder="Filter by display name or username"
						value={botSearch}
					/>
				</div>
			</div>

			<ParticipantListNotice hasRows={visibleBots.length > 0} read={ownedBotsRead} onRetry={() => void onReadOwnedBots()} />
			{current && eligibleBots.length === 0 && (
				<div className="empty compact-empty spot-list-empty">
					{worldOwnedBots.length === 0 ?
						"You need to own at least one bot in this world before sending a spotlight."
					: worldOwnedBots.every((bot) => bot.tick === "paused")
						? "All owned bots in this world are paused. Unpause one before sending a spotlight."
						: null}
					{" "}<button className="btn compact" onClick={() => void onReadOwnedBots()} type="button">{topbar.refresh}</button>
				</div>
			)}
			{current && eligibleBots.length > 0 && pickedIds.length > 0 && botIds.length === 0 && (
				<button className="btn compact" onClick={() => void onReadOwnedBots()} type="button">{topbar.refresh}</button>
			)}
			{visibleBots.length === 0 ? current && eligibleBots.length > 0 &&
				<div className="empty compact-empty spot-list-empty">No unpaused bots match this filter.</div>
			:	<div className="bot-pick-list">
					{visibleBots.map((bot) => {
						const showHomeWorld = bot.homeWorldId !== world.id && bot.homeWorldHandle !== world.handle;
						return (
							<label
								className={`bot-pick-row ${selectedBots[bot.id] ? "checked" : ""}`}
								key={bot.id}
								// Keyboard focus needs the whole row, but pointer focus must not move it under the pointer.
								onFocus={(event) => {
									if (event.target instanceof Element && event.target.matches(":focus-visible")) {
										event.currentTarget.scrollIntoView({ block: "nearest" });
									}
								}}
							>
								<input
									checked={Boolean(selectedBots[bot.id])}
									className="cb"
									disabled={sending || !current || (bot.tick !== "enabled" && !selectedBots[bot.id])}
									onChange={(event) => setSelectedBots((current) => ({ ...current, [bot.id]: event.target.checked }))}
									type="checkbox"
								/>
									<Avatar actor="bot" colorSeed={bot.handle} crop={bot.avatarCrop} displayPixels={42} imageUrl={bot.avatarUrl} name={bot.displayName} size="sm" />
									<span className="bot-pick-copy">
										<TranslatableText as="span" className="nm" text={bot.displayName} />
									<span className="hd">
										u/{bot.handle}
										{showHomeWorld ? ` / w/${bot.homeWorldHandle}` : ""}
										{bot.tick === "unknown" ? ` · ${participantLists.unknownTick}` : bot.tick === "paused" ? ` · ${participantLists.paused}` : ""}
									</span>
								</span>
							</label>
						);
					})}
					{/* Last in the list, as asked for, but stuck to the bottom of the
					    scroll region so a long fleet cannot hide it. */}
					<div className="bot-pick-all">
						{selectable.length > 0 && <button className="clear-link" disabled={sending || !current} onClick={toggleVisibleSelection} type="button">
							{allVisibleSelected ? `Unselect all (${selectable.length})` : `Select all (${selectable.length})`}
						</button>}
					</div>
				</div>
			}

			<div className="spot-controls">
				<Field label="Focus thought" hint={`${focusText.length} / ${maxSpotlightFocusLength} characters`}>
					<div className="spot-focus" data-sizing-text={focusText || focusHint}>
						<textarea
							aria-label="Focus thought"
							aria-invalid={focusTooLong}
							className="textarea"
							maxLength={maxSpotlightFocusLength}
							disabled={sending}
							onChange={(event) => setFocusText(event.target.value)}
							placeholder={focusHint}
							ref={focusRef}
							value={focusText}
						/>
					</div>
					{focusTooLong && (
						<div role="alert">Focus thought is too long. Shorten it to {maxSpotlightFocusLength} characters before sending.</div>
					)}
				</Field>

				<div aria-live="polite" className="spot-results">
					{unavailable && <div className="spot-status">
						{participantLists.unavailableTargets}{" "}
						<button className="btn compact" disabled={sending} onClick={() => setSelectedBots({})} type="button">{participantLists.clearSelection}</button>
					</div>}
					{message && <div className="spot-status">{message}</div>}
					{failureEntries.length > 0 && (
						<div className="spot-failures">
							{failureEntries.map(([botId, failure]) => (
								<div className="spot-failure" key={botId}>
									<b>u/{handleById.get(botId) ?? botId}</b> {failure}
								</div>
							))}
						</div>
					)}
				</div>
			</div>

			<div className="foot">
				<span className="leftnote">
					{!current ? null
					: eligibleBots.length === 0 ? "No eligible owned bots in this world."
					: sending ? "Delivering. Close to stop the rest."
					: botIds.length === 0 ? "Pick at least one bot."
					: `${botIds.length} bot${botIds.length === 1 ? "" : "s"} selected.`}
				</span>
				{run ?
					<div
						aria-label="Spotlight delivery progress"
						aria-valuemax={run.botIds.length}
						aria-valuemin={0}
						aria-valuenow={run.processed}
						className="spot-progress"
						role="progressbar"
					>
						<span
							className="spot-progress-fill"
							style={{ width: `${run.botIds.length === 0 ? 0 : Math.round((run.processed / run.botIds.length) * 100)}%` }}
						/>
						<span className="spot-progress-copy">
							<span className="spinner" />
							{run.processed} / {run.botIds.length}
						</span>
					</div>
				:	<>
						<button
							className="btn"
							disabled={sendDisabled}
							onClick={() => void send({ autoStartTick: false })}
							type="button"
						>
							Queue
						</button>
						<button
							className="btn primary"
							disabled={sendDisabled}
							onClick={() => void send({ autoStartTick: true })}
							type="button"
						>
							<Icon name="sparkles" size={13} />
							React
						</button>
					</>
				}
			</div>
		</aside>
	);
}

/**
 * WebKit can keep old line breaks in a text box. After a deletion, a shortened
 * last word can stay on its own line although it fits on the line before. After
 * a scrollbar goes, the text can stay as narrow as it was beside it. A changed
 * style makes WebKit break all the lines again. The two values wrap text the
 * same way, so nothing else changes.
 */
function breakLinesAgain(box: HTMLTextAreaElement): void {
	box.style.overflowWrap = box.style.overflowWrap === "anywhere" ? "break-word" : "anywhere";
}

/**
 * Remove the scrollbar of a text box whose text fits without one. A scrollbar
 * that takes up width can cause its own need: the text wraps into more lines
 * beside it, so the browser keeps it. That happens after a longer text gets
 * shorter, and after a paste, which arrives before the box grows. A scrollbar
 * that takes no width cannot do that.
 */
function dropLeftoverScrollbar(box: HTMLTextAreaElement, wrapper: HTMLElement): void {
	if (box.offsetWidth - 2 * box.clientLeft === box.clientWidth) return;
	// The wrapper is as tall as the invisible copy of the text. A copy below its
	// maximum height fits. The margin allows for rounded layout sizes: the
	// maximum is a fifth of a line above three lines.
	const maxHeight = Number.parseFloat(getComputedStyle(wrapper, "::after").maxHeight);
	if (!(wrapper.getBoundingClientRect().height < maxHeight - 1)) return;
	box.style.overflowY = "hidden";
	breakLinesAgain(box);
	// This read makes the browser lay out the text without the scrollbar. After
	// that, it adds one again only if the text does not fit.
	void box.scrollHeight;
	box.style.overflowY = "";
}

function spotlightResultMessage({
	autoStartTick,
	delivered,
	alreadyDelivered,
	failures,
	total,
}: {
	autoStartTick: boolean;
	delivered: number;
	alreadyDelivered: number;
	failures: number;
	total: number;
}): string {
	const action = autoStartTick ?
		`Spotlight sent to ${delivered} bot${delivered === 1 ? "" : "s"}.`
	:	`Spotlight queued for ${delivered} bot${delivered === 1 ? "" : "s"}.`;
	const already = `${alreadyDelivered} bot${alreadyDelivered === 1 ? "" : "s"} already had ${delivered > 0 ? "it" : "the spotlight"}.`;
	if (failures > 0) {
		if (alreadyDelivered === 0) {
			return `Spotlight reached ${delivered} of ${total} bots. ${failures} still selected for retry.`;
		}
		return `${delivered > 0 ? `${action} ` : ""}${already} ${failures} still selected for retry.`;
	}
	return delivered > 0 ? `${action}${alreadyDelivered > 0 ? ` ${already}` : ""}` : already;
}

function failuresByBotId(failures: SpotlightDeliveryFailure[]): Record<string, string> {
	return Object.fromEntries(failures.map((failure) => [failure.botId, failure.message]));
}
