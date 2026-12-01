import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BoardError, fieldsOf, laneOf, same } from "../board/model.js";
import { surveyBoard } from "../board/survey.js";
import { settingsRepo } from "../settings/load.js";
import { buildProposal, checkProposal } from "../settings/propose.js";
import { openSettingsPullRequest } from "../settings/pull-request.js";
import { login, repo, type Settings } from "../settings/schema.js";
import type { ToolContext } from "./read.js";
import { answer } from "./respond.js";
import { loginInput, setupApi } from "./setup.js";

const ciRefusal =
	"propose_settings and open_settings_pr act as the person who runs them, through their own gh login, so they do not run in CI. Run them on your own machine.";

const owner = login.describe(
	`The board owner's GitHub login. Its settings go to <owner>/${settingsRepo}.`,
);
const proposal = z
	.record(z.string(), z.unknown())
	.describe(
		"A proposal, as the proposal field of propose_settings returns it, edited or not.",
	);
const appId = z.int().positive();

const proposeInput = z.object({
	owner,
	project: z
		.int()
		.positive()
		.optional()
		.describe(
			"The board's project number. Needed unless a proposal is passed.",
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
			"Repositories of the owner to serve, added to those whose items are on the board.",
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

const nextStep =
	"Show the proposal to the person. Pass an edited proposal back to check it. Once they accept it and no input is needed, pass it to open_settings_pr.";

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
			proposal: edited,
			file,
			next: nextStep,
		};
	}
	if (input.project === undefined) {
		throw new BoardError(
			"pass the board's project number, or a proposal to check",
		);
	}

	const survey = await surveyBoard(github, ownerName, input.project);
	const identities =
		input.identities ??
		(survey.ownerType === "organization" ? "apps" : "tokens");
	if (identities === "apps" && survey.ownerType === "user") {
		throw new BoardError(
			`${survey.owner} is a user account, and an App cannot reach a user-owned board, so its settings use token identities`,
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
	const repos = [...survey.repos];
	for (const entry of input.repos ?? []) {
		if (!repos.some((known) => same(known, entry))) repos.push(entry);
	}
	if (repos.length === 0) {
		throw new BoardError(
			`the board ${survey.owner}#${input.project} holds no issue or pull request of ${survey.owner}, so no repository was found. Pass repos: the repositories of ${survey.owner} that this board serves.`,
		);
	}

	const built = buildProposal({
		owner: survey.owner,
		ownerType: survey.ownerType,
		project: input.project,
		columns: survey.columns,
		repos,
		identities,
		buildAppId: input.build_app_id,
		reviewAppId: input.review_app_id,
	});
	const { file, needed, settings } = await checkProposal(
		ownerName,
		built.proposal,
	);

	const notes = [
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
		...(built.added.length > 0
			? [
					`The board has no column for ${built.added.map((entry) => entry.state).join(", ")}, so the proposal names ${quoted(built.added.map((entry) => entry.column))}. After the settings are merged, setup_board adds ${plural(built.added.length, "it", "them")}.`,
				]
			: []),
		...(built.unmapped.length > 0
			? [
					`No state maps to the ${plural(built.unmapped.length, "column", "columns")} ${quoted(built.unmapped)}. Items there have no state, so no role moves them.`,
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
					"The board has more items than were read, so the repository list may be incomplete. Pass any missing repository in repos.",
				]),
		...(survey.ownerType === "user"
			? [
					"An App cannot reach a user-owned board, so the proposal uses token identities.",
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

	return {
		owner: survey.owner,
		owner_type: survey.ownerType,
		project: input.project,
		status_field: survey.statusField,
		columns: survey.columns,
		states: Object.entries(built.proposal.boards[0]?.statuses ?? {}).map(
			([state, column]) => ({
				state,
				column,
				on_board: survey.columns.includes(column),
			}),
		),
		unmapped_columns: built.unmapped,
		repos_on_board: survey.repos,
		other_owner_repos: survey.otherOwnerRepos,
		all_items_read: survey.allItemsRead,
		inputs_needed: needed,
		lanes: lanesOf(settings),
		fields: fieldMapsOf(settings),
		notes,
		proposal: built.proposal,
		file,
		next: nextStep,
	};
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

export function registerSettingsTools(server: McpServer, context: ToolContext) {
	server.registerTool(
		"propose_settings",
		{
			description:
				"Propose a settings file for an owner's board from what the board holds: its Status columns mapped to the logical states, the columns no state maps to, the owner's repositories with items on the board, the lestrade, watson and holmes roles with each role's lane, each board's fields map with its priority field, two Apps on an organization or two token identities on a user account, the claim fields and an empty Flare map. Unknown App ids are inputs, left null until given. Pass an edited proposal back to check it. Every proposal is checked by the settings loader with the owner's rules, and an invalid one is refused with its messages. Acts as your gh login, so it does not run in CI.",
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
}
