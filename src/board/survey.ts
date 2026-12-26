import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { CredentialError } from "../github/credentials.js";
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

const maxFieldPages = 10;

const fieldsQuery = `query SurveyFields($owner: String!, $number: Int!, $after: String) {
	repositoryOwner(login: $owner) {
		... on ProjectV2Owner {
			projectV2(number: $number) {
				fields(first: 100, after: $after) {
					pageInfo { hasNextPage endCursor }
					nodes { ... on ProjectV2FieldCommon { name dataType } }
				}
			}
		}
	}
}`;

const fieldsAnswer = z.object({
	repositoryOwner: z
		.object({
			projectV2: z
				.object({
					fields: z.object({
						pageInfo: z.object({
							hasNextPage: z.boolean(),
							endCursor: z.string().nullable(),
						}),
						nodes: z.array(
							z
								.object({
									name: z.string().optional(),
									dataType: z.string().optional(),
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

export interface SurveyField {
	name: string;
	type: string;
}

export interface BoardSurvey {
	owner: string;
	project: number;
	ownerType: "organization" | "user";
	statusField: StatusField;
	columns: string[];
	repos: string[];
	otherOwnerRepos: string[];
	allItemsRead: boolean;
	fields: SurveyField[];
	allFieldsRead: boolean;
}

async function surveyFields(
	github: GitHubApi,
	owner: string,
	number: number,
	notFound: BoardError,
) {
	const fields: SurveyField[] = [];
	let after: string | null = null;
	for (let page = 0; page < maxFieldPages; page += 1) {
		const answer: z.output<typeof fieldsAnswer> = parsed(
			fieldsAnswer,
			await github.graphql(fieldsQuery, { owner, number, after }),
			"board fields",
		);
		const project = answer.repositoryOwner?.projectV2;
		if (project === null || project === undefined) throw notFound;
		for (const node of project.fields.nodes) {
			if (node?.name !== undefined && node.dataType !== undefined) {
				fields.push({ name: node.name, type: node.dataType });
			}
		}
		const { hasNextPage, endCursor } = project.fields.pageInfo;
		if (!hasNextPage || endCursor === null) {
			return { fields, allFieldsRead: !hasNextPage };
		}
		after = endCursor;
	}
	return { fields, allFieldsRead: false };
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
			project: number,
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
			fields: [],
			allFieldsRead: false,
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
		...(await surveyFields(github, owner, number, notFound)),
		repos: names.filter(owned),
		otherOwnerRepos: names.filter((name) => !owned(name)),
	};
}

const maxBoardPages = 10;

const boardsQuery = `query ListBoards($owner: String!, $after: String) {
	repositoryOwner(login: $owner) {
		__typename
		login
		... on ProjectV2Owner {
			projectsV2(first: 100, after: $after, orderBy: { field: NUMBER, direction: ASC }) {
				pageInfo { hasNextPage endCursor }
				nodes { number title closed }
			}
		}
	}
}`;

const boardsAnswer = z.object({
	repositoryOwner: z
		.object({
			__typename: z.string(),
			login: z.string(),
			projectsV2: z.object({
				pageInfo: z.object({
					hasNextPage: z.boolean(),
					endCursor: z.string().nullable(),
				}),
				nodes: z.array(
					z
						.object({
							number: z.number(),
							title: z.string(),
							closed: z.boolean(),
						})
						.nullable(),
				),
			}),
		})
		.nullable(),
});

export interface BoardList {
	owner: string;
	ownerType: "organization" | "user";
	open: { number: number; title: string }[];
	closed: number;
	allBoardsRead: boolean;
}

export async function listBoards(
	github: GitHubApi,
	owner: string,
): Promise<BoardList> {
	const unreadable = (reason: string) =>
		new BoardError(`the boards of ${owner} cannot be read: ${reason}`);
	const notFound = unreadable(
		`GitHub finds no owner ${owner} that ${github.identity} can read`,
	);
	let after: string | null = null;
	let list: BoardList | undefined;
	for (let page = 0; page < maxBoardPages; page += 1) {
		let answer: z.output<typeof boardsAnswer>;
		try {
			answer = parsed(
				boardsAnswer,
				await github.graphql(boardsQuery, { owner, after }),
				"board list",
			);
		} catch (error) {
			if (error instanceof GitHubError && !(error instanceof CredentialError)) {
				throw error.status === 404 ? notFound : unreadable(error.message);
			}
			throw error;
		}
		const found = answer.repositoryOwner;
		if (found === null) throw notFound;
		list ??= {
			owner: found.login,
			ownerType: found.__typename === "Organization" ? "organization" : "user",
			open: [],
			closed: 0,
			allBoardsRead: false,
		};
		for (const node of found.projectsV2.nodes) {
			if (node === null) continue;
			if (node.closed) list.closed += 1;
			else list.open.push({ number: node.number, title: node.title });
		}
		const { hasNextPage, endCursor } = found.projectsV2.pageInfo;
		if (!hasNextPage || endCursor === null) {
			list.allBoardsRead = !hasNextPage;
			break;
		}
		after = endCursor;
	}
	if (list === undefined) throw notFound;
	return list;
}
