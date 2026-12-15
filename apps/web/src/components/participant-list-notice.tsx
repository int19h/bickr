import type { ParticipantListRead } from "../participant-list-read";
import { useUiText } from "./ui-text";

export function ParticipantListNotice({ read, onRetry }: { read: ParticipantListRead; onRetry: () => void }) {
	const { participantLists: text, topbar } = useUiText();
	if (read.kind === "current") return null;
	const message = read.kind === "over-limit"
		? text.overLimit.replace("{cap}", String(read.cap))
		: read.kind === "pending" ? text.loading : text[read.kind];
	return (
		<div className="runtime-message" role={read.kind === "pending" ? "status" : "alert"}>
			{message}
			{read.kind !== "pending" && (
				<>{" "}<button className="btn compact" onClick={onRetry} type="button">{topbar.refresh}</button></>
			)}
		</div>
	);
}
