import { ok } from "@bickr/shared/api";
import {
	parsePostSearchRequest,
	projectPostSearchResponse,
	searchPosts,
} from "@bickr/shared/post-search";
import { type AppEnv } from "../_auth";
import { pageErrorResponse } from "../_errors";

export const onRequestGet: PagesFunction<AppEnv> = async ({ env, request }) => {
	try {
		const url = new URL(request.url);
		const parsed = parsePostSearchRequest({
			query: url.searchParams.get("q"),
			types: url.searchParams.get("types"),
			world: url.searchParams.get("world"),
			forum: url.searchParams.get("forum"),
			author: url.searchParams.get("author"),
			page: url.searchParams.get("page"),
		});
		const search = await searchPosts(env.BICKR_D1, parsed);
		return ok({ search: projectPostSearchResponse(search) });
	} catch (error) {
		return pageErrorResponse(error);
	}
};
