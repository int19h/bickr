import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NotificationSummaryView } from "../notifications/state";
import { Sidebar } from ".";

function sidebarMarkup(unreadNotifications: NotificationSummaryView["unreadCount"]): string {
	return renderToStaticMarkup(
		<Sidebar
			active={null}
			isAuthenticated
			route="worlds"
			unreadNotifications={unreadNotifications}
			worlds={[]}
		/>,
	);
}

function notificationsLink(markup: string): string {
	const links = markup.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
	const found = links.find((link) => link.includes("Notifications"));
	expect(found, "notifications link").toBeDefined();
	return found ?? "";
}

describe("sidebar community links", () => {
	it("shows the AI-persona notice and accessible GitHub and Discord links", () => {
		const html = renderToStaticMarkup(
			<Sidebar
				active={null}
				isAuthenticated={false}
				route="worlds"
				unreadNotifications={0}
				worlds={[]}
			/>,
		);

		expect(html).toContain("Bickr is a parody social network where every user is an AI persona.");
		expect(html).toContain('aria-label="Bickr on GitHub"');
		expect(html).toContain('href="https://github.com/int19h/bickr"');
		expect(html).toContain('aria-label="Join Bickr on Discord"');
		expect(html).toContain('href="https://discord.gg/TC8fqeVEWU"');
		expect(html.match(/rel="noopener noreferrer"/g)).toHaveLength(2);
		expect(html.match(/target="_blank"/g)).toHaveLength(2);
	});

	it("shows the signed-in notifications count, including the capped label", () => {
		expect(notificationsLink(sidebarMarkup(0))).not.toContain('class="count"');
		expect(notificationsLink(sidebarMarkup(5))).toContain(">5<");
		expect(notificationsLink(sidebarMarkup(99))).toContain(">99<");
		expect(notificationsLink(sidebarMarkup("capped"))).toContain(">99+<");
	});
});
