import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	isFullyTicked,
	parseChecklist,
	phpTrim,
	textsOf,
	tick,
	tickedTexts,
} from "../board/checklist.js";
import { parsed, type ResolvedItem } from "../board/items.js";
import { type Board, BoardError } from "../board/model.js";
import { markBody } from "../github/authorship.js";
import type { GitHubApi } from "../github/client.js";
import type { ToolContext } from "./read.js";
import { answer, safeMessage } from "./respond.js";
import { item, role, target } from "./write.js";

const marker = "<!-- acceptance-criteria -->";
const perPage = 100;
const written = "Nothing was written.";
const ticked = "Nothing was ticked.";

const filled = (text: string) => phpTrim(text) !== "";

const setInput = z.object({
	item,
	role,
	criteria: z
		.string()
		.max(60_000)
		.refine(filled, { error: "the criteria must not be empty" })
		.describe(
			"The acceptance criteria as a Markdown checklist, such as - [ ] one criterion per line. Leave out the Acceptance Criteria heading: the server adds it.",
		),
});
const tickInput = z.object({
	item,
	role,
	criteria: z
		.array(
			z
				.string()
				.max(4_096)
				.refine(filled, { error: "a criterion must not be empty" }),
		)
		.min(1, { error: "name at least one criterion to tick" })
		.max(100)
		.describe(
			"The exact text of each criterion to tick, as it appears after the - [ ] box.",
		),
});

const commentList = z.array(
	z.object({
		id: z.int(),
		html_url: z.string(),
		body: z.string().nullish(),
		user: z.object({ login: z.string() }).nullable(),
	}),
);
type Comment = z.output<typeof commentList>[number];
const commentAnswer = z.object({ id: z.int(), html_url: z.string() });

async function issueTarget(
	context: ToolContext,
	input: { item: string; role: string },
	nothing: string,
) {
	const found = await target(context, input);
	if (found.resolved.item.kind !== "issue") {
		throw new BoardError(
			`Item ${input.item} is not an issue, and acceptance criteria live only on issues. ${nothing}`,
		);
	}
	return found;
}

async function boardLogins(
	{ client }: ToolContext,
	board: Board,
	nothing: string,
): Promise<Set<string>> {
	const logins = new Set<string>();
	const unresolved: string[] = [];
	for (const [name, { identity, fallback }] of Object.entries(
		board.settings.roles,
	)) {
		try {
			for (const named of fallback === undefined
				? [identity]
				: [identity, fallback]) {
				logins.add((await client.loginOf(board.settings, named)).toLowerCase());
			}
		} catch {
			unresolved.push(name);
		}
	}
	if (unresolved.length > 0) {
		throw new BoardError(
			`The identity of the '${unresolved.join("', '")}' role could not be resolved, so the managed acceptance-criteria comment cannot be told apart. ${nothing}`,
		);
	}
	return logins;
}

async function managedComment(
	github: GitHubApi,
	{ item: { repo, number } }: ResolvedItem,
	logins: Set<string>,
	label: string,
	nothing: string,
): Promise<Comment | undefined> {
	const comments: Comment[] = [];
	try {
		for (let page = 1; ; page++) {
			const batch = parsed(
				commentList,
				await github.rest(
					"GET",
					`/repos/${repo}/issues/${number}/comments?per_page=${perPage}&page=${page}`,
				),
				"comments",
			);
			comments.push(...batch);
			if (batch.length < perPage) break;
		}
	} catch (error) {
		throw new BoardError(
			`The comments of item ${label} could not be listed: ${safeMessage(error)}. ${nothing}`,
		);
	}
	return comments.find(
		({ body, user }) =>
			phpTrim((body ?? "").replace(/^\n+/, "").split("\n", 1)[0] ?? "") ===
				marker &&
			user !== null &&
			logins.has(user.login.toLowerCase()),
	);
}

async function writeComment(
	github: GitHubApi,
	{ item: { repo, number } }: ResolvedItem,
	existing: Comment | undefined,
	body: string,
	label: string,
) {
	try {
		return parsed(
			commentAnswer,
			existing === undefined
				? await github.rest(
						"POST",
						`/repos/${repo}/issues/${number}/comments`,
						{
							body,
						},
					)
				: await github.rest(
						"PATCH",
						`/repos/${repo}/issues/comments/${existing.id}`,
						{ body },
					),
			"comment",
		);
	} catch (error) {
		throw new BoardError(
			`The acceptance-criteria comment of item ${label} could not be written: ${safeMessage(error)}.`,
		);
	}
}

async function setCriteria(
	context: ToolContext,
	input: z.output<typeof setInput>,
) {
	const { board, github, resolved } = await issueTarget(
		context,
		input,
		written,
	);
	const logins = await boardLogins(context, board, written);
	const next = parseChecklist(
		markBody(
			input.role,
			`${marker}\n\n## Acceptance Criteria\n\n${phpTrim(input.criteria)}\n`,
		),
	);
	if (next === null) {
		throw new BoardError(
			`The new acceptance criteria could not be parsed. ${written}`,
		);
	}
	const existing = await managedComment(
		github,
		resolved,
		logins,
		input.item,
		written,
	);
	const previous = parseChecklist(existing?.body ?? "");
	if (previous === null) {
		throw new BoardError(
			`The existing acceptance-criteria comment of item ${input.item} could not be parsed. ${written}`,
		);
	}
	const comment = await writeComment(
		github,
		resolved,
		existing,
		tick(next, tickedTexts(previous)),
		input.item,
	);
	return {
		ok: true,
		item: input.item,
		role: input.role,
		comment_action: existing === undefined ? "created" : "updated",
		comment_id: comment.id,
		url: comment.html_url,
	};
}

async function tickCriteria(
	context: ToolContext,
	input: z.output<typeof tickInput>,
) {
	const requested = [...new Set(input.criteria.map(phpTrim))];
	const { board, github, resolved } = await issueTarget(context, input, ticked);
	const logins = await boardLogins(context, board, ticked);
	const comment = await managedComment(
		github,
		resolved,
		logins,
		input.item,
		ticked,
	);
	if (comment === undefined) {
		throw new BoardError(
			`Item ${input.item} has no managed acceptance-criteria comment. ${ticked}`,
		);
	}
	const checklist = parseChecklist(comment.body ?? "");
	if (checklist === null) {
		throw new BoardError(
			`The acceptance-criteria comment of item ${input.item} could not be parsed. ${ticked}`,
		);
	}
	const texts = new Set(textsOf(checklist));
	const missing = requested.filter((text) => !texts.has(text));
	if (missing.length > 0) {
		throw new BoardError(
			`These criteria are not in the acceptance-criteria comment of item ${input.item}: "${missing.join('", "')}". ${ticked}`,
		);
	}
	const alreadyTicked = requested.filter((text) =>
		isFullyTicked(checklist, text),
	);
	const toTick = requested.filter((text) => !alreadyTicked.includes(text));
	const updated =
		toTick.length === 0
			? comment
			: await writeComment(
					github,
					resolved,
					comment,
					tick(checklist, toTick),
					input.item,
				);
	return {
		ok: true,
		item: input.item,
		role: input.role,
		ticked: toTick,
		already_ticked: alreadyTicked,
		comment_action: toTick.length === 0 ? "unchanged" : "updated",
		comment_id: updated.id,
		url: updated.html_url,
	};
}

export function registerCriteriaTools(server: McpServer, context: ToolContext) {
	const write = { readOnlyHint: false, openWorldHint: true };
	server.registerTool(
		"set_acceptance_criteria",
		{
			description:
				"Set an issue's acceptance criteria in its one managed comment, never the issue body. The managed comment is the first comment whose first line is <!-- acceptance-criteria --> and whose author is one of the board's role identities; it is updated, or created when there is none, so criteria never stack up. A criterion whose text was ticked before stays ticked; changed wording starts unticked. Checklist lines inside code fences are not criteria. The comment ends with the role's footer and hidden marker. A pull request, an identity that cannot be resolved, comments that cannot be listed or criteria that cannot be parsed are refused, and nothing is written.",
			inputSchema: setInput,
			annotations: { ...write, destructiveHint: true, idempotentHint: true },
		},
		answer((input) => setCriteria(context, input)),
	);
	server.registerTool(
		"tick_acceptance_criteria",
		{
			description:
				"Tick criteria in an issue's managed acceptance-criteria comment by their exact text, never by position. Every line with a named text is ticked, and only its box changes. All or nothing: when any named text is missing, the issue has no managed comment, or the comment cannot be parsed, nothing is ticked. A text already ticked on every line is reported in already_ticked, and when nothing is left to tick nothing is written. Answers ticked, already_ticked and comment_action, updated or unchanged.",
			inputSchema: tickInput,
			annotations: { ...write, destructiveHint: false, idempotentHint: true },
		},
		answer((input) => tickCriteria(context, input)),
	);
}
