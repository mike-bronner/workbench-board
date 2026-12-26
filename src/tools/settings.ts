import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BoardError, fieldsOf, laneOf, same } from "../board/model.js";
import { type BoardSurvey, listBoards, surveyBoard } from "../board/survey.js";
import { githubFileReader } from "../github/file-reader.js";
import { GitHubError } from "../github/http.js";
import {
	checkChores,
	openChoresPullRequest,
} from "../settings/chores-workflow.js";
import {
	loadSettingsFromGitHub,
	SettingsError,
	settingsRepo,
} from "../settings/load.js";
import {
	buildProposal,
	checkProposal,
	existingFileChanges,
	type KeptApps,
	keptApps,
	mapColumns,
	mapFields,
} from "../settings/propose.js";
import { openSettingsPullRequest } from "../settings/pull-request.js";
import { login, repo, type Settings } from "../settings/schema.js";
import type { ToolContext } from "./read.js";
import { answer, safeMessage } from "./respond.js";
import { loginInput, setupApi } from "./setup.js";

const ciRefusal =
	"list_boards, propose_settings, open_settings_pr, open_chores_pr and check_chores act as the person who runs them, through their own gh login, so they do not run in CI. Run them on your own machine.";

const owner = login.describe(
	`The board owner's GitHub login. Its settings go to <owner>/${settingsRepo}.`,
);
const proposal = z
	.record(z.string(), z.unknown())
	.describe(
		"A proposal, as the proposal field of propose_settings returns it, edited or not.",
	);
const appId = z.int().positive();
const projectNumber = z.int().positive();

const listInput = z.object({
	owner: login.describe(
		"The GitHub login of the organization or user account whose boards to list.",
	),
	login: loginInput,
});

const proposeInput = z.object({
	owner,
	project: projectNumber
		.optional()
		.describe(
			"The project number of one board. Pass it or projects, unless a proposal is passed.",
		),
	projects: z
		.array(projectNumber)
		.min(1)
		.max(20)
		.optional()
		.describe(
			"The project numbers of the boards the person picked, one or more, as list_boards gives them.",
		),
	repo_boards: z
		.record(repo, projectNumber)
		.refine((entries) => Object.keys(entries).length <= 100, {
			error: "repo_boards takes at most 100 repositories",
		})
		.optional()
		.describe(
			"Only with projects: for a repository, the project number of the board that serves it. One board serves each repository, so give one for every repository that several chosen boards hold. It also places a repository that no chosen board holds yet, and moves a repository that only one chosen board holds onto another chosen board.",
		),
	identities: z
		.enum(["apps", "tokens"])
		.optional()
		.describe(
			"apps: two GitHub Apps, one to build and triage and one to review, the default on an organization. tokens: two token identities, always used on a user-owned board.",
		),
	build_app_id: appId
		.optional()
		.describe("The id of the App that builds and triages."),
	review_app_id: appId.optional().describe("The id of the App that reviews."),
	repos: z
		.array(repo)
		.max(100)
		.optional()
		.describe(
			"Only with project: repositories of the owner to serve, added to those whose items are on the board. With projects, place them in repo_boards.",
		),
	proposal: proposal
		.optional()
		.describe(
			"An edited proposal to check instead of reading the board. Pass it alone with owner and login.",
		),
	login: loginInput,
});

const openInput = z.object({
	owner,
	proposal: proposal.describe(
		"The proposal the person accepted, as propose_settings returned it, edited or not.",
	),
	login: loginInput,
});

const choresInput = z.object({
	owner,
	ref: z
		.string()
		.optional()
		.describe(
			"Required. The version of workbench-board that the workflow runs: a release tag, such as v1.2.0, or a full 40-character commit SHA. The onboarding prompt names it. A branch, such as main, and a short SHA are refused.",
		),
	replace: z
		.boolean()
		.optional()
		.describe(
			"Pass true only when the person agreed to replace a different workflow file that the default branch already holds. False by default.",
		),
	login: loginInput,
});

const checkChoresInput = z.object({ owner, login: loginInput });

const nextStep =
	"Show the proposal to the person. Pass an edited proposal back to check it. Once they accept it and no input is needed, pass it to open_settings_pr.";

const sharedStep =
	"Show the person each repository in shared_repos and the boards that hold it. One board serves each repository, so ask the person which board serves each one. Then call propose_settings again with the same projects and their answers in repo_boards.";

const quoted = (names: string[]) =>
	names.map((name) => JSON.stringify(name)).join(", ");

const plural = (count: number, one: string, many: string) =>
	count === 1 ? one : many;

const fieldMapsOf = (settings: Settings) =>
	Object.fromEntries(
		settings.boards.map((board) => [
			`${board.owner}#${board.project}`,
			fieldsOf(board),
		]),
	);

const lanesOf = (settings: Settings) =>
	Object.fromEntries(
		Object.keys(settings.roles).map((role) => [role, laneOf(settings, role)]),
	);

async function listOwnerBoards(
	{ client }: ToolContext,
	input: z.output<typeof listInput>,
) {
	const github = setupApi(client, input.login, ciRefusal);
	const list = await listBoards(github, input.owner);
	const count = list.open.length;
	const closed =
		list.closed === 0
			? []
			: [
					`${list.closed} closed ${plural(list.closed, "board is", "boards are")} not offered.`,
				];
	const unread = list.allBoardsRead
		? []
		: ["The owner has more boards than were read."];
	return {
		owner: list.owner,
		owner_type: list.ownerType,
		boards: list.open,
		all_boards_read: list.allBoardsRead,
		message: [
			count > 0
				? `${list.owner} has ${count} open ${plural(count, "board", "boards")} that ${github.identity} can read.`
				: list.allBoardsRead
					? `${list.owner} has no open board that ${github.identity} can read.`
					: `No open board of ${list.owner} was found among the boards read.`,
			...closed,
			...unread,
		].join(" "),
		next:
			count > 0
				? "Show the person these boards and ask which ones the team works, one or more. Pass the numbers they pick to propose_settings in projects."
				: list.allBoardsRead
					? "Tell the person that no open board was found. A person creates a board on GitHub, then lists the boards again."
					: "Tell the person that the owner has more boards than were read, and that none of the boards read is open.",
	};
}

function keptFields(existing: Settings | null, survey: BoardSurvey) {
	return existing?.boards.find(
		(board) =>
			same(board.owner, survey.owner) && board.project === survey.project,
	)?.fields;
}

function fieldsFor(survey: BoardSurvey, existing: Settings | null) {
	return keptFields(existing, survey) ?? mapFields(survey.fields).fields;
}

const listed = (names: string[]) =>
	names.length < 2
		? (names[0] ?? "")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function keptMapNote(
	survey: BoardSurvey,
	kept: Record<string, string>,
	inMap: string,
) {
	const detected: Record<string, string> =
		mapFields(survey.fields).fields ?? {};
	const leftOut = Object.entries(detected).filter(
		([logical]) => !Object.hasOwn(kept, logical),
	);
	const absent = survey.allFieldsRead
		? Object.values(kept).filter(
				(name) => !survey.fields.some((field) => field.name === name),
			)
		: [];
	if (leftOut.length === 0 && absent.length === 0) return [];
	return [
		[
			...(leftOut.length > 0
				? [
						`The kept fields map leaves out ${listed(leftOut.map(([logical, name]) => `${logical} (${JSON.stringify(name)})`))}, which the board has.`,
					]
				: []),
			...(absent.length > 0
				? [
						`${leftOut.length > 0 ? "It" : "The kept fields map"} names ${quoted(absent)}, which the board does not have.`,
					]
				: []),
			`The map stays as it is. To change it, edit ${inMap}.`,
		].join(" "),
	];
}

function fieldNotes(
	survey: BoardSurvey,
	existing: Settings | null,
	pending: boolean,
) {
	const inMap = pending
		? "the board's fields map once the proposal is offered"
		: "the board's fields map in the proposal";
	const unread = survey.allFieldsRead
		? []
		: [
				`The board has more fields than were read, so a scoring field may be missing from its fields map, and two fields that fit one logical field may not be reported. Check the board's fields, and edit ${inMap}.`,
			];
	const kept = keptFields(existing, survey);
	if (kept !== undefined) {
		return [
			...unread,
			`The board's fields map was kept from the existing settings file of ${survey.owner}, so scoring goes on with the same fields.`,
			...keptMapNote(survey, kept, inMap),
		];
	}
	const mapped = mapFields(survey.fields);
	const blocked = survey.fields.some(
		(field) => field.name === "Priority" && field.type !== "NUMBER",
	);
	const priorityTail =
		" When the fields map leaves priority out, the number field named Priority is used.";
	const wrongTypeTail = (logical: string, name: string, used?: string) => {
		if (used !== undefined)
			return ` ${JSON.stringify(used)} is used as ${logical} instead.`;
		if (logical !== "priority") return "";
		return name === "Priority"
			? ` Rename the field "Priority" on the board, or name another number field as priority in ${inMap}, because setup_board cannot add the number field Priority beside it.`
			: blocked
				? ""
				: priorityTail;
	};
	const unrecognised = mapped.unrecognised;
	const others = mapped.otherSingleSelects;
	return [
		...unread,
		...mapped.ambiguous.map(
			({ logical, names }) =>
				`The fields ${quoted(names)} could each be ${logical}, so nothing is mapped for ${logical}. Name the one that scoring writes as ${logical} in ${inMap}.${logical === "priority" && !blocked ? priorityTail : ""}`,
		),
		...mapped.wrongType.map(
			({ logical, name, type, used }) =>
				`The field ${JSON.stringify(name)} could be ${logical}, but it is ${type}, and scoring writes ${logical} ${logical === "priority" ? "as a number" : "as a single select"}, so it is not mapped.${wrongTypeTail(logical, name, used)}`,
		),
		...(mapped.otherNumbers.length > 0
			? [
					`No number field was recognised as priority. If one of the number fields ${quoted(mapped.otherNumbers)} holds it, name it as priority in ${inMap}.${blocked ? "" : " Otherwise setup_board adds a number field named Priority."}`,
				]
			: []),
		...(mapped.candidatesFound
			? []
			: [
					"The board has no scoring field that was recognised, so the board gets no fields map, and triage skips scoring there.",
				]),
		...(unrecognised.length > 0 && others.length > 0
			? [
					`No field was recognised as ${listed(unrecognised)}. If one of the single-select fields ${quoted(others)} holds ${plural(unrecognised.length, "it", "one of them")}, name it in ${inMap}. Otherwise scoring skips ${plural(unrecognised.length, "it", "them")}.`,
				]
			: []),
		...(unrecognised.length > 0 && others.length === 0 && mapped.candidatesFound
			? [
					`The board has no field for ${listed(unrecognised)}, so scoring skips ${plural(unrecognised.length, "it", "them")}.`,
				]
			: []),
	];
}

function boardFacts(survey: BoardSurvey) {
	const { statuses, unmapped } = mapColumns(survey.columns);
	return {
		project: survey.project,
		status_field: survey.statusField,
		columns: survey.columns,
		states: Object.entries(statuses).map(([state, column]) => ({
			state,
			column,
			on_board: survey.columns.includes(column),
		})),
		unmapped_columns: unmapped,
		repos_on_board: survey.repos,
		other_owner_repos: survey.otherOwnerRepos,
		all_items_read: survey.allItemsRead,
		all_fields_read: survey.allFieldsRead,
	};
}

function boardNotes(
	survey: BoardSurvey,
	several: boolean,
	existing: Settings | null,
	pending = false,
) {
	const mapped = mapColumns(survey.columns);
	return [
		...fieldNotes(survey, existing, pending),
		...(survey.statusField === "missing"
			? [
					"The board has no Status field. After the settings are merged, setup_board creates it with every column.",
				]
			: []),
		...(survey.statusField === "not_single_select"
			? [
					"The board's Status field is not a single select. check_setup reports it, and a person must fix it on the board.",
				]
			: []),
		...(mapped.added.length > 0
			? [
					`The board has no column for ${mapped.added.map((entry) => entry.state).join(", ")}, so the proposal names ${quoted(mapped.added.map((entry) => entry.column))}. After the settings are merged, setup_board adds ${plural(mapped.added.length, "it", "them")}.`,
				]
			: []),
		...(mapped.unmapped.length > 0
			? [
					`No state maps to the ${plural(mapped.unmapped.length, "column", "columns")} ${quoted(mapped.unmapped)}. Items there have no state, so no role moves them.`,
				]
			: []),
		...(survey.otherOwnerRepos.length > 0
			? [
					`Items from ${survey.otherOwnerRepos.join(", ")} are on the board. A settings file governs only its own owner, so they are left out.`,
				]
			: []),
		...(survey.allItemsRead
			? []
			: [
					several
						? "The board has more items than were read, so the repository list may be incomplete, and a repository it holds may be shared with another chosen board without being listed in shared_repos. Pass any missing repository in repo_boards."
						: "The board has more items than were read, so the repository list may be incomplete. Pass any missing repository in repos.",
				]),
	];
}

function placeRepos(
	surveys: BoardSurvey[],
	assignments: Record<string, number>,
) {
	const chosen = new Map<string, { repo: string; project: number }>();
	for (const [name, project] of Object.entries(assignments)) {
		const prior = chosen.get(name.toLowerCase());
		if (prior !== undefined && prior.project !== project) {
			throw new BoardError(
				`repo_boards places ${prior.repo} and ${name} on different boards, and they are one repository`,
			);
		}
		chosen.set(name.toLowerCase(), { repo: name, project });
	}
	const holders = new Map<string, { repo: string; boards: number[] }>();
	for (const survey of surveys) {
		for (const name of survey.repos) {
			const holder = holders.get(name.toLowerCase()) ?? {
				repo: name,
				boards: [],
			};
			holder.boards.push(survey.project);
			holders.set(name.toLowerCase(), holder);
		}
	}
	for (const [key, { repo: name }] of chosen) {
		if (!holders.has(key)) holders.set(key, { repo: name, boards: [] });
	}
	const served = new Map<number, string[]>(
		surveys.map((survey) => [survey.project, []]),
	);
	const shared: { repo: string; boards: number[]; served_by: number | null }[] =
		[];
	for (const [key, holder] of holders) {
		const project =
			chosen.get(key)?.project ??
			(holder.boards.length === 1 ? holder.boards[0] : undefined);
		if (holder.boards.length > 1) {
			shared.push({ ...holder, served_by: project ?? null });
		}
		if (project !== undefined) served.get(project)?.push(holder.repo);
	}
	return {
		shared: shared.sort((left, right) => left.repo.localeCompare(right.repo)),
		served,
	};
}

function checkBoardInputs(input: z.output<typeof proposeInput>) {
	if (input.project !== undefined && input.projects !== undefined) {
		throw new BoardError(
			"pass project for one board or projects for several, not both",
		);
	}
	if (input.project !== undefined && input.repo_boards !== undefined) {
		throw new BoardError("repo_boards applies only with projects");
	}
	if (input.projects !== undefined && input.repos !== undefined) {
		throw new BoardError(
			"with projects, place each added repository on a board in repo_boards",
		);
	}
	const numbers =
		input.projects ?? (input.project === undefined ? [] : [input.project]);
	if (numbers.length === 0) {
		throw new BoardError(
			"pass the board's project number, the project numbers of several boards, or a proposal to check",
		);
	}
	const twice = numbers.find(
		(number, index) => numbers.indexOf(number) !== index,
	);
	if (twice !== undefined) {
		throw new BoardError(`projects names the board ${twice} more than once`);
	}
	for (const [name, project] of Object.entries(input.repo_boards ?? {})) {
		if (!numbers.includes(project)) {
			throw new BoardError(
				`repo_boards places ${name} on the board ${project}, which is not in projects`,
			);
		}
	}
	return numbers;
}

async function proposeSettings(
	{ client }: ToolContext,
	input: z.output<typeof proposeInput>,
) {
	const github = setupApi(client, input.login, ciRefusal);
	const { proposal: edited, owner: ownerName, login: _login, ...rest } = input;
	if (edited !== undefined) {
		if (Object.values(rest).some((value) => value !== undefined)) {
			throw new BoardError(
				"pass either a proposal to check, or the board inputs to build one, not both",
			);
		}
		const { file, needed, settings } = await checkProposal(ownerName, edited);
		return {
			owner: ownerName,
			inputs_needed: needed,
			lanes: lanesOf(settings),
			fields: fieldMapsOf(settings),
			...(await comparedWithExisting(github, ownerName, settings)),
			proposal: edited,
			file,
			next: nextStep,
		};
	}
	const numbers = checkBoardInputs(input);
	const single = input.projects === undefined;

	const surveys: BoardSurvey[] = [];
	for (const number of numbers) {
		surveys.push(await surveyBoard(github, ownerName, number));
	}
	const [first] = surveys as [BoardSurvey, ...BoardSurvey[]];
	const { owner: boardOwner, ownerType } = first;
	const identities =
		input.identities ?? (ownerType === "organization" ? "apps" : "tokens");
	if (identities === "apps" && ownerType === "user") {
		throw new BoardError(
			`${boardOwner} is a user account, and an App cannot reach a user-owned board, so its settings use token identities`,
		);
	}
	if (
		identities === "tokens" &&
		(input.build_app_id !== undefined || input.review_app_id !== undefined)
	) {
		throw new BoardError(
			"build_app_id and review_app_id apply only to App identities",
		);
	}

	const existing = await readExisting(github, boardOwner);
	const kept =
		identities === "apps" ? keptFrom(existing, boardOwner, input) : {};
	const keptNames = [
		...new Set(Object.values(kept).map((entry) => entry.name)),
	];
	const anyFieldsKept = surveys.some(
		(survey) => keptFields(existing, survey) !== undefined,
	);
	const proposalFor = (served: Map<number, string[]>) =>
		buildProposal({
			owner: boardOwner,
			ownerType,
			kept,
			boards: surveys.map((survey) => ({
				project: survey.project,
				columns: survey.columns,
				repos: served.get(survey.project) ?? [],
				fields: fieldsFor(survey, existing),
			})),
			identities,
			buildAppId: input.build_app_id,
			reviewAppId: input.review_app_id,
		});

	let served: Map<number, string[]>;
	let shared: ReturnType<typeof placeRepos>["shared"] = [];
	if (single) {
		const repos = [...first.repos];
		for (const entry of input.repos ?? []) {
			if (!repos.some((known) => same(known, entry))) repos.push(entry);
		}
		if (repos.length === 0) {
			throw new BoardError(
				`the board ${boardOwner}#${first.project} holds no issue or pull request of ${boardOwner}, so no repository was found. Pass repos: the repositories of ${boardOwner} that this board serves.`,
			);
		}
		served = new Map([[first.project, repos]]);
	} else {
		({ served, shared } = placeRepos(surveys, input.repo_boards ?? {}));
		const unplaced = shared.filter((entry) => entry.served_by === null);
		if (unplaced.length > 0) {
			return {
				owner: boardOwner,
				owner_type: ownerType,
				boards: surveys.map((survey) => ({
					...boardFacts(survey),
					notes: boardNotes(survey, true, existing, true),
				})),
				shared_repos: shared,
				inputs_needed: unplaced.map((entry) => `repo_boards.${entry.repo}`),
				...changesField(
					existing,
					proposalFor(served).proposal,
					unplaced.map((entry) => entry.repo),
				),
				proposal: null,
				file: null,
				next: sharedStep,
			};
		}
		for (const survey of surveys) {
			if ((served.get(survey.project) ?? []).length === 0) {
				throw new BoardError(
					`the board ${boardOwner}#${survey.project} serves no repository of ${boardOwner}${survey.repos.length > 0 ? ", because repo_boards places each repository it holds on another board" : ""}. Place a repository on it in repo_boards, or leave it out of projects.`,
				);
			}
		}
	}

	const built = proposalFor(served);
	const { file, needed, settings } = await checkProposal(
		ownerName,
		built.proposal,
	);

	const ownerNotes = [
		...(ownerType === "user"
			? [
					"An App cannot reach a user-owned board, so the proposal uses token identities.",
				]
			: []),
		...(keptNames.length > 0
			? [
					`The App identities ${keptNames.join(", ")} were kept from the existing settings file of ${boardOwner}, with their App ids, Keychain entries and environment names. ${anyFieldsKept ? "Apart from the fields maps that the board notes name, nothing else" : "Nothing else"} was taken from that file.`,
				]
			: []),
		identities === "apps"
			? "Two Apps are proposed, because GitHub refuses a review by the pull request's author."
			: "GitHub refuses a review by the pull request's author, so set a login on each token identity, and give review-token a login other than build-token's.",
		...(needed.length > 0
			? [
					"Each App id still needed is an input: pass build_app_id and review_app_id, or fill the field in the proposal.",
				]
			: []),
	];
	const checked = {
		inputs_needed: needed,
		lanes: lanesOf(settings),
		fields: fieldMapsOf(settings),
		...changesField(existing, built.proposal),
	};

	if (single) {
		return {
			owner: boardOwner,
			owner_type: ownerType,
			...boardFacts(first),
			...checked,
			notes: [...boardNotes(first, false, existing), ...ownerNotes],
			proposal: built.proposal,
			file,
			next: nextStep,
		};
	}
	return {
		owner: boardOwner,
		owner_type: ownerType,
		boards: surveys.map((survey) => ({
			...boardFacts(survey),
			repos: served.get(survey.project) ?? [],
			notes: boardNotes(survey, true, existing),
		})),
		shared_repos: shared,
		...checked,
		notes: ownerNotes,
		proposal: built.proposal,
		file,
		next: nextStep,
	};
}

async function comparedWithExisting(
	github: ReturnType<typeof setupApi>,
	owner: string,
	settings: Settings,
) {
	try {
		return changesField(await readExisting(github, owner), settings);
	} catch (error) {
		if (!(error instanceof GitHubError || error instanceof SettingsError)) {
			throw error;
		}
		return {
			existing_file_problem: `This proposal was not compared with the existing settings file of ${owner}, because ${safeMessage(error)}`,
		};
	}
}

const readExisting = (github: ReturnType<typeof setupApi>, owner: string) =>
	loadSettingsFromGitHub(owner, githubFileReader(github));

function changesField(
	existing: Settings | null,
	proposed: Parameters<typeof existingFileChanges>[1],
	unplaced: string[] = [],
) {
	if (existing === null) return {};
	const changes = existingFileChanges(existing, proposed, unplaced);
	return changes.length === 0 ? {} : { existing_file_changes: changes };
}

function keptFrom(
	existing: Settings | null,
	boardOwner: string,
	input: z.output<typeof proposeInput>,
): KeptApps {
	const kept = keptApps(existing);
	const given = { build: input.build_app_id, review: input.review_app_id };
	for (const kind of ["build", "review"] as const) {
		const entry = kept[kind];
		const appId = given[kind];
		if (
			entry !== undefined &&
			appId !== undefined &&
			appId !== entry.identity.appId
		) {
			throw new BoardError(
				`${kind}_app_id ${appId} differs from the App id ${entry.identity.appId} that the existing settings file of ${boardOwner} gives ${entry.name}, whose Keychain entry and environment variable hold that App's key. Leave out ${kind}_app_id to keep the existing App, or edit ${entry.name} in the proposal and pass it back to check it.`,
			);
		}
	}
	const { build, review } = kept;
	if (
		(build === undefined) !== (review === undefined) &&
		(build?.name === "review-app" || review?.name === "build-app")
	) {
		throw new BoardError(
			`the existing settings file of ${boardOwner} gives ${(build ?? review)?.name} to only one of the build and review roles, so a new proposal cannot keep it beside a new App of that name. Edit the proposal and pass it back to check it.`,
		);
	}
	return kept;
}

async function openSettingsPr(
	{ client }: ToolContext,
	input: z.output<typeof openInput>,
) {
	const github = setupApi(client, input.login, ciRefusal);
	const { file, needed, settings } = await checkProposal(
		input.owner,
		input.proposal,
	);
	if (file === null) {
		throw new BoardError(
			`fill these fields before opening a pull request: ${needed.join(", ")}`,
		);
	}
	return openSettingsPullRequest(github, input.owner, file, settings);
}

async function openChoresPr(
	{ client }: ToolContext,
	input: z.output<typeof choresInput>,
) {
	return openChoresPullRequest(
		setupApi(client, input.login, ciRefusal),
		input.owner,
		input.ref,
		input.replace === true,
	);
}

async function checkChoresTool(
	{ client }: ToolContext,
	input: z.output<typeof checkChoresInput>,
) {
	return checkChores(setupApi(client, input.login, ciRefusal), input.owner);
}

export function registerSettingsTools(server: McpServer, context: ToolContext) {
	server.registerTool(
		"list_boards",
		{
			description:
				"List an organization's or a user account's open boards, each with its project number and title, so the person can pick the boards the team works. Closed boards are not offered. Says when the owner has no open board, and when the owner's boards cannot be read. Acts as your gh login, so it does not run in CI.",
			inputSchema: listInput,
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		answer((input) => listOwnerBoards(context, input)),
	);
	server.registerTool(
		"propose_settings",
		{
			description:
				"Propose a settings file for one or several boards of an owner from what each board holds: its Status columns mapped to the logical states, the columns no state maps to, the owner's repositories with items on the board, the lestrade, watson and holmes roles with each role's lane, each board's fields map from its scoring fields matched by common names, or kept from the existing settings file, with notes on any field it could not decide, two Apps on an organization or two token identities on a user account, the claim fields and an empty Flare map. Pass project for one board, or projects for the boards the person picked. One board serves each repository: when chosen boards share a repository, the answer names each shared repository and its boards, and offers no proposal until repo_boards places each one on a board. Unknown App ids are inputs, left null until given. Pass an edited proposal back to check it. Every proposal is checked by the settings loader with the owner's rules, and an invalid one is refused with its messages. Acts as your gh login, so it does not run in CI.",
			inputSchema: proposeInput,
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		answer((input) => proposeSettings(context, input)),
	);
	server.registerTool(
		"open_settings_pr",
		{
			description:
				"Open a pull request that adds or replaces the settings file in the owner's .github repository, from a proposal the person accepted. Checks the exact file with the settings loader first. Creates a branch and the file there, and never writes the default branch or merges. Never creates the .github repository: when it is missing, says how to create it. Running it again for the same proposal opens no second pull request. Acts as your gh login, so it does not run in CI.",
			inputSchema: openInput,
			annotations: {
				readOnlyHint: false,
				openWorldHint: true,
				destructiveHint: false,
				idempotentHint: true,
			},
		},
		answer((input) => openSettingsPr(context, input)),
	);
	server.registerTool(
		"open_chores_pr",
		{
			description:
				"Open a pull request that adds the board chores workflow, .github/workflows/board-chores.yml, to the owner's .github repository. Builds the file from the owner's merged settings: the owner, the given workbench-board ref, the secret of the triage role's identity, and the Flare token only when the settings map a Flare project. Names the Actions secrets that must exist and warns that each run adds open issues to the boards. Never sets or reads a secret, never writes the default branch, never merges, and never creates the .github repository. A different workflow file already on the default branch is left alone and its differences are reported, unless replace is true. Running it again opens no second pull request. Acts as your gh login, so it does not run in CI.",
			inputSchema: choresInput,
			annotations: {
				readOnlyHint: false,
				openWorldHint: true,
				destructiveHint: false,
				idempotentHint: true,
			},
		},
		answer((input) => openChoresPr(context, input)),
	);
	server.registerTool(
		"check_chores",
		{
			description:
				"Check the board chores workflow, .github/workflows/board-chores.yml, in the owner's .github repository, changing nothing. owner, repository and path name it. workflow_file says whether the default branch holds the file. pinned_ref is the workbench-board ref the file pins, and file_problems names what the file lacks against the merged settings, compared with what this version writes. state is GitHub's state of the workflow, such as active or turned off. last_run is the newest completed run that was neither cancelled nor skipped, and cancelled_runs counts the newer cancelled runs. last_success is the newest successful run, and its current_file says whether it used the current file. ready is true only when state is active, file_problems is empty, fewer than three newer runs were cancelled, and last_run succeeded with the current file. next names the next step. Acts as your gh login, so it does not run in CI.",
			inputSchema: checkChoresInput,
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		answer((input) => checkChoresTool(context, input)),
	);
}
