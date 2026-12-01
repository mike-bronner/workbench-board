import type { GitHubApi } from "../github/client.js";
import { clearFieldValue, fieldNamed, textValue } from "./fields.js";
import type { FieldDefinition, ResolvedItem } from "./items.js";
import type { Board } from "./model.js";

export const claimSpanMs = 10_000;
export const settleMs = claimSpanMs;

export async function clearClaim(
	github: GitHubApi,
	board: Board,
	resolved: ResolvedItem,
	catalog: FieldDefinition[],
	{
		sendBy = Number.POSITIVE_INFINITY,
		answerBy = Number.POSITIVE_INFINITY,
	} = {},
): Promise<{ cleared: string[]; stopped: boolean; late: boolean }> {
	const { byField, atField } = board.settings.claims;
	const cleared: string[] = [];
	for (const field of [byField, atField]) {
		if (textValue(resolved, field) === null) continue;
		if (performance.now() > sendBy) {
			return { cleared, stopped: true, late: false };
		}
		await clearFieldValue(github, resolved, fieldNamed(catalog, field, "TEXT"));
		cleared.push(field);
		if (performance.now() > answerBy) {
			return { cleared, stopped: true, late: true };
		}
	}
	return { cleared, stopped: false, late: false };
}
