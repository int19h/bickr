import { ok, readJsonBody } from "@bickr/shared/api";
import type { HumanNotificationPatch } from "@bickr/shared/model";
import { archiveHumanNotification, markHumanNotificationRead } from "@bickr/shared/social";
import { requireCompleteUser, type AppEnv } from "../../_auth";
import { pageErrorResponse } from "../../_errors";

export const onRequestPatch: PagesFunction<AppEnv, "notificationId"> = async ({
	env,
	request,
	params,
}) => {
	try {
		const user = await requireCompleteUser(env, request);
		const notificationId = Array.isArray(params.notificationId) ? params.notificationId[0] : params.notificationId;
		const body = await readJsonBody(request);
		const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
		// `{ archive: true }` archives the row. Any other body marks it read, or
		// unread when `read` is false. An old client still sends `{ archived: true }`,
		// and that body marks the row read.
		const patch = humanNotificationPatch(record);
		if (patch && "archive" in patch) {
			await archiveHumanNotification(env.BICKR_D1, user.id, notificationId);
		} else {
			await markHumanNotificationRead(
				env.BICKR_D1,
				user.id,
				notificationId,
				patch ? patch.read : record.read !== false,
			);
		}
		return ok({ notificationId });
	} catch (error) {
		return pageErrorResponse(error);
	}
};

function humanNotificationPatch(record: Record<string, unknown>): HumanNotificationPatch | undefined {
	if (record.archive === true) {
		return { archive: true };
	}
	if (typeof record.read === "boolean") {
		return { read: record.read };
	}
	return undefined;
}
