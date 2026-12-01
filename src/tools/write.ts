import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { claimSpanMs, clearClaim, settleMs } from "../board/claims.js";
import {
	clearable,
	clearFieldValue,
	fieldByName,
	fieldNamed,
	fieldWrite,
	setFieldValue,
	textValue,
} from "../board/fields.js";
import { applyIssuePriority, applyIssueType } from "../board/issues.js";
import {
	type FieldDefinition,
	fieldCatalog,
	itemKindOf,
	parsed,
	type ResolvedItem,
	resolveItem,
} from "../board/items.js";
import {
	type Board,
	BoardError,
	boardLabel,
	claimIsFresh,
	itemKey,
	movesFrom,
	parseItemKey,
	priorityFieldOf,
	same,
	stateNamed,
	statesOf,
} from "../board/model.js";
import { postComment, submitReview } from "../github/authorship.js";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import type { ToolContext } from "./read.js";
import { answer, safeMessage } from "./respond.js";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, {
	error: "use lowercase letters, digits and hyphens, starting with a letter",
});
export const item = z
	.string()
	.max(200)
	.describe("The item as owner/repo#number, an issue or a pull request.");
export const role = name.describe("The role that acts, as its own identity.");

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

const body = z
	.string()
	.max(60_000)
	.regex(/\S/, { error: "the body must not be empty" });
const pullRequest = z
	.int()
	.min(1)
	.max(9_999_999_999)
	.optional()
	.describe("A pull request number in the item's repository.");

const commentInput = z.object({
	item,
	role,
	body: body.describe(
		"The comment in Markdown. The role's footer and marker are added.",
	),
	pull_request: pullRequest.describe(
		"Comment on this pull request's conversation in the item's repository instead of on the item.",
	),
});
const reviewInput = z.object({
	item,
	role,
	decision: z.enum(["approve", "request_changes"], {
		error: "the decision must be approve or request_changes",
	}),
	body: body.describe(
		"The review in Markdown. The role's footer and marker are added.",
	),
	pull_request: pullRequest.describe(
		"The pull request to review in the item's repository. Needed when the item is an issue.",
	),
});
const fieldsInput = z.object({
	item,
	role,
	fields: z
		.record(
			z.string().min(1).max(200),
			z.union([z.string().max(4_096), z.number(), z.null()]),
		)
		.refine((fields) => Object.keys(fields).length > 0, {
			error: "name at least one field",
		})
		.refine((fields) => Object.keys(fields).length <= 50, {
			error: "name at most 50 fields",
		})
		.describe(
			"Board field names in any case, each with its new value: text, a number, a date as YYYY-MM-DD, an option name or id, or an iteration title or id. null clears the value. The key Type sets the issue's own type, never a board field. Status and the claim fields are refused: move_item and claim_item own them.",
		),
});

const reviewEvents = {
	approve: "APPROVE",
	request_changes: "REQUEST_CHANGES",
} as const;

const commentAnswer = z.object({ id: z.int(), html_url: z.string() });
const reviewAnswer = z.object({
	id: z.int(),
	html_url: z.string(),
	state: z.string(),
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

export async function actingOn(
	{ client, registry }: ToolContext,
	repository: string,
	role: string,
): Promise<{ board: Board; github: GitHubApi }> {
	const board = await registry.boardFor(repository);
	if (board === null) {
		throw new BoardError(`${repository} is on no configured board`);
	}
	return {
		board,
		github: await client.forRole(board.settings, role, board.owner),
	};
}

export async function target(
	context: ToolContext,
	input: { item: string; role: string },
): Promise<Target> {
	const key = parseItemKey(input.item);
	const { board, github } = await actingOn(context, key.repo, input.role);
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
	if (current !== null && claimIsFresh(board, current.claimed_at)) {
		throw new BoardError(
			`${input.item} is already claimed by ${holderOf(current)}. Release it first if the run that claimed it is no longer alive. A claim goes stale after ${staleAfterMinutes} minutes.`,
		);
	}

	const nonce = `${input.role}:${randomUUID()}`;
	const claimedAt = new Date().toISOString();
	const lost = (reason: string) =>
		new BoardError(`${input.role} lost the claim on ${input.item}: ${reason}`);
	await setFieldValue(github, resolved, at, { text: claimedAt });
	await setFieldValue(github, resolved, by, { text: nonce });
	const spanMs = Math.round(performance.now() - started);
	if (spanMs > claimSpanMs) {
		throw lost(
			`writing the claim took longer than ${claimSpanMs / 1000} seconds, the longest claim that the ${settleMs / 1000}-second settle wait covers, so it cannot be confirmed. Its claim ${nonce} may stay on the item above another run's claim, so do not release it. It goes stale after ${staleAfterMinutes} minutes.`,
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
		span_ms: spanMs,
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
	const { staleAfterMinutes } = board.settings.claims;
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
	await clearClaim(github, board, resolved, catalog);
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

async function pullRequestOf(
	github: GitHubApi,
	repository: string,
	number: number,
): Promise<void> {
	try {
		await github.rest("GET", `/repos/${repository}/pulls/${number}`);
	} catch (error) {
		if (error instanceof GitHubError && error.status === 404) {
			throw new BoardError(`${repository} has no pull request #${number}`);
		}
		throw error;
	}
}

async function addComment(
	context: ToolContext,
	input: z.output<typeof commentInput>,
) {
	const { github, resolved } = await target(context, input);
	const { repo, number } = resolved.item;
	const on = input.pull_request ?? number;
	if (input.pull_request !== undefined) {
		await pullRequestOf(github, repo, on);
	}
	const comment = parsed(
		commentAnswer,
		await postComment(github, input.role, repo, on, input.body),
		"comment",
	);
	return {
		commented: true,
		item: input.item,
		on: itemKey(repo, on),
		comment_id: comment.id,
		url: comment.html_url,
	};
}

async function reviewPullRequest(
	context: ToolContext,
	input: z.output<typeof reviewInput>,
) {
	const key = parseItemKey(input.item);
	const board = await context.registry.boardFor(key.repo);
	if (board === null) {
		throw new BoardError(`${key.repo} is on no configured board`);
	}
	const entry = Object.hasOwn(board.settings.roles, input.role)
		? board.settings.roles[input.role]
		: undefined;
	if (entry?.kind !== "review") {
		throw new BoardError(
			`${input.role} is not a review role, so it may not approve or request changes on a pull request`,
		);
	}
	const github = await context.client.forRole(
		board.settings,
		input.role,
		board.owner,
	);
	const kind = await itemKindOf(github, key);
	if (kind === null) {
		throw new BoardError(
			`${key.repo} has no issue or pull request #${key.number}`,
		);
	}
	const number =
		input.pull_request ?? (kind === "pull_request" ? key.number : undefined);
	if (number === undefined) {
		throw new BoardError(
			`${input.item} is an issue, so name the pull_request to review`,
		);
	}
	const review = parsed(
		reviewAnswer,
		await submitReview(
			github,
			input.role,
			key.repo,
			number,
			reviewEvents[input.decision],
			input.body,
		),
		"review",
	);
	return {
		reviewed: true,
		item: input.item,
		pull_request: itemKey(key.repo, number),
		decision: input.decision,
		review_id: review.id,
		state: review.state,
		url: review.html_url,
	};
}

type Requested = string | number | null;

async function issueWrites(
	board: Board,
	github: GitHubApi,
	resolved: ResolvedItem,
	requested: { type?: Requested; priority?: number | null },
) {
	const { item } = resolved;
	const skip =
		item.kind !== "issue"
			? `skipped: ${item.key} is a pull request, and only an issue has an issue type and issue fields`
			: board.config.ownerType === "user"
				? `skipped: ${item.repo} is user-owned, and only an organization's repositories have issue types and issue fields`
				: undefined;
	const outcome = async (work: () => Promise<string>) => {
		if (skip !== undefined) return skip;
		try {
			return await work();
		} catch (error) {
			return `skipped: ${safeMessage(error)}`;
		}
	};
	const key = parseItemKey(item.key);
	const { type, priority } = requested;
	const priorityField = priorityFieldOf(board);
	return {
		...(priority === undefined
			? {}
			: {
					priority: await outcome(async () =>
						priority === null
							? `skipped: the board ${priorityField} was not set to a number`
							: applyIssuePriority(github, key, item.content_id, priority),
					),
				}),
		type: await outcome(async () =>
			type === undefined || typeof type === "string"
				? applyIssueType(github, key, item.content_id, type)
				: "skipped: the Type is not an issue type name",
		),
	};
}

async function updateFields(
	context: ToolContext,
	input: z.output<typeof fieldsInput>,
) {
	const { board, github, resolved } = await target(context, input);
	const catalog = await fieldCatalog(github, resolved.projectId);
	const { byField, atField } = board.settings.claims;
	const priorityField = priorityFieldOf(board);
	const applied: {
		field: string;
		type: string;
		value: string | number | null;
	}[] = [];
	const errors: { field: string; error: string }[] = [];
	const seen = new Set<string>();
	const requested: { type?: Requested; priority?: number | null } = {};
	for (const [name, value] of Object.entries(input.fields)) {
		try {
			if (same(name, "Type")) {
				if (requested.type !== undefined) {
					throw new BoardError('the field "Type" is named more than once');
				}
				requested.type = value;
				if (typeof value !== "string") {
					throw new BoardError("the issue Type takes an issue type name");
				}
				continue;
			}
			const field = fieldByName(catalog, name);
			if (field === undefined) {
				throw new BoardError(`the board has no field named "${name}"`);
			}
			if (seen.has(field.id)) {
				throw new BoardError(
					`the field "${field.name}" is named more than once`,
				);
			}
			seen.add(field.id);
			if (same(field.name, priorityField)) requested.priority = null;
			if (same(field.name, "Status")) {
				throw new BoardError(
					'the field "Status" is set by move_item, which checks the role\'s transitions',
				);
			}
			if (same(field.name, byField) || same(field.name, atField)) {
				throw new BoardError(
					`the field "${field.name}" holds the claim, which only claim_item and release_item write`,
				);
			}
			if (value === null) {
				await clearFieldValue(github, resolved, clearable(field));
				applied.push({ field: field.name, type: field.type, value: null });
				continue;
			}
			const write = fieldWrite(field, value);
			await setFieldValue(github, resolved, field, write.input);
			applied.push({ field: field.name, type: field.type, value: write.shown });
			if (same(field.name, priorityField) && typeof write.shown === "number") {
				requested.priority = write.shown;
			}
		} catch (error) {
			errors.push({ field: name, error: safeMessage(error) });
		}
	}
	return {
		item: input.item,
		applied,
		errors,
		issue: await issueWrites(board, github, resolved, requested),
	};
}

export function registerWriteTools(server: McpServer, context: ToolContext) {
	const write = { readOnlyHint: false, openWorldHint: true };
	server.registerTool(
		"claim_item",
		{
			description:
				"Claim an item for a role, so that one run works it. Writes the claim time and a unique claim value, waits for them to settle, and reads them back, so two runs that claim at once leave at most one claimant and a loser is told it lost and who holds it. A fresh claim is refused, naming its holder; a claim older than the stale-claim timeout is taken over, and the answer says so in took_over. Keep the returned claim and pass it to release_item. span_ms is the time from the first read to the answer of the claim write.",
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
	server.registerTool(
		"add_comment",
		{
			description:
				"Comment on an item as the role's identity, or with pull_request on that pull request's conversation in the item's repository. The comment ends with the role's footer and hidden marker. Returns the comment id and url.",
			inputSchema: commentInput,
			annotations: { ...write, destructiveHint: false, idempotentHint: false },
		},
		answer((input) => addComment(context, input)),
	);
	server.registerTool(
		"submit_review",
		{
			description:
				"Approve or request changes on a pull request as the role's identity, with a body that ends with the role's footer and hidden marker. Name the pull request as the item, or name the item's issue and pass pull_request. Neither needs to be on the board, but the repository must be one that a board serves, and that board's settings choose the identity. Only a role of kind review may review, and any other role is refused before anything is read or written. A review by the pull request's own author is refused before anything is written.",
			inputSchema: reviewInput,
			annotations: { ...write, destructiveHint: false, idempotentHint: false },
		},
		answer((input) => reviewPullRequest(context, input)),
	);
	server.registerTool(
		"update_fields",
		{
			description:
				"Set or clear board fields of an item by field name in any case: text, number, date, single select by option name or id, and iteration by title or id. Each field succeeds or fails on its own, in applied and errors. Status and the claim fields are refused. On an issue in an organization's repository, a number in the board's priority field, which the fields map names and is Priority by default, also sets the issue's own Priority field by WSJF bucket (13 and up Urgent, 6 High, 3 Medium, below 3 Low), and the issue type is set to Type when named, or to PBI when the issue has none. These issue writes are best effort, never fail the board writes, and are reported in issue.",
			inputSchema: fieldsInput,
			annotations: { ...write, destructiveHint: true, idempotentHint: true },
		},
		answer((input) => updateFields(context, input)),
	);
}
