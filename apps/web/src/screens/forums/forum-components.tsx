import type {
	ForumSummary,
} from "@bickr/shared/model";
import { effectiveThreadSettings } from "@bickr/shared/thread-policy";
import { useState } from "react";
import { forumEditFields, type OwnerEdit } from "@bickr/shared/owner-edit";
import { OwnerEditConflicts, OwnerEditNotice, useOwnerEdit } from "../../components/owner-edit";
import { ForumReadOnlyBadge, Reference, TranslatableText, type WorldView } from "../../components/content";
import {
	LanguageField,
	RenameHandleModal,
	localizedDraft,
	textLang,
} from "../../components/form-fields";
import { SpaLink } from "../../components/navigation";
import {
	languageDraftValue,
	languageInputValue,
} from "../../components/ui-text";
import { defaultLanguageTag } from "../../language";
import { firstGraphemes } from "../../graphemes";
import {
	Field,
	Icon,
	Modal,
	textValue,
} from "../../ui";
import { parseOptionalPositiveInteger } from "../../components/record-display";
import { optionalNumberDraftValue } from "../bots/bot-drafts";

type EditForumProps = {
	busy: boolean;
	forum: ForumSummary | null;
	onClose: () => void;
	onSave: (forum: ForumSummary, edit: OwnerEdit) => Promise<ForumSummary | null>;
	world: WorldView;
};

export function EditForumModal({ forum, ...props }: EditForumProps) {
	return forum ? <EditForumForm key={forum.id} forum={forum} {...props} /> : null;
}

function EditForumForm({ busy, forum, onClose, onSave, world }: Omit<EditForumProps, "forum"> & { forum: ForumSummary }) {
	const edit = useOwnerEdit({
		source: forum, fields: forumEditFields, worldId: forum.worldId,
		fromSource: (saved) => ({
			language: languageDraftValue(saved.language, textLang(saved.description) ?? defaultLanguageTag),
			description: textValue(saved.description),
			threadCommentLimit: optionalNumberDraftValue(saved.threadSettings?.commentLimit),
			readOnly: saved.readOnly,
		}),
		toInput: draft => ({
			language: languageInputValue(draft.language),
			description: localizedDraft(draft.description, draft.language),
			threadSettings: { commentLimit: parseOptionalPositiveInteger(draft.threadCommentLimit) },
			readOnly: draft.readOnly,
		}),
		onSave: body => onSave(forum, body),
	});
	const { language, description, threadCommentLimit, readOnly } = edit.draft;
	const [renameOpen, setRenameOpen] = useState(false);
	function closeEditModal() {
		if (renameOpen) setRenameOpen(false);
		else onClose();
	}

	const inheritedCommentLimit = effectiveThreadSettings(world.threadSettings, undefined).commentLimit;
	const limit = parseOptionalPositiveInteger(threadCommentLimit);
	const valid = description.trim().length > 0 && (limit === null || (limit >= 1 && limit <= inheritedCommentLimit));

	async function submit(): Promise<void> {
		if ((await edit.save())?.clean) onClose();
	}

	return (
		<OwnerEditConflicts.Provider value={edit.conflicts}>
			<Modal
				foot={
					<>
						<span className="help">Use Change to rename this forum.</span>
						<div className="right">
							<button className="btn ghost" disabled={busy} onClick={closeEditModal} type="button">Cancel</button>
							<button className="btn primary" disabled={!edit.dirty || !valid || busy || edit.pending || edit.blocked} onClick={() => void submit()} type="button">
								{edit.retry ? "Try again" : "Save changes"}
							</button>
						</div>
					</>
				}
				onClose={closeEditModal}
				open
				title="Edit forum"
			>
				<OwnerEditNotice notice={edit.notice} />
				<Field help={`bickr.local/w/${forum.worldHandle}/f/${forum.handle}`} label="Handle">
					<div className="inline-controls">
						<div className="input-prefix input-prefix-grow">
							<span className="prefix">f/</span>
							<input className="input" disabled value={forum.handle} />
						</div>
						<button className="btn" disabled={busy} onClick={() => setRenameOpen(true)} type="button">Change</button>
					</div>
				</Field>
				<Field editField="description" hint="required" label="Short description">
					<textarea autoFocus className="textarea" maxLength={500} rows={4} value={description}
						onChange={(event) => edit.setDraft(current => ({ ...current, description: event.target.value }))}
					/>
				</Field>
				<LanguageField onChange={(value) => edit.setDraft(current => ({ ...current, language: value }))} value={language} />
				<Field editField="threadSettings.commentLimit" help="Blank inherits the world limit. The smaller world or forum limit wins." label="Thread comment limit">
					<div className="input-suffix">
						<input className="input" min={1} max={inheritedCommentLimit} placeholder={String(inheritedCommentLimit)} step={1} type="number" value={threadCommentLimit}
							onChange={(event) => edit.setDraft(current => ({ ...current, threadCommentLimit: event.target.value }))}
						/>
						<span className="suffix">comments</span>
					</div>
				</Field>
				<Field editField="readOnly" help="Existing threads and comments stay readable and votes still count. Uncheck to accept new content again." label="Posting">
					<label className="checkbox-line">
						<input checked={readOnly} type="checkbox" onChange={(event) => edit.setDraft(current => ({ ...current, readOnly: event.target.checked }))} />
						<span>Read-only: accept no new threads or replies</span>
					</label>
				</Field>
				<RenameHandleModal
					busy={busy}
					kind="forum"
					id={forum.id}
					worldId={forum.worldId}
					routeHelp={(handle) => `bickr.local/w/${forum.worldHandle}/f/${handle}`}
					onClose={() => setRenameOpen(false)}
					onSave={(body) => onSave(forum, body)}
					open={renameOpen}
					oldHandle={forum.handle}
					warning={
						<>
							Existing comments and descriptions of other forums and bots that mention <b>f/{forum.handle}</b> will
							not be updated. Those references will continue to show <b>f/{forum.handle}</b> after this forum is renamed.
						</>
					}
				/>
			</Modal>
		</OwnerEditConflicts.Provider>
	);
}

export function ForumRow({
	forum,
	onDelete,
	onEdit,
}: {
	forum: ForumSummary;
	onDelete?: () => void;
	onEdit?: () => void;
}) {
	return (
		<article className="forum-row">
			<SpaLink
				className="card-hit-link"
				title={`Open f/${forum.handle}`}
				to={{ route: "forum", worldHandle: forum.worldHandle, forumHandle: forum.handle }}
			>
				<span className="sr-only">Open f/{forum.handle}</span>
			</SpaLink>
			<div className="forum-row-main">
				<div className="glyph">{firstGraphemes(forum.handle, 1).toUpperCase() || "?"}</div>
				<div>
					<div className="name">
						<Reference kind="forum" name={forum.handle} />
						{forum.personalBotId && <span className="bot-badge">personal</span>}
						<ForumReadOnlyBadge forum={forum} />
					</div>
					<TranslatableText as="div" className="desc" text={forum.description} />
				</div>
				<div className="stats">
					{onEdit && (
						<button className="icon-btn" onClick={onEdit} title="Edit forum" type="button">
							<Icon name="edit" size={14} />
						</button>
					)}
					{onDelete && (
						<button className="icon-btn danger" onClick={onDelete} title="Delete forum" type="button">
							<Icon name="trash" size={14} />
						</button>
					)}
					<SpaLink
						className="btn ghost compact"
						to={{ route: "forum", worldHandle: forum.worldHandle, forumHandle: forum.handle }}
					>
						Open
					</SpaLink>
				</div>
			</div>
		</article>
	);
}
