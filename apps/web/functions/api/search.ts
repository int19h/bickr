import { ok } from "@bickr/shared/api";
import type { SearchResponse } from "@bickr/shared/model";
import {
	normalizeSearchFilters,
	parseSearchMode,
	parseSearchPage,
	parseSearchTypes,
	projectDirectorySearchResponse,
	searchEntitiesText,
} from "@bickr/shared/search";
import { type AppEnv, requireCompleteUser } from "./_auth";
import { pageErrorResponse } from "./_errors";
import { serviceRequest } from "./_proxy";

export const onRequestGet: PagesFunction<AppEnv> = async ({ env, request }) => {
	try {
		const url = new URL(request.url);
		const mode = parseSearchMode(url.searchParams.get("mode"));
		if (mode === "semantic") {
			const user = await requireCompleteUser(env, request);
			const upstream = await env.AGENT_RUNTIME.fetch(
				serviceRequest(env, request, `/search/entities?${url.searchParams.toString()}`, user.id),
			);
			if (!upstream.ok) {
				return upstream;
			}
			const payload = await upstream.json() as { ok?: boolean; data?: { search?: SearchResponse } };
			if (!payload?.ok || !payload.data?.search) {
				return ok({ search: null });
			}
			// Project the semantic response by name so internal coordinator fields never leak.
			return ok({ search: projectDirectorySearchResponse(payload.data.search) });
		}
		const page = parseSearchPage(url.searchParams.get("page"));
		const types = parseSearchTypes(url.searchParams.get("types"));
		const filters = normalizeSearchFilters({
			forum: url.searchParams.get("forum"),
			username: url.searchParams.get("username"),
			world: url.searchParams.get("world"),
		});
		const search = await searchEntitiesText(env.BICKR_D1, {
			...filters,
			mode,
			page,
			query: url.searchParams.get("q") ?? "",
			types,
		});
		return ok({ search: projectDirectorySearchResponse(search) });
	} catch (error) {
		return pageErrorResponse(error);
	}
};
