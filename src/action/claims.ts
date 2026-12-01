import { clearClaim, settleMs } from "../board/claims.js";
import { textValue } from "../board/fields.js";
import { projectIdOf } from "../board/issues.js";
import {
	type FieldDefinition,
	fieldCatalog,
	type LaneItem,
	listLaneItems,
	resolveItem,
} from "../board/items.js";
import {
	type Board,
	boardLabel,
	claimIsFresh,
	parseItemKey,
} from "../board/model.js";
import type { GitHubApi } from "../github/client.js";
import { actingFor, type Chore, plural, reason } from "./chore.js";

export const maxClaimClears = 20;

async function clearIfStale(
	github: GitHubApi,
	board: Board,
	stale: LaneItem,
	catalog: FieldDefinition[],
): Promise<{ cleared: boolean; late?: boolean; line: string }> {
	const { byField, atField } = board.settings.claims;
	const left = (why: string) => ({
		cleared: false,
		line: `left ${stale.item.key}, ${why}`,
	});
	const started = performance.now();
	const current = await resolveItem(
		github,
		board,
		parseItemKey(stale.item.key),
	);
	if (!current.found) return left("which is no longer on the board");
	const by = textValue(current.resolved, byField);
	const at = textValue(current.resolved, atField);
	if (by !== stale.claimedBy || at !== stale.claimedAt) {
		return left("whose claim changed after it was read");
	}
	if (claimIsFresh(board, at)) return left("whose claim is no longer stale");
	let outcome: Awaited<ReturnType<typeof clearClaim>>;
	try {
		outcome = await clearClaim(github, board, current.resolved, catalog, {
			sendBy: started + settleMs / 2,
			answerBy: started + settleMs,
		});
	} catch (error) {
		return {
			cleared: false,
			late: true,
			line: `${stale.item.key}: ${reason(error)}. GitHub may still have applied the clear, after a run took the claim over, so check the claim on ${stale.item.key}.`,
		};
	}
	const { cleared, stopped, late } = outcome;
	const fields = `"${cleared.join('", "')}"`;
	if (late) {
		return {
			cleared: true,
			late: true,
			line: `cleared the claim field ${fields} on ${stale.item.key}, but GitHub answered after the ${settleMs / 1000}-second settle window since it was read again, so the clear may have removed the claim of a run that took it over in that time, and the rest was left. Check the claim on ${stale.item.key}.`,
		};
	}
	const window = `half the ${settleMs / 1000}-second settle window since it was read again passed`;
	if (stopped && cleared.length === 0) {
		return left(
			`because ${window} before the clear, so a run may have claimed it in that time`,
		);
	}
	return {
		cleared: true,
		line: stopped
			? `cleared the claim field ${fields} on ${stale.item.key}, and left the rest, because ${window}`
			: `cleared the stale claim on ${stale.item.key}, claimed at ${at}`,
	};
}

export const claimsChore: Chore = async (run) => {
	let ok = true;
	let cleared = 0;
	let left = 0;
	for (const board of run.boards) {
		const label = `claims: ${boardLabel(board)}`;
		try {
			const github = await actingFor(run, board);
			const items = await listLaneItems(github, board);
			const stale = items.filter(
				(entry) =>
					entry.claimedBy !== null && !claimIsFresh(board, entry.claimedAt),
			);
			run.log(
				`${label}: read ${plural(items.length, "item")}, ${plural(stale.length, "stale claim")} older than ${board.settings.claims.staleAfterMinutes} minutes`,
			);
			const catalog =
				stale.length === 0
					? []
					: await fieldCatalog(github, await projectIdOf(github, board));
			for (const entry of stale) {
				if (cleared >= maxClaimClears) {
					left++;
					continue;
				}
				try {
					const outcome = await clearIfStale(github, board, entry, catalog);
					if (outcome.cleared) cleared++;
					if (outcome.late) ok = false;
					run.log(`${label}: ${outcome.line}`);
				} catch (error) {
					ok = false;
					run.log(`${label}: ${entry.item.key}: ${reason(error)}`);
				}
			}
		} catch (error) {
			ok = false;
			run.log(`${label}: ${reason(error)}`);
		}
	}
	run.log(
		`claims: cleared ${plural(cleared, "stale claim")}${
			left > 0
				? `, and left ${plural(left, "stale claim")} for the next run, which clears at most ${maxClaimClears}`
				: ""
		}`,
	);
	return ok;
};
