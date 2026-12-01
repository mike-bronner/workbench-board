import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	addToBoard,
	applyIssueType,
	type CreatedIssue,
	createIssue,
	defaultIssueType,
} from "../board/issues.js";
import {
	addBlockedBy,
	blockedByOf,
	closeAsDuplicate,
	duplicateStateOf,
	issueId,
} from "../board/links.js";
import {
	type Board,
	BoardError,
	boardLabel,
	type ItemKey,
	itemKey,
	parseItemKey,
} from "../board/model.js";
import { markBody } from "../github/authorship.js";
import type { GitHubApi } from "../github/client.js";
import { CredentialError } from "../github/credentials.js";
import { GitHubError } from "../github/http.js";
import type { ToolContext } from "./read.js";
import { answer, safeMessage } from "./respond.js";
import { actingOn, item, role } from "./write.js";

const issueNumbers = z
	.array(z.int().min(1).max(9_999_999_999))
	.min(1, { error: "name at least one issue number" })
	.max(50);

const createInput = z.object({
	role,
	repo: z
		.string()
		.max(200)
		.describe("The repository as owner/name. A board must serve it."),
	title: z
		.string()
		.max(256)
		.regex(/\S/, { error: "the title must not be empty" }),
	body: z
		.string()
		.max(60_000)
		.regex(/\S/, { error: "the body must not be empty" })
		.describe(
			"The issue body in Markdown. The role's footer and marker are added.",
		),
	type: z
		.string()
		.min(1)
		.max(100)
		.optional()
		.describe(
			`The issue type by name in any case, ${defaultIssueType} by default. Skipped when the owner has no such type, and on a user-owned repository.`,
		),
});
const blockedByInput = z.object({
	item: item.describe("The blocked issue as owner/repo#number."),
	role,
	blocked_by: issueNumbers.describe(
		"The numbers of the issues in the same repository that block it.",
	),
});
const duplicateInput = z.object({
	item: item.describe("The canonical issue as owner/repo#number."),
	role,
	duplicates: issueNumbers.describe(
		"The numbers of the issues in the same repository to close as duplicates of it.",
	),
});

interface Failure {
	number: number;
	reason: string;
}

const unknownOutcome = (repository: string) =>
	new BoardError(
		`GitHub gave no clear answer to creating the issue in ${repository}, so it may or may not exist. Look for it in ${repository} before you create it again.`,
	);

async function created(
	github: GitHubApi,
	repository: string,
	title: string,
	body: string,
): Promise<CreatedIssue> {
	try {
		return await createIssue(github, repository, title, body);
	} catch (error) {
		if (
			!(error instanceof CredentialError) &&
			error instanceof GitHubError &&
			(error.status === undefined || error.status < 400 || error.status >= 500)
		) {
			throw unknownOutcome(repository);
		}
		throw error;
	}
}

async function outcome(work: () => Promise<string>): Promise<string> {
	try {
		return await work();
	} catch (error) {
		return `skipped: ${safeMessage(error)}`;
	}
}

export async function openOnBoard(
	board: Board,
	github: GitHubApi,
	input: {
		role: string;
		repo: string;
		title: string;
		body: string;
		type?: string;
	},
) {
	const marked = markBody(input.role, input.body);
	const issue = await created(github, input.repo, input.title, marked);
	const key = parseItemKey(itemKey(input.repo, issue.number));
	const type =
		board.config.ownerType === "user"
			? `skipped: ${key.repo} is user-owned, and only an organization's repositories have issue types`
			: await outcome(() =>
					applyIssueType(
						github,
						key,
						issue.node_id,
						input.type ?? defaultIssueType,
					),
				);
	let added: { added: true; item_id: string } | { added: false; error: string };
	try {
		added = {
			added: true,
			item_id: await addToBoard(github, board, issue.node_id),
		};
	} catch (error) {
		added = { added: false, error: safeMessage(error) };
	}
	return {
		created: true,
		item: itemKey(key.repo, key.number),
		url: issue.html_url,
		type,
		board: { board: boardLabel(board), ...added },
	};
}

async function createIssueTool(
	context: ToolContext,
	input: z.output<typeof createInput>,
) {
	const { board, github } = await actingOn(context, input.repo, input.role);
	return openOnBoard(board, github, input);
}

function sameRepo(key: ItemKey, number: number): ItemKey {
	return { ...key, number };
}

const distinct = (numbers: number[]) => [...new Set(numbers)];

async function addBlockedByTool(
	context: ToolContext,
	input: z.output<typeof blockedByInput>,
) {
	const key = parseItemKey(input.item);
	const { github } = await actingOn(context, key.repo, input.role);
	const blocked = await blockedByOf(github, key);
	if (blocked === null) {
		throw new BoardError(
			`${key.repo} has no issue #${key.number}, so no blocker was written`,
		);
	}
	const existing = new Set(
		blocked.blockers.map((entry) => entry.toLowerCase()),
	);
	const written: number[] = [];
	const skipped: number[] = [];
	const failed: Failure[] = [];
	for (const number of distinct(input.blocked_by)) {
		if (number === key.number) {
			failed.push({ number, reason: "an issue cannot block itself" });
			continue;
		}
		if (existing.has(itemKey(key.repo, number).toLowerCase())) {
			skipped.push(number);
			continue;
		}
		try {
			const blocking = await issueId(github, sameRepo(key, number));
			if (blocking === null) {
				failed.push({ number, reason: `${key.repo} has no issue #${number}` });
				continue;
			}
			await addBlockedBy(github, blocked.id, blocking);
			written.push(number);
		} catch (error) {
			failed.push({ number, reason: safeMessage(error) });
		}
	}
	return {
		ok: failed.length === 0,
		item: input.item,
		blocked_by_written: written,
		skipped_existing: skipped,
		failed,
	};
}

async function closeAsDuplicateTool(
	context: ToolContext,
	input: z.output<typeof duplicateInput>,
) {
	const key = parseItemKey(input.item);
	const { github } = await actingOn(context, key.repo, input.role);
	const canonical = await issueId(github, key);
	if (canonical === null) {
		throw new BoardError(
			`${key.repo} has no issue #${key.number}, so no issue was closed`,
		);
	}
	const closed: number[] = [];
	const skipped: number[] = [];
	const failed: Failure[] = [];
	for (const number of distinct(input.duplicates)) {
		if (number === key.number) {
			failed.push({
				number,
				reason: "an issue cannot be a duplicate of itself",
			});
			continue;
		}
		try {
			const duplicate = await duplicateStateOf(github, sameRepo(key, number));
			if (duplicate === null) {
				failed.push({ number, reason: `${key.repo} has no issue #${number}` });
				continue;
			}
			if (duplicate.duplicateOf === canonical) {
				skipped.push(number);
				continue;
			}
			await closeAsDuplicate(github, duplicate.id, canonical);
			closed.push(number);
		} catch (error) {
			failed.push({ number, reason: safeMessage(error) });
		}
	}
	return {
		ok: failed.length === 0,
		item: input.item,
		closed_as_duplicate: closed,
		skipped_existing: skipped,
		failed,
	};
}

export function registerIssueTools(server: McpServer, context: ToolContext) {
	const write = { readOnlyHint: false, openWorldHint: true };
	server.registerTool(
		"create_issue",
		{
			description: `Create an issue as the role's identity in a repository a board serves, and add it to that board. The body ends with the role's footer and hidden marker. The issue type is set to type, or to ${defaultIssueType}, and skipped on a user-owned repository. The type and board outcomes are reported and never fail the create. A repository on no board is refused before anything is written. When GitHub gives no clear answer to the create, the call fails and says the issue may or may not exist.`,
			inputSchema: createInput,
			annotations: { ...write, destructiveHint: false, idempotentHint: false },
		},
		answer((input) => createIssueTool(context, input)),
	);
	server.registerTool(
		"add_blocked_by",
		{
			description:
				"Mark an issue as blocked by other issues in the same repository, with GitHub's native issue dependencies. Additive and idempotent: existing blockers stay, numbers are de-duplicated, and each number lands in blocked_by_written, skipped_existing or failed. The issue itself, a number with no issue and a failed write go to failed. ok is true when nothing failed. Refused when the blocked issue cannot be resolved.",
			inputSchema: blockedByInput,
			annotations: { ...write, destructiveHint: false, idempotentHint: true },
		},
		answer((input) => addBlockedByTool(context, input)),
	);
	server.registerTool(
		"close_as_duplicate",
		{
			description:
				"Close issues in the same repository as duplicates of a canonical issue, with GitHub's native duplicate reason linked to the canonical. Each number lands in closed_as_duplicate, skipped_existing when it is already closed as a duplicate of this canonical, or failed: the canonical itself, a number with no issue and a failed close. ok is true when nothing failed. Refused when the canonical issue cannot be resolved.",
			inputSchema: duplicateInput,
			annotations: { ...write, destructiveHint: true, idempotentHint: true },
		},
		answer((input) => closeAsDuplicateTool(context, input)),
	);
}
