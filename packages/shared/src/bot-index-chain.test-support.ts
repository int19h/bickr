/**
 * Test fakes that answer D1 by SQL text use these to answer the one statement
 * that resolves a participant (`loadBotIndexChain` in repository.ts).
 */
export function isBotIndexChainQuery(sql: string): boolean {
	return sql.includes("WITH RECURSIVE chain(bot_id, depth)");
}

/** The chain of an active participant with no clone source. */
export function activeBotIndexChainRows(botId: string, ownerUserId = "usr_owner") {
	return [{ chainBotId: botId, deletedAt: null, lifecycleState: "active", ownerUserId, botId: null, sourceBotId: null }];
}
