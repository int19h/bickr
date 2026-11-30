import { BodySizeLimitError, BodyReadTimeoutError } from "@bickr/shared/bounded-body";
import { fail } from "@bickr/shared/api";
import { RepositoryError } from "@bickr/shared/repository";
import { InvalidSemanticSearchResponseError } from "@bickr/shared/search";
import { InputError } from "@bickr/shared/validation";
import { AuthRequiredError, ProfileIncompleteError } from "./_auth";

export const clientOutdatedMessage = "Bickr was updated. Reload the page, or update the Bickr CLI.";

export class ClientOutdatedError extends Error {
	constructor(message = clientOutdatedMessage) {
		super(message);
		this.name = "ClientOutdatedError";
	}
}

export function pageErrorResponse(error: unknown): Response {
	if (error instanceof ClientOutdatedError) {
		return fail("client_outdated", error.message, 400);
	}
	if (error instanceof AuthRequiredError) {
		return fail("unauthorized", error.message, 401);
	}
	if (error instanceof ProfileIncompleteError) {
		return fail("forbidden", error.message, 403);
	}
	if (error instanceof RepositoryError) {
		return fail(error.code, error.message, error.status, error.details);
	}
	if (error instanceof InputError) {
		return fail("bad_request", error.message, 400);
	}
	if (error instanceof InvalidSemanticSearchResponseError) {
		return fail(error.code, error.message, error.status);
	}

	if (error instanceof BodySizeLimitError) return fail("bad_request", "The request body is too large.", 413);
	if (error instanceof BodyReadTimeoutError) return fail("bad_request", "The request body took too long.", 408);
	console.error("pages api error", error);
	return fail("server_error", "Unexpected API error.", 500);
}
