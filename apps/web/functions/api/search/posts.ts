import { ok } from "@bickr/shared/api";
import { classifySubstringQuery, requireAcceptedSubstringQuery } from "@bickr/shared/indexed-substring-search";
import {
	normalizePostSearchFilters,
	parsePostSearchTypes,
	parseSearchPage,
	projectPostSearchResponse,
	searchPosts,
} from "@bickr/shared/post-search";
import { type AppEnv } from "../_auth";
import { pageErrorResponse } from "../_errors";

export const onRequestGet: PagesFunction<AppEnv> = async ({ env, request }) => {
	try {
		const url = new URL(request.url);
		const query = requireAcceptedSubstringQuery(classifySubstringQuery(url.searchParams.get("q")));
		const types = parsePostSearchTypes(url.searchParams.get("types"));
		const page = parseSearchPage(url.searchParams.get("page"));
		const filters = normalizePostSearchFilters({
			world: url.searchParams.get("world"),
			forum: url.searchParams.get("forum"),
			author: url.searchParams.get("author"),
		});
		const search = await searchPosts(env.BICKR_D1, {
			...filters,
			page,
			query: query.text,
			types,
		});
		return ok({ search: projectPostSearchResponse(search) });
	} catch (error) {
		return pageErrorResponse(error);
	}
};
