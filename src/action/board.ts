import { z } from "zod";
import { addToProject, projectIdOf } from "../board/issues.js";
import { parsed } from "../board/items.js";
import { BoardError, boardLabel, isBoard, itemKey } from "../board/model.js";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import { actingFor, type Chore, plural, reason } from "./chore.js";

export const maxBoardAdds = 50;
export const issuePageSize = 100;
export const maxIssuePages = 5;

const openIssuesQuery = `query OpenIssues($owner: String!, $name: String!, $first: Int!, $after: String) {
	repository(owner: $owner, name: $name) {
		issues(first: $first, after: $after, states: [OPEN], orderBy: { field: CREATED_AT, direction: DESC }) {
			pageInfo { hasNextPage endCursor }
			nodes {
				id
				number
				projectItems(first: 50) {
					totalCount
					nodes {
						project { number owner { ... on Organization { login } ... on User { login } } }
					}
				}
			}
		}
	}
}`;

const openIssue = z.object({
	id: z.string(),
	number: z.int().positive(),
	projectItems: z.object({
		totalCount: z.int(),
		nodes: z.array(
			z.object({
				project: z.object({
					number: z.int().positive(),
					owner: z.object({ login: z.string() }),
				}),
			}),
		),
	}),
});

const openIssuesAnswer = z.object({
	repository: z
		.object({
			issues: z.object({
				pageInfo: z.object({
					hasNextPage: z.boolean(),
					endCursor: z.string().nullable(),
				}),
				nodes: z.array(openIssue),
			}),
		})
		.nullable(),
});

type OpenIssue = z.output<typeof openIssue>;

async function openIssues(
	github: GitHubApi,
	repository: string,
): Promise<{ issues: OpenIssue[]; cut: boolean }> {
	const [owner = "", name = ""] = repository.split("/");
	const issues: OpenIssue[] = [];
	let after: string | null = null;
	for (let page = 1; page <= maxIssuePages; page++) {
		const found: z.output<typeof openIssuesAnswer>["repository"] = parsed(
			openIssuesAnswer,
			await github.graphql(openIssuesQuery, {
				owner,
				name,
				first: issuePageSize,
				after,
			}),
			"open issues",
		).repository;
		if (found === null) {
			throw new BoardError(`GitHub finds no repository ${repository}`);
		}
		issues.push(...found.issues.nodes);
		const {
			hasNextPage,
			endCursor,
		}: { hasNextPage: boolean; endCursor: string | null } =
			found.issues.pageInfo;
		if (!hasNextPage) return { issues, cut: false };
		if (endCursor === null || endCursor === after) {
			throw new GitHubError("GitHub's open issues answer has no next page");
		}
		after = endCursor;
	}
	return { issues, cut: true };
}

export const boardChore: Chore = async (run) => {
	let ok = true;
	let added = 0;
	let left = 0;
	for (const board of run.boards) {
		const label = `board: ${boardLabel(board)}`;
		let github: GitHubApi;
		let projectId: string;
		try {
			github = await actingFor(run, board);
			projectId = await projectIdOf(github, board);
		} catch (error) {
			ok = false;
			run.log(`${label}: ${reason(error)}`);
			continue;
		}
		for (const repository of board.config.repos) {
			try {
				const { issues, cut } = await openIssues(github, repository);
				const missing: OpenIssue[] = [];
				let unknown = 0;
				for (const issue of issues) {
					const { totalCount, nodes } = issue.projectItems;
					if (
						nodes.some((entry) =>
							isBoard(board, entry.project.owner.login, entry.project.number),
						)
					) {
						continue;
					}
					if (totalCount > nodes.length) {
						unknown++;
						continue;
					}
					missing.push(issue);
				}
				const done: string[] = [];
				for (const issue of missing) {
					if (added >= maxBoardAdds) {
						left++;
						continue;
					}
					try {
						await addToProject(github, projectId, issue.id);
						added++;
						done.push(`#${issue.number}`);
					} catch (error) {
						ok = false;
						run.log(
							`${label}: ${itemKey(repository, issue.number)} was not added: ${reason(error)}`,
						);
					}
				}
				run.log(
					`${label}: ${repository}: read ${plural(issues.length, "open issue")}, added ${
						done.length === 0 ? "none" : done.join(", ")
					}${
						unknown > 0
							? `, and skipped ${plural(unknown, "issue")} on more projects than one answer lists`
							: ""
					}${
						cut
							? `, and read no open issue older than the newest ${issues.length}, which is as many as one run reads`
							: ""
					}`,
				);
			} catch (error) {
				ok = false;
				run.log(`${label}: ${repository}: ${reason(error)}`);
			}
		}
	}
	run.log(
		`board: added ${plural(added, "issue")}${
			left > 0
				? `, and left ${plural(left, "issue")} for the next run, which adds at most ${maxBoardAdds}`
				: ""
		}`,
	);
	return ok;
};
