import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	clearFieldValue,
	fieldNamed,
	setFieldValue,
	textValue,
} from "../board/fields.js";
import {
	type FieldDefinition,
	fieldCatalog,
	type ResolvedItem,
	resolveItem,
} from "../board/items.js";
import {
	type Board,
	BoardError,
	boardLabel,
	movesFrom,
	parseItemKey,
	stateNamed,
	statesOf,
} from "../board/model.js";
import type { GitHubApi } from "../github/client.js";
import type { ToolContext } from "./read.js";
import { answer } from "./respond.js";

const settleMs = 3_000;

const name = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, {
	error: "use lowercase letters, digits and hyphens, starting with a letter",
});
const item = z
	.string()
	.max(200)
	.describe("The item as owner/repo#number, an issue or a pull request.");
const role = name.describe("The role that acts, as its own identity.");

const claimInput = z.object({ item, role });
const releaseInput = z.object({
	item,
	role,
	claim: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"The claim value claim_item returned. When given, the claim is released only while the item still holds it.",
		),
});
const moveInput = z.object({
	item,
	role,
	to: z
		.string()
		.min(1)
		.max(200)
		.describe(
			"The target logical state, such as review, or the board's own Status column name in any case.",
		),
});

interface Target {
	board: Board;
	github: GitHubApi;
	resolved: ResolvedItem;
}

interface Claim {
	role: string | null;
	claim: string;
	claimed_at: string | null;
}

async function resolveOn(
	github: GitHubApi,
	board: Board,
	text: string,
): Promise<ResolvedItem> {
	const key = parseItemKey(text);
	const resolution = await resolveItem(github, board, key);
	if (!resolution.found) {
		throw new BoardError(
			resolution.reason === "no_such_item"
				? `${key.repo} has no issue or pull request #${key.number}`
				: `${text} is not on the board ${boardLabel(board)}`,
		);
	}
	return resolution.resolved;
}

async function target(
	{ client, registry }: ToolContext,
	input: { item: string; role: string },
): Promise<Target> {
	const key = parseItemKey(input.item);
	const board = await registry.boardFor(key.repo);
	if (board === null) {
		throw new BoardError(`${key.repo} is on no configured board`);
	}
	const github = await client.forRole(board.settings, input.role, board.owner);
	return {
		board,
		github,
		resolved: await resolveOn(github, board, input.item),
	};
}

function claimOn(board: Board, resolved: ResolvedItem): Claim | null {
	const { byField, atField } = board.settings.claims;
	const claim = textValue(resolved, byField);
	if (claim === null) return null;
	return {
		role: /^([a-z][a-z0-9-]{0,63}):/.exec(claim)?.[1] ?? null,
		claim,
		claimed_at: textValue(resolved, atField),
	};
}

const holderOf = (claim: Claim) =>
	`${claim.role ?? `"${claim.claim}"`}${claim.claimed_at === null ? "" : ` since ${claim.claimed_at}`}`;

function claimFields(board: Board, catalog: FieldDefinition[]) {
	const { byField, atField } = board.settings.claims;
	return {
		by: fieldNamed(catalog, byField, "TEXT"),
		at: fieldNamed(catalog, atField, "TEXT"),
	};
}

async function claimItem(
	context: ToolContext,
	input: z.output<typeof claimInput>,
) {
	const { board, github, resolved: placed } = await target(context, input);
	const { by, at } = claimFields(
		board,
		await fieldCatalog(github, placed.projectId),
	);
	const started = performance.now();
	const resolved = await resolveOn(github, board, input.item);
	const staleAfterMinutes = board.settings.claims.staleAfterMinutes;
	const current = claimOn(board, resolved);
	if (current !== null) {
		const age = Date.now() - Date.parse(current.claimed_at ?? "");
		if (!(age > staleAfterMinutes * 60_000)) {
			throw new BoardError(
				`${input.item} is already claimed by ${holderOf(current)}. Release it first if the run that claimed it is no longer alive. A claim goes stale after ${staleAfterMinutes} minutes.`,
			);
		}
	}

	const nonce = `${input.role}:${randomUUID()}`;
	const claimedAt = new Date().toISOString();
	const lost = (reason: string) =>
		new BoardError(`${input.role} lost the claim on ${input.item}: ${reason}`);
	await setFieldValue(github, resolved, at, { text: claimedAt });
	await setFieldValue(github, resolved, by, { text: nonce });
	if (performance.now() - started > settleMs) {
		throw lost(
			`writing the claim took longer than the ${settleMs / 1000}-second settle window, so it cannot be confirmed. Its claim ${nonce} may stay on the item above another run's claim, so do not release it. It goes stale after ${staleAfterMinutes} minutes.`,
		);
	}
	await new Promise((resolve) => setTimeout(resolve, settleMs));

	const holder = claimOn(board, await resolveOn(github, board, input.item));
	if (holder === null) {
		throw lost("its claim was cleared while the claim settled");
	}
	if (holder.claim !== nonce) {
		throw lost(
			`${holderOf(holder)} holds it, after claiming it at the same time`,
		);
	}
	if (holder.claimed_at !== claimedAt) {
		throw lost(
			`another run that claimed it at the same time overwrote its claim time, so no run holds it. Release it with the claim ${nonce}.`,
		);
	}
	return {
		claimed: true,
		item: input.item,
		role: input.role,
		claim: nonce,
		claimed_at: claimedAt,
		...(current === null ? {} : { took_over: current }),
		message: `${
			current === null
				? ""
				: `${input.role} took over the stale claim of ${holderOf(current)}, older than ${staleAfterMinutes} minutes. `
		}Pass the claim ${nonce} to release_item to release it.`,
	};
}

async function releaseItem(
	context: ToolContext,
	input: z.output<typeof releaseInput>,
) {
	const { board, github, resolved: placed } = await target(context, input);
	const catalog = await fieldCatalog(github, placed.projectId);
	const resolved = await resolveOn(github, board, input.item);
	const { byField, atField, staleAfterMinutes } = board.settings.claims;
	const current = claimOn(board, resolved);
	const age = Date.now() - Date.parse(current?.claimed_at ?? "");
	if (
		input.claim !== undefined &&
		current?.claim === input.claim &&
		age >= (staleAfterMinutes - 1) * 60_000
	) {
		return {
			released: false,
			item: input.item,
			was_claimed: true,
			held_by: current,
			message: `the claim ${input.claim} on ${input.item} is stale or within a minute of the ${staleAfterMinutes}-minute stale-claim timeout, so it was left in place for another run to take over`,
		};
	}
	if (input.claim !== undefined && current?.claim !== input.claim) {
		return {
			released: false,
			item: input.item,
			was_claimed: current !== null,
			held_by: current,
			message:
				current === null
					? `${input.item} is not claimed, so the claim ${input.claim} is not on it`
					: `${input.item} is claimed by ${holderOf(current)}, not by the claim ${input.claim}, so the claim was left in place`,
		};
	}
	const held = [byField, atField].filter(
		(field) => textValue(resolved, field) !== null,
	);
	if (held.length > 0) {
		for (const field of held) {
			await clearFieldValue(
				github,
				resolved,
				fieldNamed(catalog, field, "TEXT"),
			);
		}
	}
	return {
		released: true,
		item: input.item,
		was_claimed: current !== null,
		held_by: current,
		message:
			current === null
				? `${input.item} was not claimed`
				: `released the claim of ${holderOf(current)} on ${input.item}`,
	};
}

async function moveItem(
	context: ToolContext,
	input: z.output<typeof moveInput>,
) {
	const { board, github, resolved } = await target(context, input);
	const to = stateNamed(board, input.to);
	if (to === null) {
		throw new BoardError(
			`the board ${boardLabel(board)} has no state or Status column named "${input.to}". Its states are ${statesOf(board).join(", ")}.`,
		);
	}
	const { status, logical_state: from } = resolved.item;
	if (from === null) {
		throw new BoardError(
			`${input.item} is in the Status column "${status}", which maps to no state on ${boardLabel(board)}, so no role may move it. Set a mapped Status on the board first.`,
		);
	}
	if (from === to) {
		return {
			moved: false,
			item: input.item,
			from,
			to,
			status,
			message: `${input.item} is already in ${to}`,
		};
	}
	const allowed = movesFrom(board.settings, input.role, from);
	if (!allowed.includes(to)) {
		throw new BoardError(
			`${input.role} may not move ${input.item} from ${from} to ${to}. ${
				allowed.length === 0
					? `${input.role} may make no move from ${from}.`
					: `From ${from}, ${input.role} may move it to ${allowed.join(", ")}.`
			}`,
		);
	}
	const column = board.config.statuses[to] ?? "";
	const field = fieldNamed(
		await fieldCatalog(github, resolved.projectId),
		"Status",
		"SINGLE_SELECT",
	);
	const option = field.options?.find(
		(entry) => entry.name.toLowerCase() === column.toLowerCase(),
	);
	if (option === undefined) {
		throw new BoardError(
			`the board ${boardLabel(board)} has no Status option matching "${column}"`,
		);
	}
	await setFieldValue(github, resolved, field, {
		singleSelectOptionId: option.id,
	});
	return { moved: true, item: input.item, from, to, status: option.name };
}

export function registerWriteTools(server: McpServer, context: ToolContext) {
	const write = { readOnlyHint: false, openWorldHint: true };
	server.registerTool(
		"claim_item",
		{
			description:
				"Claim an item for a role, so that one run works it. Writes the claim time and a unique claim value, waits for them to settle, and reads them back, so two runs that claim at once leave at most one claimant and a loser is told it lost and who holds it. A fresh claim is refused, naming its holder; a claim older than the stale-claim timeout is taken over, and the answer says so in took_over. Keep the returned claim and pass it to release_item.",
			inputSchema: claimInput,
			annotations: { ...write, destructiveHint: false, idempotentHint: false },
		},
		answer((input) => claimItem(context, input)),
	);
	server.registerTool(
		"release_item",
		{
			description:
				"Release an item's claim by clearing the claim fields. Pass the claim that claim_item returned, so a claim another run took over, or one stale or within a minute of going stale, is left in place with released false. Without a claim, any claim is cleared. Releasing an item that is not claimed succeeds, with was_claimed false; held_by names the claim found.",
			inputSchema: releaseInput,
			annotations: { ...write, destructiveHint: true, idempotentHint: true },
		},
		answer((input) => releaseItem(context, input)),
	);
	server.registerTool(
		"move_item",
		{
			description:
				"Move an item to a logical state, or to a Status column by its board name in any case, by setting the board's own Status column. Only the moves the role's transitions allow are made; a refusal names the moves the role may make. An item with no Status counts as the board's first state. A Status that maps to no state cannot be moved.",
			inputSchema: moveInput,
			annotations: { ...write, destructiveHint: false, idempotentHint: true },
		},
		answer((input) => moveItem(context, input)),
	);
}
