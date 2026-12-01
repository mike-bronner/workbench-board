import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import { parsed } from "./items.js";
import { BoardError, same } from "./model.js";

const maxPages = 50;

const surveyQuery = `query SurveyBoard($owner: String!, $number: Int!, $status: String!, $after: String) {
	repositoryOwner(login: $owner) {
		__typename
		login
		... on ProjectV2Owner {
			projectV2(number: $number) {
				field(name: $status) {
					__typename
					... on ProjectV2SingleSelectField { options { name } }
				}
				items(first: 100, after: $after) {
					pageInfo { hasNextPage endCursor }
					nodes {
						content {
							... on Issue { repository { nameWithOwner } }
							... on PullRequest { repository { nameWithOwner } }
						}
					}
				}
			}
		}
	}
}`;

const surveyAnswer = z.object({
	repositoryOwner: z
		.object({
			__typename: z.string(),
			login: z.string(),
			projectV2: z
				.object({
					field: z
						.object({
							__typename: z.string(),
							options: z.array(z.object({ name: z.string() })).optional(),
						})
						.nullable(),
					items: z.object({
						pageInfo: z.object({
							hasNextPage: z.boolean(),
							endCursor: z.string().nullable(),
						}),
						nodes: z.array(
							z
								.object({
									content: z
										.object({
											repository: z
												.object({ nameWithOwner: z.string() })
												.optional(),
										})
										.nullable(),
								})
								.nullable(),
						),
					}),
				})
				.nullish(),
		})
		.nullable(),
});

export type StatusField = "single_select" | "missing" | "not_single_select";

export interface BoardSurvey {
	owner: string;
	ownerType: "organization" | "user";
	statusField: StatusField;
	columns: string[];
	repos: string[];
	otherOwnerRepos: string[];
	allItemsRead: boolean;
}

export async function surveyBoard(
	github: GitHubApi,
	owner: string,
	number: number,
): Promise<BoardSurvey> {
	const notFound = new BoardError(
		`GitHub finds no project ${owner}#${number} that ${github.identity} can read`,
	);
	const repos = new Map<string, string>();
	let after: string | null = null;
	let first: BoardSurvey | undefined;
	for (let page = 0; page < maxPages; page += 1) {
		let answer: z.output<typeof surveyAnswer>;
		try {
			answer = parsed(
				surveyAnswer,
				await github.graphql(surveyQuery, {
					owner,
					number,
					status: "Status",
					after,
				}),
				"board survey",
			);
		} catch (error) {
			if (error instanceof GitHubError && error.status === 404) throw notFound;
			throw error;
		}
		const found = answer.repositoryOwner;
		const project = found?.projectV2;
		if (found === null || project === null || project === undefined) {
			throw notFound;
		}
		first ??= {
			owner: found.login,
			ownerType: found.__typename === "Organization" ? "organization" : "user",
			statusField:
				project.field === null
					? "missing"
					: project.field.__typename === "ProjectV2SingleSelectField"
						? "single_select"
						: "not_single_select",
			columns: project.field?.options?.map((option) => option.name) ?? [],
			repos: [],
			otherOwnerRepos: [],
			allItemsRead: false,
		};
		for (const node of project.items.nodes) {
			const name = node?.content?.repository?.nameWithOwner;
			if (name !== undefined && !repos.has(name.toLowerCase())) {
				repos.set(name.toLowerCase(), name);
			}
		}
		const { hasNextPage, endCursor } = project.items.pageInfo;
		if (!hasNextPage || endCursor === null) {
			first.allItemsRead = !hasNextPage;
			break;
		}
		after = endCursor;
	}
	if (first === undefined) throw notFound;
	const survey = first;
	const names = [...repos.values()].sort();
	const owned = (name: string) => same(name.split("/")[0] ?? "", survey.owner);
	return {
		...survey,
		repos: names.filter(owned),
		otherOwnerRepos: names.filter((name) => !owned(name)),
	};
}
