import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import {
	type Blockers,
	blockedByConnection,
	blockedByFields,
	blockersFrom,
	parsed,
} from "./items.js";

export interface Enrichment extends Blockers {
	priority: number | null;
	foreign_pull_request: boolean;
}

const enrichmentQuery = `query PickEnrichment($item: ID!, $priority: String!) {
	node(id: $item) {
		... on ProjectV2Item {
			priority: fieldValueByName(name: $priority) {
				... on ProjectV2ItemFieldNumberValue { number }
			}
			content {
				... on Issue {
					${blockedByFields}
					closedByPullRequestsReferences(first: 20) {
						totalCount
						nodes {
							state
							headRefName
							commits(first: 100) { nodes { commit { message } } }
						}
					}
				}
			}
		}
	}
}`;

const pullRequest = z.object({
	state: z.string(),
	headRefName: z.string().nullable(),
	commits: z
		.object({
			nodes: z
				.array(
					z
						.object({ commit: z.object({ message: z.string() }).nullable() })
						.nullable(),
				)
				.nullable(),
		})
		.nullable(),
});

const enrichmentAnswer = z.object({
	node: z
		.object({
			priority: z
				.object({ number: z.number().nullable().optional() })
				.nullable()
				.optional(),
			content: z
				.object({
					blockedBy: blockedByConnection,
					closedByPullRequestsReferences: z.object({
						totalCount: z.int(),
						nodes: z.array(pullRequest.nullable()),
					}),
				})
				.nullable(),
		})
		.nullable(),
});

function markedFor(message: string, role: string, issue: number): boolean {
	const marker = `-Branch: #${issue}`;
	return message
		.split(/\r?\n/)
		.some(
			(line) =>
				line === `chore: start work on #${issue}` ||
				(line.slice(0, role.length).toLowerCase() === role &&
					line.slice(role.length) === marker),
		);
}

function isOwnPullRequest(
	pull: z.output<typeof pullRequest>,
	role: string,
	issue: number,
): boolean {
	return (
		pull.headRefName?.startsWith(`${role}/`) === true ||
		(pull.commits?.nodes ?? []).some((node) =>
			markedFor(node?.commit?.message ?? "", role, issue),
		)
	);
}

export async function enrich(
	github: GitHubApi,
	itemId: string,
	role: string,
	issue: number,
	priorityField: string,
): Promise<Enrichment> {
	const node = parsed(
		enrichmentAnswer,
		await github.graphql(enrichmentQuery, {
			item: itemId,
			priority: priorityField,
		}),
		"next-item",
	).node;
	if (node === null || node.content === null) {
		throw new GitHubError("GitHub's next-item answer names no issue");
	}
	const pulls = node.content.closedByPullRequestsReferences;
	const number = node.priority?.number;
	return {
		priority:
			number === null || number === undefined ? null : Math.trunc(number),
		...blockersFrom(node.content.blockedBy),
		foreign_pull_request:
			pulls.totalCount > pulls.nodes.length ||
			pulls.nodes.some(
				(pull) =>
					pull === null ||
					(pull.state === "OPEN" && !isOwnPullRequest(pull, role, issue)),
			),
	};
}
