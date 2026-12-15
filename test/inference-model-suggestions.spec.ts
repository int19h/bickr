import { onRequestGet } from "../apps/web/functions/api/me/inference-configurations/model-suggestions";
import { authCookie, authCookieFor, contextFor, expect, it, testEnv, userIdForHandle } from "./helpers/index-harness";

const path = "http://example.com/api/me/inference-configurations/model-suggestions";
const date = "2026-12-01T00:00:00.000Z";
const db = testEnv.BICKR_D1;

async function addOverrides(owner: string, items: unknown[]) {
	const root = `${owner}-account`;
	await db.batch([
		db.prepare(`INSERT INTO inference_configurations
			(configuration_id, owner_user_id, kind, revision, created_at, updated_at)
			VALUES (?1, ?2, 'account_default', 1, ?3, ?3)`).bind(root, owner, date),
		db.prepare(`INSERT INTO inference_configurations
		(configuration_id, owner_user_id, kind, parent_id, custom_name, custom_name_key, overrides_json, revision, created_at, updated_at)
		SELECT ?2 || '-' || key, ?2, 'custom', ?3, 'Model ' || key, 'model-' || key, value, 1, ?4, ?4
		FROM json_each(?1)`).bind(JSON.stringify(items), owner, root, date),
	]);
}

function suggestions(cookie: string) {
	return onRequestGet(contextFor<typeof onRequestGet>(new Request(path, { headers: { cookie } })));
}

it("returns sorted distinct typed model overrides for the authenticated owner", async () => {
	const cookie = await authCookie();
	const owner = await userIdForHandle("octocat");
	const foreign = await authCookieFor({ subject: "suggestion-foreign", login: "suggestion-foreign", displayName: "Foreign" });
	const foreignOwner = await userIdForHandle("suggestion-foreign");
	await addOverrides(owner, [
		{ model: { kind: "value", value: " z/model " } },
		{ model: { kind: "value", value: "a/model" } },
		{ model: { kind: "value", value: "z/model" } },
		{ model: { kind: "value", value: "  " } },
		{ model: { kind: "value", value: 123 } },
		{ model: { kind: "inherit" } },
		{ model: "legacy/model" },
		{},
	]);
	await addOverrides(foreignOwner, [{ model: { kind: "value", value: "foreign/model" } }]);
	expect(await (await suggestions(cookie)).json()).toEqual({ ok: true, data: { models: ["a/model", "z/model"] } });
	expect(await (await suggestions(foreign)).json()).toEqual({ ok: true, data: { models: ["foreign/model"] } });
	expect((await suggestions("")).status).toBe(401);
});

it("caps the sorted result at one hundred models", async () => {
	const cookie = await authCookie();
	const owner = await userIdForHandle("octocat");
	const models = Array.from({ length: 101 }, (_, i) => `p/m${String(i).padStart(3, "0")}`);
	await addOverrides(owner, models.map((value) => ({ model: { kind: "value", value } })).reverse());
	expect(await (await suggestions(cookie)).json()).toEqual({ ok: true, data: { models: models.slice(0, 100) } });
});
