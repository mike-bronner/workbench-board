import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type LaneItem, listLaneItems } from "../board/items.js";
import {
	BoardError,
	claimIsFresh,
	laneOf,
	priorityFieldOf,
	statesOf,
} from "../board/model.js";
import { enrich } from "../board/pick.js";
import type { GitHubApi } from "../github/client.js";
import { owner, selectBoards, type ToolContext } from "./read.js";
import { answer, safeMessage } from "./respond.js";
import { role } from "./write.js";

const candidateLimit = 100;
const enrichBatch = 10;

const pickInput = z.object({
	role,
	limit: z
		.int()
		.min(1)
		.max(25)
		.default(1)
		.describe("How many items to return."),
	include_claimed: z
		.boolean()
		.default(false)
		.describe("Keep items with a fresh claim, to find dead claims."),
	owner: owner.optional(),
});

interface Candidate {
	github: GitHubApi;
	priorityField: string;
	entry: LaneItem;
	rank: number;
	fresh: boolean;
}

const created = (candidate: Candidate) =>
	Date.parse(candidate.entry.item.created_at);

async function enriched(candidate: Candidate, role: string) {
	const { item } = candidate.entry;
	try {
		return {
			candidate,
			enrichment: await enrich(
				candidate.github,
				item.item_id,
				role,
				item.number,
				candidate.priorityField,
			),
		};
	} catch (error) {
		return { candidate, error: safeMessage(error) };
	}
}

async function pickFrom(group: Candidate[], role: string) {
	const results: Awaited<ReturnType<typeof enriched>>[] = [];
	for (let start = 0; start < group.length; start += enrichBatch) {
		results.push(
			...(await Promise.all(
				group
					.slice(start, start + enrichBatch)
					.map((candidate) => enriched(candidate, role)),
			)),
		);
	}
	const errors = results.flatMap(({ candidate, enrichment, error }) => {
		const reason =
			error ??
			(enrichment?.has_open_blockers === null
				? "it has more blockers than one answer lists"
				: undefined);
		return reason === undefined
			? []
			: [{ item: candidate.entry.item.key, error: reason }];
	});
	const items = results
		.flatMap(({ candidate, enrichment }) => {
			if (
				enrichment === undefined ||
				enrichment.has_open_blockers !== false ||
				enrichment.foreign_pull_request
			) {
				return [];
			}
			const { item, claimedBy, claimedAt } = candidate.entry;
			return [
				{
					...item,
					priority: enrichment.priority,
					blocked_by: enrichment.blocked_by,
					has_open_blockers: enrichment.has_open_blockers,
					claim:
						claimedBy === null
							? null
							: { by: claimedBy, at: claimedAt, stale: !candidate.fresh },
				},
			];
		})
		.sort((left, right) =>
			left.priority === right.priority
				? 0
				: (right.priority ?? Number.NEGATIVE_INFINITY) -
					(left.priority ?? Number.NEGATIVE_INFINITY),
		);
	return { items, errors };
}

async function nextItems(
	{ client, registry }: ToolContext,
	input: z.output<typeof pickInput>,
) {
	const { boards, unloaded } = await selectBoards(registry, input.owner);
	if (
		!boards.some((board) => Object.hasOwn(board.settings.roles, input.role))
	) {
		throw new BoardError(`no configured board has a role named ${input.role}`);
	}
	const perBoard = await Promise.all(
		boards.map(async (board): Promise<Candidate[]> => {
			const lane = laneOf(board.settings, input.role);
			if (lane.length === 0) return [];
			const github = await client.forRole(
				board.settings,
				input.role,
				board.owner,
			);
			const ordered = statesOf(board).filter((state) => lane.includes(state));
			return (await listLaneItems(github, board)).flatMap((entry) => {
				const state = entry.item.logical_state;
				if (
					entry.item.kind !== "issue" ||
					state === null ||
					!ordered.includes(state)
				) {
					return [];
				}
				const fresh =
					entry.claimedBy !== null && claimIsFresh(board, entry.claimedAt);
				return fresh && !input.include_claimed
					? []
					: [
							{
								github,
								priorityField: priorityFieldOf(board),
								entry,
								rank: ordered.length - 1 - ordered.indexOf(state),
								fresh,
							},
						];
			});
		}),
	);
	const candidates = perBoard
		.flat()
		.sort((left, right) => created(left) - created(right))
		.slice(0, candidateLimit);
	const ranks = [
		...new Set(candidates.map((candidate) => candidate.rank)),
	].sort((left, right) => left - right);
	const items = [];
	const errors = [];
	for (const rank of ranks) {
		if (items.length >= input.limit) break;
		const picked = await pickFrom(
			candidates.filter((candidate) => candidate.rank === rank),
			input.role,
		);
		items.push(...picked.items);
		errors.push(...picked.errors);
	}
	return {
		boards: boards.map((board) => ({
			owner: board.owner,
			number: board.number,
		})),
		...unloaded,
		items: items.slice(0, input.limit),
		...(errors.length === 0 ? {} : { enrichment_errors: errors }),
	};
}

export function registerPickTools(server: McpServer, context: ToolContext) {
	server.registerTool(
		"next_items",
		{
			description:
				"Pick the next issues a role should work from its lane across the loaded boards. Sets aside items with a fresh claim before reading them live, unless include_claimed is true; a stale claim counts as unclaimed. Reads each remaining candidate's priority from the board field the fields map names, Priority by default, its blockers and linked closing pull requests, and leaves out an item whose blockers are unknown or open, or that has an open linked pull request that is not the role's own. A pull request is the role's own when its head branch starts with <role>/ or a commit has a whole line <Role>-Branch: #<issue> or chore: start work on #<issue>. Orders the states the role works by their distance from the furthest one in its lane, on each item's own board, nearest first, then priority highest first with none last, then oldest first. Items whose reads failed are named in enrichment_errors.",
			inputSchema: pickInput,
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		answer((input) => nextItems(context, input)),
	);
}
