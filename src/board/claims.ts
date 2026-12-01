import type { GitHubApi } from "../github/client.js";
import { clearFieldValue, fieldNamed, textValue } from "./fields.js";
import type { FieldDefinition, ResolvedItem } from "./items.js";
import type { Board } from "./model.js";

export const settleMs = 3_000;

export async function clearClaim(
	github: GitHubApi,
	board: Board,
	resolved: ResolvedItem,
	catalog: FieldDefinition[],
	until = Number.POSITIVE_INFINITY,
): Promise<{ cleared: string[]; stopped: boolean }> {
	const { byField, atField } = board.settings.claims;
	const cleared: string[] = [];
	for (const field of [byField, atField]) {
		if (textValue(resolved, field) === null) continue;
		if (performance.now() > until) return { cleared, stopped: true };
		await clearFieldValue(github, resolved, fieldNamed(catalog, field, "TEXT"));
		cleared.push(field);
	}
	return { cleared, stopped: false };
}
