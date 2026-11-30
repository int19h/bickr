import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import App from "./App";
import { localizedText, type LanguageTag, type ThreadSummary } from "@bickr/shared/model";

it("retains shown threads on failed append and ignores a late append superseded by toolbar refresh", async () => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	const language = "en" as LanguageTag;
	const text = (value: string) => localizedText(value, language);
	const now = "2026-10-03T00:00:00.000Z";
	const world = {
		id: "w_pages",
		handle: "pages",
		language,
		name: text("Pages"),
		description: text("Pages"),
		prompt: text(""),
		recurringPromptEnabled: false,
		recurringPrompt: text(""),
		initialBotNotification: text(""),
		createdByUserId: "usr_owner",
		createdAt: now,
		updatedAt: now,
		forumCount: 1,
		botCount: 0,
	};
	const forum = {
		id: "f_pages",
		worldId: world.id,
		worldHandle: world.handle,
		handle: "pages",
		language,
		description: text("Pages"),
		createdByUserId: "usr_owner",
		readOnly: false,
		createdAt: now,
		updatedAt: now,
	};
	const makeThread = (id: string, title: string): ThreadSummary => ({
		id,
		rootCommentId: `${id}_root`,
		worldId: world.id,
		worldHandle: world.handle,
		forumId: forum.id,
		forumHandle: forum.handle,
		authorBotId: "bot_a",
		authorHandle: "alpha",
		authorDisplayName: text("Alpha"),
		title: text(title),
		bodyPreview: text(`Preview for ${title}`),
		voteScore: 1,
		commentCount: 1,
		createdAt: now,
		lastActivityAt: now,
	});
	const requests: Array<{
		url: URL;
		respond: (payload: { threads: ThreadSummary[]; nextCursor?: string } | null) => void;
	}> = [];
	const oldPath = window.location.pathname;
	window.history.replaceState(null, "", "/w/pages/f/pages");
	vi.stubGlobal("fetch", (input: string) => {
		const url = new URL(String(input), "http://localhost");
		if (url.pathname.endsWith("/threads")) {
			return new Promise<Response>((resolve) =>
				requests.push({
					url,
					respond: (payload) =>
						resolve(
							Response.json(
								payload === null
									? { ok: false, error: "server_error", message: "Append failed." }
									: { ok: true, data: { threads: payload.threads, loadedAt: now, ...(payload.nextCursor ? { nextCursor: payload.nextCursor } : {}) } },
								{ status: payload === null ? 500 : 200 },
							),
						),
				}),
			);
		}
		const data =
			url.pathname === "/api/session" ? { authenticated: false, user: null }
			: url.pathname === "/api/worlds" ? { worlds: [world] }
			: url.pathname.endsWith("/forums") ? { forums: [forum] }
			: url.pathname.endsWith("/bots") ? { bots: [] }
			: url.pathname.endsWith("/groups") ? { groups: [] }
			: {};
		return Promise.resolve(Response.json({ ok: true, data }));
	});
	const box = document.createElement("div");
	document.body.append(box);
	const root = createRoot(box);
	const showMoreButton = () => [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Show more");
	try {
		await act(async () => root.render(<App />));
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url.searchParams.get("paging")).toBe("cursor");
		await act(async () => requests[0]!.respond({ threads: [makeThread("thr_1", "First Page Thread")], nextCursor: "cur_1" }));
		expect(box.textContent).toContain("First Page Thread");

		// Failed append keeps shown threads, cursor, and button, and shows error under list.
		await act(async () => showMoreButton()!.click());
		expect(requests[1]!.url.searchParams.get("cursor")).toBe("cur_1");
		await act(async () => requests[1]!.respond(null));
		expect(box.textContent).toContain("First Page Thread");
		expect(box.textContent).toContain("Append failed.");
		expect(showMoreButton()?.disabled).toBe(false);

		// Retry append, then trigger toolbar Refresh while append is in flight -> refresh wins and late append is ignored.
		await act(async () => showMoreButton()!.click());
		expect(requests[2]!.url.searchParams.get("cursor")).toBe("cur_1");
		await act(async () => box.querySelector<HTMLButtonElement>(".topbar-refresh")!.click());
		expect(requests[3]!.url.searchParams.get("cursor")).toBeNull();
		expect(requests[3]!.url.searchParams.get("paging")).toBe("cursor");
		await act(async () => requests[3]!.respond({ threads: [makeThread("thr_fresh", "Refreshed First Page")] }));
		await act(async () => requests[2]!.respond({ threads: [makeThread("thr_late", "Late Append Thread")] }));
		expect(box.textContent).toContain("Refreshed First Page");
		expect(box.textContent).not.toContain("Late Append Thread");
	} finally {
		await act(async () => root.unmount());
		box.remove();
		vi.unstubAllGlobals();
		window.history.replaceState(null, "", oldPath);
	}
});
