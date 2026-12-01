import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { issueFields, issueTypes } from "../board/issues.js";
import {
	type Blockers,
	type BoardItem,
	blockersOf,
	fieldCatalog,
	listBoardItems,
	resolveItem,
} from "../board/items.js";
import {
	type Board,
	BoardError,
	boardLabel,
	fieldsOf,
	laneOf,
	parseItemKey,
	statesOf,
} from "../board/model.js";
import { type BoardRegistry, noBoardLoaded } from "../board/registry.js";
import type { GitHubClient } from "../github/client.js";
import { answer, safeMessage } from "./respond.js";

export interface ToolContext {
	client: GitHubClient;
	registry: BoardRegistry;
}

const name = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, {
	error: "use lowercase letters, digits and hyphens, starting with a letter",
});
const role = name.describe("The role whose identity reads the board.");
export const owner = z
	.string()
	.max(39)
	.describe("A board owner's GitHub login, to load and keep its boards only.");
const readOnly = { readOnlyHint: true, openWorldHint: true };

const getInput = z.object({
	item: z
		.string()
		.max(200)
		.describe("The item as owner/repo#number, an issue or a pull request."),
	role,
	blockers: z
		.boolean()
		.default(false)
		.describe("Add the issues that block this one."),
});

const listInput = z.object({
	role,
	states: z
		.array(name)
		.optional()
		.describe("Logical states to list, such as development."),
	lane: name
		.optional()
		.describe(
			"A role whose lane to list: the states its lane names, or else the states its transitions start from.",
		),
	status: z
		.array(z.string().max(200).nullable())
		.optional()
		.describe(
			"Status columns to keep, in any board's spelling; null for none.",
		),
	labels: z
		.array(z.string().max(200))
		.optional()
		.describe("Keep items with any of these labels."),
	limit: z.int().min(1).max(100).default(25),
	order: z.enum(["newest", "oldest"]).default("newest"),
	owner: owner.optional(),
});

const describeInput = z
	.object({
		repo: z
			.string()
			.max(200)
			.optional()
			.describe(
				"A repository as owner/name, to tell whether a board serves it.",
			),
		owner: owner.optional(),
	})
	.refine((input) => input.repo === undefined || input.owner === undefined, {
		error: "name a repo or an owner, not both",
	});

const boardRef = (board: Board) => ({
	owner: board.owner,
	number: board.number,
});

async function catalog(name: string, read: () => Promise<unknown>) {
	try {
		return { [name]: await read() };
	} catch (error) {
		return { [name]: null, [`${name}_error`]: safeMessage(error) };
	}
}

async function getItem(
	{ client, registry }: ToolContext,
	input: z.output<typeof getInput>,
) {
	const key = parseItemKey(input.item);
	const board = await registry.boardFor(key.repo);
	if (board === null) {
		return {
			found: false,
			reason: "repo_not_on_board",
			item: input.item,
			message: `${key.repo} is on no configured board`,
		};
	}
	const github = await client.forRole(board.settings, input.role, board.owner);
	const resolution = await resolveItem(github, board, key);
	if (!resolution.found) {
		return {
			found: false,
			reason: resolution.reason,
			item: input.item,
			board: boardRef(board),
			message:
				resolution.reason === "no_such_item"
					? `${key.repo} has no issue or pull request #${key.number}`
					: `${input.item} is not on the board ${boardLabel(board)}`,
		};
	}
	const { item, projectId, fields } = resolution.resolved;
	const result = {
		found: true,
		item,
		fields,
		field_catalog: await fieldCatalog(github, projectId),
		...(board.config.ownerType === "user"
			? { issue_types: null, issue_fields: null }
			: {
					...(await catalog("issue_types", () => issueTypes(github, key))),
					...(await catalog("issue_fields", () => issueFields(github, key))),
				}),
	};
	if (!input.blockers) return result;
	let blockers: Blockers | { blocked_by: null; has_open_blockers: null };
	let blockersError: string | undefined;
	if (item.kind !== "issue") {
		blockers = { blocked_by: null, has_open_blockers: null };
		blockersError = "only an issue has blockers";
	} else {
		try {
			blockers = await blockersOf(github, item.content_id);
		} catch (error) {
			blockers = { blocked_by: null, has_open_blockers: null };
			blockersError = safeMessage(error);
		}
	}
	return {
		...result,
		...blockers,
		...(blockersError === undefined ? {} : { blockers_error: blockersError }),
	};
}

const lower = (text: string) => text.toLowerCase();

export async function selectBoards(registry: BoardRegistry, owner?: string) {
	if (owner !== undefined) {
		return { boards: await registry.ownerBoards(owner), unloaded: {} };
	}
	const { boards, failures } = await registry.loadedBoards();
	const unloaded =
		failures.length === 0
			? {}
			: {
					settings_errors: failures.map((failure) => ({
						owner: failure.owner,
						error: safeMessage(failure.error),
					})),
				};
	if (boards.length === 0) {
		throw new BoardError(
			[
				noBoardLoaded,
				...failures.map(
					(failure) =>
						`The settings of ${failure.owner} did not load: ${safeMessage(failure.error)}`,
				),
			].join("\n"),
		);
	}
	return { boards, unloaded };
}

async function listItems(
	{ client, registry }: ToolContext,
	input: z.output<typeof listInput>,
) {
	const { boards, unloaded } = await selectBoards(registry, input.owner);
	if (
		input.lane !== undefined &&
		!boards.some((board) =>
			Object.hasOwn(board.settings.roles, input.lane ?? ""),
		)
	) {
		throw new BoardError(`no configured board has a role named ${input.lane}`);
	}
	for (const state of input.states ?? []) {
		if (!boards.some((board) => statesOf(board).includes(state))) {
			throw new BoardError(`no configured board maps the state ${state}`);
		}
	}
	const selected =
		input.states === undefined && input.lane === undefined
			? undefined
			: (board: Board) =>
					new Set([
						...(input.states ?? []),
						...(input.lane === undefined
							? []
							: laneOf(board.settings, input.lane)),
					]);
	const statuses = input.status?.map((entry) =>
		entry === null ? null : lower(entry),
	);
	const labels = input.labels?.map(lower);

	const perBoard = await Promise.all(
		boards.map(async (board): Promise<BoardItem[]> => {
			const states = selected?.(board);
			if (states?.size === 0) return [];
			const github = await client.forRole(
				board.settings,
				input.role,
				board.owner,
			);
			return (await listBoardItems(github, board)).filter(
				(item) =>
					(states === undefined ||
						(item.logical_state !== null && states.has(item.logical_state))) &&
					(statuses === undefined ||
						statuses.includes(
							item.status === null ? null : lower(item.status),
						)) &&
					(labels === undefined ||
						item.labels.some((label) => labels.includes(lower(label)))),
			);
		}),
	);
	const direction = input.order === "newest" ? -1 : 1;
	const items = perBoard
		.flat()
		.sort(
			(left, right) =>
				direction *
				(Date.parse(left.created_at) - Date.parse(right.created_at)),
		)
		.slice(0, input.limit);
	return { boards: boards.map(boardRef), ...unloaded, items };
}

async function describeRoles(client: GitHubClient, board: Board) {
	return Promise.all(
		Object.entries(board.settings.roles).map(async ([roleName, entry]) => {
			const described = {
				name: roleName,
				kind: entry.kind,
				lane: laneOf(board.settings, roleName),
				transitions: entry.transitions,
			};
			try {
				const github = await client.forRole(
					board.settings,
					roleName,
					board.owner,
				);
				const identity = board.settings.identities[github.identity];
				return {
					...described,
					identity: github.identity,
					mode: identity?.mode ?? null,
					login: await github.login(),
				};
			} catch {
				return {
					...described,
					identity: null,
					mode: null,
					login: null,
					error: `the identity of ${roleName} is not available`,
				};
			}
		}),
	);
}

async function describeBoard(client: GitHubClient, board: Board) {
	return {
		owner: board.owner,
		owner_type: board.config.ownerType,
		number: board.number,
		settings: board.source,
		repos: board.config.repos,
		states: board.config.statuses,
		fields: fieldsOf(board.config),
		claim_fields: {
			by: board.settings.claims.byField,
			at: board.settings.claims.atField,
		},
		stale_claim_minutes: board.settings.claims.staleAfterMinutes,
		roles: await describeRoles(client, board),
	};
}

async function describeBoards(
	{ client, registry }: ToolContext,
	input: z.output<typeof describeInput>,
) {
	if (input.repo !== undefined) {
		const board = await registry.boardFor(input.repo);
		return {
			repo: input.repo,
			governed: board !== null,
			boards: board === null ? [] : [await describeBoard(client, board)],
		};
	}
	const { boards, unloaded } = await selectBoards(registry, input.owner);
	return {
		boards: await Promise.all(
			boards.map((board) => describeBoard(client, board)),
		),
		...unloaded,
	};
}

export function registerReadTools(server: McpServer, context: ToolContext) {
	server.registerTool(
		"get_item",
		{
			description:
				"Get an item by owner/repo#number with its board field values, the board's field catalog, the owner's issue types and the repository's single-select issue fields. The issue catalogs are null on a user-owned repository, and null with an error key when GitHub cannot list them. A repo on no board, or an item not on its board, is a normal answer with found false. With blockers, adds the issues that block it; has_open_blockers is null when it is unknown, and null means do not proceed.",
			inputSchema: getInput,
			annotations: readOnly,
		},
		answer((input) => getItem(context, input)),
	);
	server.registerTool(
		"list_items",
		{
			description:
				"List items across every loaded board by logical state or by a role's lane, using each board's own Status columns. Filters by status column and labels, newest first by default.",
			inputSchema: listInput,
			annotations: readOnly,
		},
		answer((input) => listItems(context, input)),
	);
	server.registerTool(
		"describe_board",
		{
			description:
				"Describe the loaded boards: owner and number, repos, the logical-state-to-column map, the fields map from logical field names to board fields with priority filled as Priority when left out, the claim field names, and each role's kind, lane, identity, identity mode and acting login. With repo, tells whether a board serves that repository.",
			inputSchema: describeInput,
			annotations: readOnly,
		},
		answer((input) => describeBoards(context, input)),
	);
}
