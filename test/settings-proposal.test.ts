import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { createServer } from "../src/server.js";
import { parseSettings } from "../src/settings/load.js";
import { mapColumns, mapFields } from "../src/settings/propose.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const adminToken = `gho_${"D1".repeat(18)}`;
const otherAdminToken = `gho_${"D2".repeat(18)}`;

interface Call {
	method: string;
	path: string;
	search: string;
	auth: string | undefined;
	operation: string | undefined;
	query: string | undefined;
	variables: Record<string, unknown> | undefined;
	body: Record<string, unknown> | undefined;
}

type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply;

type ExecFileCallback = (error: unknown, stdout: string) => void;
const execFileMock = vi.mocked(
	execFile as unknown as (
		command: string,
		args: string[],
		options: object,
		callback: ExecFileCallback,
	) => void,
);

let client: Client | undefined;

afterEach(async () => {
	await client?.close();
	client = undefined;
	execFileMock.mockReset();
});

const gh = "gh auth token --hostname github.com";

function fake(
	options: {
		env?: Record<string, string>;
		rest?: Record<string, Reply | Route>;
		graphql?: Record<string, Reply | Route>;
	} = {},
) {
	const calls: Call[] = [];
	const commands: string[] = [];
	for (const name of ["CI", "GITHUB_ACTIONS", "GITHUB_TOKEN"]) {
		vi.stubEnv(name, undefined);
	}
	for (const [name, value] of Object.entries(options.env ?? {})) {
		vi.stubEnv(name, value);
	}
	const tokens: Record<string, string> = {
		[gh]: adminToken,
		[`${gh} --user admin-two`]: otherAdminToken,
	};
	execFileMock.mockImplementation((name, args, _options, callback) => {
		const command = [name, ...args].join(" ");
		commands.push(command);
		const result = tokens[command];
		queueMicrotask(() =>
			result === undefined
				? callback(Object.assign(new Error("failed"), { code: 1 }), "")
				: callback(null, result),
		);
	});
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const body =
			typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const operation = /^(?:query|mutation) (\w+)/.exec(body?.query ?? "")?.[1];
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			search: url.search,
			auth: new Headers(init?.headers)
				.get("authorization")
				?.replace(/^Bearer /, ""),
			operation,
			query: body?.query,
			variables: body?.variables,
			body: operation === undefined ? body : undefined,
		};
		calls.push(call);
		const route =
			operation === undefined
				? options.rest?.[`${call.method} ${call.path}`]
				: { SurveyFields: fieldsRoute([]), ...options.graphql }[operation];
		const reply =
			route === undefined
				? { status: 404, body: { message: "Not Found" } }
				: typeof route === "function"
					? route(call)
					: route;
		return new Response(
			reply.body === undefined ? null : JSON.stringify(reply.body),
			{ status: reply.status },
		);
	});
	return { calls, commands };
}

async function connect() {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await createServer().connect(serverSide);
	client = new Client({ name: "settings-test", version: "0.0.0" });
	await client.connect(clientSide);
	return client;
}

async function call(name: string, args: Record<string, unknown> = {}) {
	const result = await (client ?? (await connect())).callTool({
		name,
		arguments: args,
	});
	const text = (result.content as { type: string; text: string }[])
		.map((part) => part.text)
		.join("");
	return {
		isError: result.isError === true,
		text,
		json: () => JSON.parse(text),
	};
}

interface Page {
	repos: (string | null)[];
	next?: string;
}

function surveyRoute(
	typename: "Organization" | "User",
	columns: string[] | null,
	pages: Page[],
	login = "acme",
): Route {
	return (entry) => {
		const index =
			entry.variables?.after === null ? 0 : Number(entry.variables?.after);
		const page = pages[index] ?? { repos: [] };
		return {
			status: 200,
			body: {
				data: {
					repositoryOwner: {
						__typename: typename,
						login,
						projectV2: {
							field:
								columns === null
									? null
									: {
											__typename: "ProjectV2SingleSelectField",
											options: columns.map((name) => ({ name })),
										},
							items: {
								pageInfo: {
									hasNextPage: page.next !== undefined,
									endCursor: page.next ?? null,
								},
								nodes: page.repos.map((name) =>
									name === null
										? { content: {} }
										: { content: { repository: { nameWithOwner: name } } },
								),
							},
						},
					},
				},
			},
		};
	};
}

interface FieldPage {
	fields: ({ name: string; dataType: string } | object | null)[];
	next?: string;
}

function fieldsRoute(pages: FieldPage[]): Route {
	return (entry) => {
		const index =
			entry.variables?.after === null ? 0 : Number(entry.variables?.after);
		const page = pages[index] ?? { fields: [] };
		return {
			status: 200,
			body: {
				data: {
					repositoryOwner: {
						projectV2: {
							fields: {
								pageInfo: {
									hasNextPage: page.next !== undefined,
									endCursor: page.next ?? null,
								},
								nodes: page.fields,
							},
						},
					},
				},
			},
		};
	};
}

const orgColumns = [
	"Inbox",
	"Ready",
	"In Progress",
	"Blocked",
	"Someday",
	"Done",
];

function orgBoard(pages: Page[] = [{ repos: ["acme/api"] }]) {
	return fake({
		graphql: { SurveyBoard: surveyRoute("Organization", orgColumns, pages) },
	});
}

function expectNoSecret(text: string) {
	for (const secret of [adminToken, otherAdminToken]) {
		expect(text).not.toContain(secret);
	}
}

describe("propose_settings", () => {
	it("maps the board's columns to states, names the unmapped ones and lists the owner's repositories", async () => {
		const { calls } = orgBoard([
			{ repos: ["acme/web", "other/lib", null], next: "1" },
			{ repos: ["acme/api", "ACME/web"] },
		]);

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
		});

		expect(result.isError).toBe(false);
		const proposal = result.json();
		expect(proposal.owner_type).toBe("organization");
		expect(proposal.status_field).toBe("single_select");
		expect(proposal.states).toEqual([
			{ state: "triage", column: "Inbox", on_board: true },
			{ state: "backlog", column: "Backlog", on_board: false },
			{ state: "ready", column: "Ready", on_board: true },
			{ state: "development", column: "In Progress", on_board: true },
			{ state: "review", column: "In review", on_board: false },
			{ state: "approved", column: "Approved", on_board: false },
			{ state: "escalated", column: "Blocked", on_board: true },
			{ state: "done", column: "Done", on_board: true },
		]);
		expect(proposal.unmapped_columns).toEqual(["Someday"]);
		expect(proposal).not.toHaveProperty("existing_file_changes");
		expect(proposal.repos_on_board).toEqual(["acme/api", "acme/web"]);
		expect(proposal.other_owner_repos).toEqual(["other/lib"]);
		expect(proposal.all_items_read).toBe(true);
		expect(proposal.notes).toEqual(
			expect.arrayContaining([
				'The board has no column for backlog, review, approved, so the proposal names "Backlog", "In review", "Approved". After the settings are merged, setup_board adds them.',
				'No state maps to the column "Someday". Items there have no state, so no role moves them.',
				"Items from other/lib are on the board. A settings file governs only its own owner, so they are left out.",
			]),
		);
		expect(proposal.proposal.boards).toEqual([
			{
				owner: "acme",
				ownerType: "organization",
				project: 4,
				repos: ["acme/api", "acme/web"],
				statuses: {
					triage: "Inbox",
					backlog: "Backlog",
					ready: "Ready",
					development: "In Progress",
					review: "In review",
					approved: "Approved",
					escalated: "Blocked",
					done: "Done",
				},
			},
		]);
		for (const entry of calls.filter(
			(sent) => sent.operation === "SurveyBoard",
		)) {
			expect(entry.query).toContain("items(first: 100, after: $after)");
		}
		expect(
			calls
				.filter((entry) => entry.operation === "SurveyBoard")
				.map(({ operation, variables, auth }) => ({
					operation,
					variables,
					auth,
				})),
		).toEqual([
			{
				operation: "SurveyBoard",
				variables: { owner: "acme", number: 4, status: "Status", after: null },
				auth: adminToken,
			},
			{
				operation: "SurveyBoard",
				variables: { owner: "acme", number: 4, status: "Status", after: "1" },
				auth: adminToken,
			},
		]);
	});

	it("defaults an organization to two Apps, leaving unknown App ids as inputs and offering no file", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(proposal.proposal.identities).toEqual({
			"build-app": {
				mode: "app",
				appId: null,
				privateKey: {
					keychain: { service: "workbench-board", account: "acme/build-app" },
					env: "BUILD_APP_KEY",
				},
			},
			"review-app": {
				mode: "app",
				appId: null,
				privateKey: {
					keychain: { service: "workbench-board", account: "acme/review-app" },
					env: "REVIEW_APP_KEY",
				},
			},
		});
		expect(proposal.proposal.roles).toEqual({
			lestrade: {
				kind: "triage",
				identity: "build-app",
				transitions: [
					{ from: "triage", to: "backlog" },
					{ from: "triage", to: "escalated" },
				],
			},
			watson: {
				kind: "build",
				identity: "build-app",
				lane: ["ready", "development"],
				transitions: [
					{ from: "ready", to: "development" },
					{ from: "development", to: "review" },
					{ from: "development", to: "triage" },
					{ from: "approved", to: "review" },
					{ from: "ready", to: "escalated" },
					{ from: "development", to: "escalated" },
					{ from: "review", to: "escalated" },
					{ from: "approved", to: "escalated" },
				],
			},
			holmes: {
				kind: "review",
				identity: "review-app",
				transitions: [
					{ from: "review", to: "approved" },
					{ from: "review", to: "development" },
					{ from: "review", to: "escalated" },
				],
			},
		});
		expect(proposal.proposal.claims).toEqual({
			byField: "Claimed by",
			atField: "Claimed at",
			staleAfterMinutes: 240,
		});
		expect(proposal.proposal.flare).toEqual({});
		expect(proposal.lanes).toEqual({
			lestrade: ["triage"],
			watson: ["ready", "development"],
			holmes: ["review"],
		});
		expect(proposal.fields).toEqual({ "acme#4": { priority: "Priority" } });
		expect(proposal.inputs_needed).toEqual([
			"identities.build-app.appId",
			"identities.review-app.appId",
		]);
		expect(proposal.file).toBeNull();
		expect(proposal.notes).toEqual(
			expect.arrayContaining([
				"Two Apps are proposed, because GitHub refuses a review by the pull request's author.",
				"Each App id still needed is an input: pass build_app_id and review_app_id, or fill the field in the proposal.",
			]),
		);
	});

	it.each(["acme", "ACME"])(
		"names the organization's own Keychain entries when GitHub answers AcMe for %s",
		async (typed) => {
			fake({
				graphql: {
					SurveyBoard: surveyRoute(
						"Organization",
						orgColumns,
						[{ repos: ["AcMe/api"] }],
						"AcMe",
					),
				},
			});

			const proposal = (
				await call("propose_settings", { owner: typed, project: 4 })
			).json();

			expect(proposal.owner).toBe("AcMe");

			const { identities } = proposal.proposal;
			expect([
				identities["build-app"].privateKey,
				identities["review-app"].privateKey,
			]).toEqual([
				{
					keychain: { service: "workbench-board", account: "acme/build-app" },
					env: "BUILD_APP_KEY",
				},
				{
					keychain: { service: "workbench-board", account: "acme/review-app" },
					env: "REVIEW_APP_KEY",
				},
			]);
		},
	);

	it("offers a file that the loader accepts once both App ids are given", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				build_app_id: 1002,
				review_app_id: 1003,
			})
		).json();

		expect(proposal.inputs_needed).toEqual([]);
		expect(parse(proposal.file)).toEqual(proposal.proposal);
		expect(proposal.proposal.identities["build-app"].appId).toBe(1002);
		expect(proposal.proposal.identities["review-app"].appId).toBe(1003);
		expect(parseSettings(proposal.file).roles.holmes?.identity).toBe(
			"review-app",
		);
	});

	it("keeps one App id as an input when only the other is given", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				build_app_id: 1002,
			})
		).json();

		expect(proposal.inputs_needed).toEqual(["identities.review-app.appId"]);
		expect(proposal.file).toBeNull();
	});

	it("proposes token identities on an organization when asked", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(proposal.proposal.identities).toEqual({
			"build-token": { mode: "token", env: "BUILD_TOKEN" },
			"review-token": { mode: "token", env: "REVIEW_TOKEN" },
		});
		expect(proposal.proposal.roles.holmes.identity).toBe("review-token");
		expect(proposal.proposal.roles.lestrade.identity).toBe("build-token");
		expect(proposal.notes).toContain(
			"GitHub refuses a review by the pull request's author, so set a login on each token identity, and give review-token a login other than build-token's.",
		);
		expect(proposal.inputs_needed).toEqual([]);
		expect(parse(proposal.file)).toEqual(proposal.proposal);
	});

	it("defaults a user-owned board to token identities", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute(
					"User",
					["Todo", "In Progress", "Done"],
					[{ repos: ["solo/app"] }],
					"solo",
				),
			},
		});

		const proposal = (
			await call("propose_settings", { owner: "solo", project: 3 })
		).json();

		expect(proposal.owner_type).toBe("user");
		expect(proposal.proposal.boards[0].ownerType).toBe("user");
		expect(proposal.proposal.boards[0].statuses).toEqual({
			triage: "Triage",
			backlog: "Backlog",
			ready: "Todo",
			development: "In Progress",
			review: "In review",
			approved: "Approved",
			escalated: "Escalated",
			done: "Done",
		});
		expect(Object.keys(proposal.proposal.identities)).toEqual([
			"build-token",
			"review-token",
		]);
		expect(proposal.file).not.toBeNull();
		expect(proposal.notes).toContain(
			"An App cannot reach a user-owned board, so the proposal uses token identities.",
		);
	});

	it("names the ready, approved and escalated columns as missing on a board with the five older columns", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute(
					"User",
					["Triage", "Backlog", "In progress", "In review", "Done"],
					[{ repos: ["solo/app"] }],
					"solo",
				),
			},
		});

		const proposal = (
			await call("propose_settings", { owner: "solo", project: 3 })
		).json();

		expect(proposal.states).toEqual([
			{ state: "triage", column: "Triage", on_board: true },
			{ state: "backlog", column: "Backlog", on_board: true },
			{ state: "ready", column: "Ready", on_board: false },
			{ state: "development", column: "In progress", on_board: true },
			{ state: "review", column: "In review", on_board: true },
			{ state: "approved", column: "Approved", on_board: false },
			{ state: "escalated", column: "Escalated", on_board: false },
			{ state: "done", column: "Done", on_board: true },
		]);
		expect(proposal.unmapped_columns).toEqual([]);
		expect(proposal.notes).toContain(
			'The board has no column for ready, approved, escalated, so the proposal names "Ready", "Approved", "Escalated". After the settings are merged, setup_board adds them.',
		);
		expect(parseSettings(proposal.file).boards[0]?.statuses).toEqual({
			triage: "Triage",
			backlog: "Backlog",
			ready: "Ready",
			development: "In progress",
			review: "In review",
			approved: "Approved",
			escalated: "Escalated",
			done: "Done",
		});
	});

	it("maps every state on a board with all eight columns, and the loader accepts the file", async () => {
		const columns = [
			"Triage",
			"Backlog",
			"Ready",
			"In progress",
			"In review",
			"Approved",
			"Escalated",
			"Done",
		];
		fake({
			graphql: {
				SurveyBoard: surveyRoute(
					"User",
					columns,
					[{ repos: ["solo/app"] }],
					"solo",
				),
			},
		});

		const proposal = (
			await call("propose_settings", { owner: "solo", project: 3 })
		).json();

		expect(
			proposal.states.map(
				({ column, on_board }: { column: string; on_board: boolean }) => [
					column,
					on_board,
				],
			),
		).toEqual(columns.map((column) => [column, true]));
		expect(proposal.unmapped_columns).toEqual([]);
		expect(
			proposal.notes.filter((note: string) =>
				note.startsWith("The board has no column"),
			),
		).toEqual([]);
		const settings = parseSettings(proposal.file);
		expect(settings.roles.watson?.lane).toEqual(["ready", "development"]);
		expect(settings.roles.holmes?.transitions).not.toContainEqual({
			from: "review",
			to: "done",
		});
		expect(proposal.lanes).toEqual({
			lestrade: ["triage"],
			watson: ["ready", "development"],
			holmes: ["review"],
		});
	});

	it("refuses Apps on a user-owned board", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute("User", [], [{ repos: ["solo/app"] }], "solo"),
			},
		});

		const result = await call("propose_settings", {
			owner: "solo",
			project: 3,
			identities: "apps",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"solo is a user account, and an App cannot reach a user-owned board, so its settings use token identities",
		);
	});

	it("refuses App ids with token identities", async () => {
		orgBoard();

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
			identities: "tokens",
			review_app_id: 1003,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"build_app_id and review_app_id apply only to App identities",
		);
	});

	it("refuses an empty board with no repositories given, and takes them as an input", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute("Organization", null, [{ repos: [] }]),
			},
		});

		const refused = await call("propose_settings", {
			owner: "acme",
			project: 4,
		});
		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				repos: ["acme/api"],
			})
		).json();

		expect(refused.isError).toBe(true);
		expect(refused.text).toBe(
			"the board acme#4 holds no issue or pull request of acme, so no repository was found. Pass repos: the repositories of acme that this board serves.",
		);
		expect(proposal.status_field).toBe("missing");
		expect(proposal.proposal.boards[0].repos).toEqual(["acme/api"]);
		expect(
			proposal.states.every(({ on_board }: { on_board: boolean }) => !on_board),
		).toBe(true);
		expect(proposal.notes).toContain(
			"The board has no Status field. After the settings are merged, setup_board creates it with every column.",
		);
		expect(proposal.notes).toContain(
			'The board has no column for triage, backlog, ready, development, review, approved, escalated, done, so the proposal names "Triage", "Backlog", "Ready", "In progress", "In review", "Approved", "Escalated", "Done". After the settings are merged, setup_board adds them.',
		);
	});

	it("reads at most 50 pages and says when the board has more items than it read", async () => {
		const { calls } = orgBoard(
			Array.from({ length: 60 }, (_, index) => ({
				repos: ["acme/api"],
				next: String(index + 1),
			})),
		);

		const proposal = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(proposal.all_items_read).toBe(false);
		expect(proposal.notes).toContain(
			"The board has more items than were read, so the repository list may be incomplete. Pass any missing repository in repos.",
		);
		const surveys = calls.filter((entry) => entry.operation === "SurveyBoard");
		expect(surveys).toHaveLength(50);
		expect(surveys.map((entry) => entry.variables?.after)).toEqual([
			null,
			...Array.from({ length: 49 }, (_, index) => String(index + 1)),
		]);
	});

	it("notes a Status field that is not a single select, and a page with no cursor", async () => {
		fake({
			graphql: {
				SurveyBoard: {
					status: 200,
					body: {
						data: {
							repositoryOwner: {
								__typename: "Organization",
								login: "acme",
								projectV2: {
									field: { __typename: "ProjectV2Field" },
									items: {
										pageInfo: { hasNextPage: true, endCursor: null },
										nodes: [
											{
												content: { repository: { nameWithOwner: "acme/api" } },
											},
										],
									},
								},
							},
						},
					},
				},
			},
		});

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				repos: ["ACME/API", "acme/web"],
			})
		).json();

		expect(proposal.status_field).toBe("not_single_select");
		expect(proposal.columns).toEqual([]);
		expect(proposal.all_items_read).toBe(false);
		expect(proposal.proposal.boards[0].repos).toEqual(["acme/api", "acme/web"]);
		expect(proposal.notes).toContain(
			"The board's Status field is not a single select. check_setup reports it, and a person must fix it on the board.",
		);
	});

	it("refuses a board the login cannot read", async () => {
		fake({
			graphql: {
				SurveyBoard: {
					status: 200,
					body: {
						data: {
							repositoryOwner: {
								__typename: "Organization",
								login: "acme",
								projectV2: null,
							},
						},
					},
				},
			},
		});

		const result = await call("propose_settings", {
			owner: "acme",
			project: 9,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub finds no project acme#9 that the setup login can read",
		);
	});

	it("checks an edited proposal with the loader, and reads only the owner's settings file, which is missing", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted);
		edited.boards[0].statuses.review = "Code review";

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.proposal).toEqual(edited);
		expect(parseSettings(result.file).boards[0]?.statuses.review).toBe(
			"Code review",
		);
		expect(result).not.toHaveProperty("existing_file_changes");
		expect(result).not.toHaveProperty("existing_file_problem");
		expect(calls.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
			"GET /repos/acme/.github/contents/.workbench-board.yml",
		]);
	});

	it("shows a lane an edited proposal names, beside the lanes its transitions give", async () => {
		fake();
		const edited = structuredClone(accepted);
		Object.assign(edited.roles.watson, { lane: ["development"] });

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.lanes).toEqual({
			lestrade: ["triage"],
			watson: ["development"],
			holmes: ["review"],
		});
		expect(parseSettings(result.file).roles.watson?.lane).toEqual([
			"development",
		]);
	});

	it("shows the fields map an edited proposal names", async () => {
		fake();
		const edited = structuredClone(accepted);
		Object.assign(edited.boards[0], {
			fields: { priority: "WSJF", job_size: "Size" },
		});

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.fields).toEqual({
			"acme#4": { priority: "WSJF", job_size: "Size" },
		});
		expect(parseSettings(result.file).boards[0]?.fields).toEqual({
			priority: "WSJF",
			job_size: "Size",
		});
	});

	it("refuses an invalid edited proposal with the loader's messages", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted);
		edited.roles.watson.transitions[0] = { from: "backlog", to: "shipping" };

		const result = await call("propose_settings", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml is not valid settings:\n- roles.watson.transitions[0].to: no board maps this state",
		);
		expect(calls).toEqual([]);
	});

	it("refuses an edited proposal for another owner's board or repository", async () => {
		fake();
		const edited = structuredClone(accepted);
		edited.boards[0].repos = ["acme/api", "other/lib"];

		const result = await call("propose_settings", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml is not valid settings:\n- boards[0].repos[1]: the repository must belong to acme, whose .github repository holds this file",
		);
	});

	it("refuses an edited proposal that holds a secret, without repeating it", async () => {
		fake();
		const edited = structuredClone(accepted);
		edited.flare = { [adminToken]: "acme/api" };

		const result = await call("propose_settings", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toContain("holds what looks like a GitHub token");
		expectNoSecret(result.text);
	});

	it("checks an edited proposal whose App id is still an input, and offers no file", async () => {
		fake();
		const edited = structuredClone(accepted) as Record<string, unknown> & {
			identities: Record<string, { appId: unknown }>;
		};
		const reviewApp = edited.identities["review-app"];
		if (reviewApp !== undefined) reviewApp.appId = null;

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.inputs_needed).toEqual(["identities.review-app.appId"]);
		expect(result.file).toBeNull();
	});

	it("refuses an edited proposal beside board inputs", async () => {
		const { calls } = fake();

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"pass either a proposal to check, or the board inputs to build one, not both",
		);
		expect(calls).toEqual([]);
	});

	it("refuses a call with neither a project nor a proposal", async () => {
		const { calls } = fake();

		const result = await call("propose_settings", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"pass the board's project number, the project numbers of several boards, or a proposal to check",
		);
		expect(calls).toEqual([]);
	});

	it("acts as the gh login it is given", async () => {
		const { calls } = orgBoard();

		await call("propose_settings", {
			owner: "acme",
			project: 4,
			login: "admin-two",
		});

		expect(calls.map((entry) => entry.auth)).toEqual([
			otherAdminToken,
			otherAdminToken,
			otherAdminToken,
		]);
	});
});

const acceptedBoard = {
	owner: "acme",
	ownerType: "organization",
	project: 4,
	repos: ["acme/api"],
	statuses: {
		triage: "Inbox",
		backlog: "Ready",
		development: "In progress",
		review: "In review",
		done: "Done",
	} as Record<string, string>,
};

const accepted = {
	boards: [acceptedBoard] as [typeof acceptedBoard],
	identities: {
		"build-app": {
			mode: "app",
			appId: 1002,
			privateKey: {
				keychain: { service: "workbench-board", account: "build-app" },
				env: "BUILD_APP_KEY",
			},
		},
		"review-app": {
			mode: "app",
			appId: 1003,
			privateKey: {
				keychain: { service: "workbench-board", account: "review-app" },
				env: "REVIEW_APP_KEY",
			},
		},
	},
	roles: {
		lestrade: {
			kind: "triage",
			identity: "build-app",
			transitions: [{ from: "triage", to: "backlog" }],
		},
		watson: {
			kind: "build",
			identity: "build-app",
			transitions: [
				{ from: "backlog", to: "development" },
				{ from: "development", to: "review" },
			],
		},
		holmes: {
			kind: "review",
			identity: "review-app",
			transitions: [
				{ from: "review", to: "done" },
				{ from: "review", to: "development" },
			],
		},
	},
	claims: {
		byField: "Claimed by",
		atField: "Claimed at",
		staleAfterMinutes: 240,
	},
	flare: {} as Record<string, string>,
};

describe("propose_settings for an owner that already has a settings file", () => {
	const settingsPath = "/repos/acme/.github/contents/.workbench-board.yml";

	function merged(
		file: object,
		survey = surveyRoute("Organization", orgColumns, [{ repos: ["acme/api"] }]),
	) {
		return fake({
			graphql: { SurveyBoard: survey },
			rest: {
				[`GET ${settingsPath}`]: {
					status: 200,
					body: {
						type: "file",
						encoding: "base64",
						content: Buffer.from(stringify(file)).toString("base64"),
					},
				},
			},
		});
	}

	const withIdentities = (
		identities: Record<string, object>,
		build: string,
		review: string,
	) => ({
		...accepted,
		identities,
		roles: {
			lestrade: { ...accepted.roles.lestrade, identity: build },
			watson: { ...accepted.roles.watson, identity: build },
			holmes: { ...accepted.roles.holmes, identity: review },
		},
	});

	const keptNote =
		"The App identities build-app, review-app were kept from the existing settings file of acme, with their App ids, Keychain entries and environment names. Nothing else was taken from that file.";

	it("keeps the App ids, Keychain accounts and environment names of the merged file", async () => {
		const { calls } = merged(accepted);

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
			build_app_id: 1002,
		});

		expect(result.isError).toBe(false);
		const answer = result.json();
		expect(answer.proposal.identities).toEqual(accepted.identities);
		expect(answer.proposal.roles.watson.identity).toBe("build-app");
		expect(answer.proposal.roles.holmes.identity).toBe("review-app");
		expect(answer.inputs_needed).toEqual([]);
		expect(parse(answer.file).identities).toEqual(accepted.identities);
		expect(answer.notes).toContain(keptNote);
		const read = calls.find((entry) => entry.path === settingsPath);
		expect(read).toMatchObject({ method: "GET", search: "", auth: adminToken });
	});

	const richBoard = (project: number, repos: string[]) => ({
		...acceptedBoard,
		project,
		repos,
	});

	const rich = {
		...accepted,
		boards: [
			{
				...richBoard(4, ["acme/api", "acme/web"]),
				fields: { priority: "WSJF" },
			},
			richBoard(7, ["acme/docs"]),
		],
		roles: {
			...accepted.roles,
			watson: { ...accepted.roles.watson, lane: ["development"] },
		},
		claims: { byField: "Owner", atField: "Claimed at", staleAfterMinutes: 60 },
		flare: { api: "acme/api" },
	};

	it("names what a proposal for some of the boards drops or changes in the merged file", async () => {
		merged(rich);

		const answer = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(answer.existing_file_changes).toEqual([
			"This proposal no longer serves acme/web, which the board acme#4 serves in the existing settings file.",
			'The board acme#4 maps approved to nothing in the existing settings file and to "Approved" in this proposal.',
			'The board acme#4 maps backlog to "Ready" in the existing settings file and to "Backlog" in this proposal.',
			'The board acme#4 maps development to "In progress" in the existing settings file and to "In Progress" in this proposal.',
			'The board acme#4 maps escalated to nothing in the existing settings file and to "Blocked" in this proposal.',
			'The board acme#4 maps ready to nothing in the existing settings file and to "Ready" in this proposal.',
			"The existing settings file has the board acme#7 serve acme/docs, and this proposal leaves the board out. To keep it, pass 7 in projects with the other boards, or add the board to the proposal.",
			"The role holmes has the transitions review to done, review to development in the existing settings file and review to approved, review to development, review to escalated in this proposal.",
			"The role lestrade has the transitions triage to backlog in the existing settings file and triage to backlog, triage to escalated in this proposal.",
			"The role watson has the lane development in the existing settings file and ready, development in this proposal.",
			"The role watson has the transitions backlog to development, development to review in the existing settings file and ready to development, development to review, development to triage, approved to review, ready to escalated, development to escalated, review to escalated, approved to escalated in this proposal.",
			'The claims setting byField is "Owner" in the existing settings file and "Claimed by" in this proposal.',
			"The claims setting staleAfterMinutes is 60 in the existing settings file and 240 in this proposal.",
			'The Flare map sends "api" to "acme/api" in the existing settings file and to nothing in this proposal.',
		]);
		expect(answer.proposal.boards[0].fields).toEqual({ priority: "WSJF" });
		expect(answer.notes).toEqual(
			expect.arrayContaining([
				"The board's fields map was kept from the existing settings file of acme, so scoring goes on with the same fields.",
				"The App identities build-app, review-app were kept from the existing settings file of acme, with their App ids, Keychain entries and environment names. Apart from the fields maps that the board notes name, nothing else was taken from that file.",
			]),
		);
		expect(answer.notes).not.toContain(keptNote);
	});

	it("names what a proposal with token identities drops or changes in the merged file", async () => {
		merged(rich);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(answer.existing_file_changes).toEqual([
			"This proposal no longer serves acme/web, which the board acme#4 serves in the existing settings file.",
			'The board acme#4 maps approved to nothing in the existing settings file and to "Approved" in this proposal.',
			'The board acme#4 maps backlog to "Ready" in the existing settings file and to "Backlog" in this proposal.',
			'The board acme#4 maps development to "In progress" in the existing settings file and to "In Progress" in this proposal.',
			'The board acme#4 maps escalated to nothing in the existing settings file and to "Blocked" in this proposal.',
			'The board acme#4 maps ready to nothing in the existing settings file and to "Ready" in this proposal.',
			"The existing settings file has the board acme#7 serve acme/docs, and this proposal leaves the board out. To keep it, pass 7 in projects with the other boards, or add the board to the proposal.",
			"This proposal drops the identity build-app of the existing settings file.",
			"This proposal drops the identity review-app of the existing settings file.",
			'The role holmes has the identity "review-app" in the existing settings file and "review-token" in this proposal.',
			"The role holmes has the transitions review to done, review to development in the existing settings file and review to approved, review to development, review to escalated in this proposal.",
			'The role lestrade has the identity "build-app" in the existing settings file and "build-token" in this proposal.',
			"The role lestrade has the transitions triage to backlog in the existing settings file and triage to backlog, triage to escalated in this proposal.",
			'The role watson has the identity "build-app" in the existing settings file and "build-token" in this proposal.',
			"The role watson has the lane development in the existing settings file and ready, development in this proposal.",
			"The role watson has the transitions backlog to development, development to review in the existing settings file and ready to development, development to review, development to triage, approved to review, ready to escalated, development to escalated, review to escalated, approved to escalated in this proposal.",
			'The claims setting byField is "Owner" in the existing settings file and "Claimed by" in this proposal.',
			"The claims setting staleAfterMinutes is 60 in the existing settings file and 240 in this proposal.",
			'The Flare map sends "api" to "acme/api" in the existing settings file and to nothing in this proposal.',
		]);
	});

	it("names what the merged file loses while a shared repository still has no board", async () => {
		merged(
			{
				...rich,
				boards: [
					richBoard(8, ["acme/web"]),
					richBoard(10, ["acme/data"]),
					richBoard(3, ["acme/docs"]),
				],
				flare: { docs: "acme/docs" },
			},
			boardsRoute(crossBoards),
		);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				projects: [8, 10],
				...appIds,
			})
		).json();

		expect(answer.proposal).toBeNull();
		expect(answer.inputs_needed).toEqual([
			"repo_boards.acme/importer",
			"repo_boards.acme/web",
		]);
		expect(answer.existing_file_changes).toEqual([
			'The board acme#8 maps approved to nothing in the existing settings file and to "Approved" in this proposal.',
			'The board acme#8 maps backlog to "Ready" in the existing settings file and to "Backlog" in this proposal.',
			'The board acme#8 maps development to "In progress" in the existing settings file and to "In Progress" in this proposal.',
			'The board acme#8 maps escalated to nothing in the existing settings file and to "Blocked" in this proposal.',
			'The board acme#8 maps ready to nothing in the existing settings file and to "Ready" in this proposal.',
			'The board acme#10 maps approved to nothing in the existing settings file and to "Approved" in this proposal.',
			'The board acme#10 maps backlog to "Ready" in the existing settings file and to "Backlog" in this proposal.',
			'The board acme#10 maps development to "In progress" in the existing settings file and to "In Progress" in this proposal.',
			'The board acme#10 maps escalated to nothing in the existing settings file and to "Blocked" in this proposal.',
			'The board acme#10 maps ready to nothing in the existing settings file and to "Ready" in this proposal.',
			"The existing settings file has the board acme#3 serve acme/docs, and this proposal leaves the board out. To keep it, pass 3 in projects with the other boards, or add the board to the proposal.",
			"The role holmes has the transitions review to done, review to development in the existing settings file and review to approved, review to development, review to escalated in this proposal.",
			"The role lestrade has the transitions triage to backlog in the existing settings file and triage to backlog, triage to escalated in this proposal.",
			"The role watson has the lane development in the existing settings file and ready, development in this proposal.",
			"The role watson has the transitions backlog to development, development to review in the existing settings file and ready to development, development to review, development to triage, approved to review, ready to escalated, development to escalated, review to escalated, approved to escalated in this proposal.",
			'The claims setting byField is "Owner" in the existing settings file and "Claimed by" in this proposal.',
			"The claims setting staleAfterMinutes is 60 in the existing settings file and 240 in this proposal.",
			'The Flare map sends "docs" to "acme/docs" in the existing settings file and to nothing in this proposal.',
		]);
	});

	it("says nothing of changes when the proposal reproduces the merged file in full", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute("Organization", orgColumns, [
					{ repos: ["acme/api"] },
				]),
			},
		});
		const first = (
			await call("propose_settings", { owner: "acme", project: 4, ...appIds })
		).json();
		merged(first.proposal);

		const again = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(first).not.toHaveProperty("existing_file_changes");
		expect(again).not.toHaveProperty("existing_file_changes");
		expect(again.proposal).toEqual(first.proposal);
		expect(again.file).toBe(first.file);
		expect(again.notes).toContain(keptNote);
	});

	it("names what a checked edited proposal drops from the merged file", async () => {
		const both = {
			...accepted,
			boards: [richBoard(4, ["acme/api", "acme/web"])],
			flare: { api: "acme/api", web: "acme/web" },
		};
		merged(both);

		const result = (
			await call("propose_settings", {
				owner: "acme",
				proposal: { ...both, flare: { api: "acme/api" } },
			})
		).json();

		expect(result.existing_file_changes).toEqual([
			'The Flare map sends "web" to "acme/web" in the existing settings file and to nothing in this proposal.',
		]);
		expect(result.file).not.toBeNull();
	});

	it("says nothing of changes when a checked edited proposal matches the merged file", async () => {
		merged(accepted);

		const result = (
			await call("propose_settings", { owner: "acme", proposal: accepted })
		).json();

		expect(result).not.toHaveProperty("existing_file_changes");
		expect(result).not.toHaveProperty("existing_file_problem");
	});

	it.each([
		[
			"is not valid",
			{
				status: 200,
				body: {
					type: "file",
					encoding: "base64",
					content: Buffer.from("boards: []\n").toString("base64"),
				},
			},
			"This proposal was not compared with the existing settings file of acme, because acme/.github/.workbench-board.yml is not valid settings:",
		],
		[
			"cannot be read",
			{ status: 502, body: { message: "Bad Gateway" } },
			"This proposal was not compared with the existing settings file of acme, because GET /repos/acme/.github/contents/.workbench-board.yml failed with 502: Bad Gateway",
		],
	])(
		"still checks an edited proposal when the existing file %s, and says why it was not compared",
		async (_, reply, problem) => {
			fake({ rest: { [`GET ${settingsPath}`]: reply } });

			const result = await call("propose_settings", {
				owner: "acme",
				proposal: accepted,
			});

			expect(result.isError).toBe(false);
			const answer = result.json();
			expect(answer.existing_file_problem.startsWith(problem)).toBe(true);
			expect(answer).not.toHaveProperty("existing_file_changes");
			expect(parseSettings(answer.file).identities).toEqual(
				accepted.identities,
			);
		},
	);

	it("still checks an edited proposal when the login's token is not available, and names neither the login nor its source", async () => {
		const { calls } = merged(accepted);

		const result = await call("propose_settings", {
			owner: "acme",
			proposal: accepted,
			login: "nobody-here",
		});

		expect(result.isError).toBe(false);
		const answer = result.json();
		expect(answer.existing_file_problem).toBe(
			"This proposal was not compared with the existing settings file of acme, because the credentials of the setup login are not available",
		);
		expect(answer).not.toHaveProperty("existing_file_changes");
		expect(parseSettings(answer.file).identities).toEqual(accepted.identities);
		expect(result.text).not.toContain("nobody-here");
		expect(calls).toEqual([]);
	});

	it("keeps App identities under the names the merged file's build and review roles use", async () => {
		const renamed = withIdentities(
			{
				"team-build": accepted.identities["build-app"],
				"team-review": accepted.identities["review-app"],
			},
			"team-build",
			"team-review",
		);
		merged(renamed);

		const answer = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(answer.proposal.identities).toEqual(renamed.identities);
		expect(answer.proposal.roles.lestrade.identity).toBe("team-build");
		expect(answer.proposal.roles.watson.identity).toBe("team-build");
		expect(answer.proposal.roles.holmes.identity).toBe("team-review");
		expect(answer.notes).toContain(
			"The App identities team-build, team-review were kept from the existing settings file of acme, with their App ids, Keychain entries and environment names. Nothing else was taken from that file.",
		);
	});

	it.each([
		[
			{ build_app_id: 2002 },
			"build_app_id 2002 differs from the App id 1002 that the existing settings file of acme gives build-app, whose Keychain entry and environment variable hold that App's key. Leave out build_app_id to keep the existing App, or edit build-app in the proposal and pass it back to check it.",
		],
		[
			{ build_app_id: 1002, review_app_id: 2003 },
			"review_app_id 2003 differs from the App id 1003 that the existing settings file of acme gives review-app, whose Keychain entry and environment variable hold that App's key. Leave out review_app_id to keep the existing App, or edit review-app in the proposal and pass it back to check it.",
		],
	])(
		"refuses App ids %j that differ from the merged file's",
		async (ids, message) => {
			merged(accepted);

			const result = await call("propose_settings", {
				owner: "acme",
				project: 4,
				...ids,
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(message);
		},
	);

	it("refuses to keep an identity that a new App of the same name would replace", async () => {
		const lopsided = {
			...accepted,
			identities: { "review-app": accepted.identities["review-app"] },
			roles: { watson: { ...accepted.roles.watson, identity: "review-app" } },
		};
		merged(lopsided);

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the existing settings file of acme gives review-app to only one of the build and review roles, so a new proposal cannot keep it beside a new App of that name. Edit the proposal and pass it back to check it.",
		);
	});

	it("proposes new entries when the merged file has only token identities", async () => {
		const tokens = withIdentities(
			{
				"build-token": { mode: "token", env: "BUILD_TOKEN" },
				"review-token": { mode: "token", env: "REVIEW_TOKEN" },
			},
			"build-token",
			"review-token",
		);
		merged(tokens);

		const answer = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(answer.proposal.identities["build-app"].privateKey.keychain).toEqual(
			{ service: "workbench-board", account: "acme/build-app" },
		);
		expect(
			answer.notes.filter((note: string) => note.includes("were kept")),
		).toEqual([]);
	});
});

interface Listed {
	number: number;
	title: string;
	closed?: boolean;
}

function listRoute(
	pages: Listed[][],
	typename: "Organization" | "User" = "Organization",
	login = "acme",
): Route {
	return (entry) => {
		const index =
			entry.variables?.after === null ? 0 : Number(entry.variables?.after);
		const page = pages[index] ?? [];
		const more = index + 1 < pages.length;
		return {
			status: 200,
			body: {
				data: {
					repositoryOwner: {
						__typename: typename,
						login,
						projectsV2: {
							pageInfo: {
								hasNextPage: more,
								endCursor: more ? String(index + 1) : null,
							},
							nodes: page.map((board) => ({
								number: board.number,
								title: board.title,
								closed: board.closed === true,
							})),
						},
					},
				},
			},
		};
	};
}

describe("list_boards", () => {
	it("lists an organization's open boards with number and title, and leaves the closed ones out", async () => {
		const { calls } = fake({
			graphql: {
				ListBoards: listRoute([
					[
						{ number: 1, title: "Cross Bible" },
						{ number: 2, title: "Old plan", closed: true },
					],
					[
						{ number: 7, title: "Text Pipeline" },
						{ number: 9, title: "Archive", closed: true },
						{ number: 10, title: "Delivery" },
					],
				]),
			},
		});

		const result = await call("list_boards", { owner: "acme" });

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			owner: "acme",
			owner_type: "organization",
			boards: [
				{ number: 1, title: "Cross Bible" },
				{ number: 7, title: "Text Pipeline" },
				{ number: 10, title: "Delivery" },
			],
			all_boards_read: true,
			message:
				"acme has 3 open boards that the setup login can read. 2 closed boards are not offered.",
			next: "Show the person these boards and ask which ones the team works, one or more. Pass the numbers they pick to propose_settings in projects.",
		});
		expect(
			calls.map(({ operation, variables, auth }) => ({
				operation,
				variables,
				auth,
			})),
		).toEqual([
			{
				operation: "ListBoards",
				variables: { owner: "acme", after: null },
				auth: adminToken,
			},
			{
				operation: "ListBoards",
				variables: { owner: "acme", after: "1" },
				auth: adminToken,
			},
		]);
		expect(calls[0]?.query).toContain(
			"projectsV2(first: 100, after: $after, orderBy: { field: NUMBER, direction: ASC })",
		);
	});

	it("lists a user account's open boards", async () => {
		fake({
			graphql: {
				ListBoards: listRoute(
					[[{ number: 3, title: "Side project" }]],
					"User",
					"solo",
				),
			},
		});

		const result = (await call("list_boards", { owner: "solo" })).json();

		expect(result.owner_type).toBe("user");
		expect(result.boards).toEqual([{ number: 3, title: "Side project" }]);
		expect(result.message).toBe(
			"solo has 1 open board that the setup login can read.",
		);
	});

	it("says when the owner has no open board, naming the closed ones", async () => {
		fake({
			graphql: {
				ListBoards: listRoute([[{ number: 2, title: "Old", closed: true }]]),
			},
		});

		const result = await call("list_boards", { owner: "acme" });

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			boards: [],
			message:
				"acme has no open board that the setup login can read. 1 closed board is not offered.",
			next: "Tell the person that no open board was found. A person creates a board on GitHub, then lists the boards again.",
		});
	});

	it("says when the owner has no board at all", async () => {
		fake({ graphql: { ListBoards: listRoute([[]]) } });

		const result = (await call("list_boards", { owner: "acme" })).json();

		expect(result.boards).toEqual([]);
		expect(result.message).toBe(
			"acme has no open board that the setup login can read.",
		);
	});

	it.each([
		[
			"no owner in the answer",
			{ status: 200, body: { data: { repositoryOwner: null } } },
		],
		[
			"a NOT_FOUND error",
			{
				status: 200,
				body: {
					data: null,
					errors: [{ type: "NOT_FOUND", message: "Could not resolve" }],
				},
			},
		],
	])(
		"says the boards cannot be read when GitHub finds no owner, with %s",
		async (_label, reply) => {
			fake({ graphql: { ListBoards: reply } });

			const result = await call("list_boards", { owner: "ghost" });

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"the boards of ghost cannot be read: GitHub finds no owner ghost that the setup login can read",
			);
		},
	);

	it("says the boards cannot be read when GitHub refuses the read, with GitHub's reason", async () => {
		fake({
			graphql: {
				ListBoards: {
					status: 200,
					body: {
						data: null,
						errors: [
							{
								type: "INSUFFICIENT_SCOPES",
								message: "Your token has not been granted the required scopes",
							},
						],
					},
				},
			},
		});

		const result = await call("list_boards", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the boards of acme cannot be read: GraphQL request failed: Your token has not been granted the required scopes",
		);
		expectNoSecret(result.text);
	});

	it("reads at most 10 pages and says when the owner has more boards", async () => {
		const { calls } = fake({
			graphql: {
				ListBoards: listRoute(
					Array.from({ length: 12 }, (_, index) => [
						{ number: index + 1, title: `Board ${index + 1}` },
					]),
				),
			},
		});

		const result = (await call("list_boards", { owner: "acme" })).json();

		expect(calls).toHaveLength(10);
		expect(result.boards).toHaveLength(10);
		expect(result.all_boards_read).toBe(false);
		expect(result.message).toBe(
			"acme has 10 open boards that the setup login can read. The owner has more boards than were read.",
		);
	});

	it("keeps the credential problem out of the answer when the gh login has no token", async () => {
		const { calls } = fake({ graphql: { ListBoards: listRoute([[]]) } });

		const result = await call("list_boards", {
			owner: "acme",
			login: "nobody-here",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the credentials of the setup login are not available",
		);
		expect(result.text).not.toContain("nobody-here");
		expect(calls).toEqual([]);
	});

	it("says no open board was found among the boards read when the page limit stops the read", async () => {
		fake({
			graphql: {
				ListBoards: listRoute(
					Array.from({ length: 12 }, (_, index) => [
						{ number: index + 1, title: `Old ${index + 1}`, closed: true },
					]),
				),
			},
		});

		const result = await call("list_boards", { owner: "acme" });

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			boards: [],
			all_boards_read: false,
			message:
				"No open board of acme was found among the boards read. 10 closed boards are not offered. The owner has more boards than were read.",
			next: "Tell the person that the owner has more boards than were read, and that none of the boards read is open.",
		});
		expect(result.text).not.toContain("creates a board");
	});

	it("stops at a page with no cursor, and skips a null board", async () => {
		const { calls } = fake({
			graphql: {
				ListBoards: {
					status: 200,
					body: {
						data: {
							repositoryOwner: {
								__typename: "Organization",
								login: "acme",
								projectsV2: {
									pageInfo: { hasNextPage: true, endCursor: null },
									nodes: [null, { number: 4, title: "Main", closed: false }],
								},
							},
						},
					},
				},
			},
		});

		const result = (await call("list_boards", { owner: "acme" })).json();

		expect(calls).toHaveLength(1);
		expect(result.boards).toEqual([{ number: 4, title: "Main" }]);
		expect(result.all_boards_read).toBe(false);
		expect(result.message).toBe(
			"acme has 1 open board that the setup login can read. The owner has more boards than were read.",
		);
	});

	it("acts as the gh login it is given", async () => {
		const { calls } = fake({ graphql: { ListBoards: listRoute([[]]) } });

		await call("list_boards", { owner: "acme", login: "admin-two" });

		expect(calls.map((entry) => entry.auth)).toEqual([otherAdminToken]);
	});
});

function boardsRoute(
	boards: Record<number, Page[]>,
	options: {
		columns?: Record<number, string[]>;
		typename?: "Organization" | "User";
		login?: string;
	} = {},
): Route {
	return (entry) => {
		const number = Number(entry.variables?.number);
		return surveyRoute(
			options.typename ?? "Organization",
			options.columns?.[number] ?? orgColumns,
			boards[number] ?? [{ repos: [] }],
			options.login,
		)(entry);
	};
}

const crossBoards = {
	3: [{ repos: ["acme/docs", "acme/site"] }],
	1: [{ repos: ["acme/web", "acme/importer", "acme/data", "other/lib"] }],
	7: [{ repos: ["acme/pipeline"] }],
	8: [{ repos: ["acme/web", "acme/importer"] }],
	10: [{ repos: ["acme/web", "acme/importer", "acme/data"] }],
	12: [{ repos: [] }],
};

function crossOwner() {
	return fake({ graphql: { SurveyBoard: boardsRoute(crossBoards) } });
}

const appIds = { build_app_id: 1002, review_app_id: 1003 };

describe("propose_settings for several boards", () => {
	it("covers each chosen board, and the loader accepts the file", async () => {
		const { calls } = crossOwner();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [1, 7],
			...appIds,
		});

		expect(result.isError).toBe(false);
		const proposal = result.json();
		expect(
			calls
				.filter((entry) => entry.operation === "SurveyBoard")
				.map((entry) => entry.variables?.number),
		).toEqual([1, 7]);
		expect(proposal.shared_repos).toEqual([]);
		expect(proposal.inputs_needed).toEqual([]);
		expect(
			proposal.proposal.boards.map(
				(board: { project: number; repos: string[] }) => ({
					project: board.project,
					repos: board.repos,
				}),
			),
		).toEqual([
			{ project: 1, repos: ["acme/data", "acme/importer", "acme/web"] },
			{ project: 7, repos: ["acme/pipeline"] },
		]);
		expect(proposal.boards).toHaveLength(2);
		expect(proposal.boards[0]).toMatchObject({
			project: 1,
			status_field: "single_select",
			unmapped_columns: ["Someday"],
			repos_on_board: ["acme/data", "acme/importer", "acme/web"],
			other_owner_repos: ["other/lib"],
			repos: ["acme/data", "acme/importer", "acme/web"],
		});
		expect(proposal.boards[0].notes).toContain(
			"Items from other/lib are on the board. A settings file governs only its own owner, so they are left out.",
		);
		expect(proposal.boards[1].notes).not.toContain(
			"Items from other/lib are on the board. A settings file governs only its own owner, so they are left out.",
		);
		expect(proposal.notes).toEqual([
			"Two Apps are proposed, because GitHub refuses a review by the pull request's author.",
		]);
		expect(proposal.fields).toEqual({
			"acme#1": { priority: "Priority" },
			"acme#7": { priority: "Priority" },
		});
		expect(parse(proposal.file)).toEqual(proposal.proposal);
		expect(
			parseSettings(proposal.file).boards.map((board) => board.project),
		).toEqual([1, 7]);
	});

	it("takes one board in projects", async () => {
		crossOwner();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				projects: [7],
				...appIds,
			})
		).json();

		expect(
			proposal.boards.map((board: { project: number }) => board.project),
		).toEqual([7]);
		expect(parseSettings(proposal.file).boards[0]?.repos).toEqual([
			"acme/pipeline",
		]);
	});

	it("names each shared repository and the boards that hold it, and offers no proposal or file", async () => {
		crossOwner();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [1, 10],
			...appIds,
		});

		expect(result.isError).toBe(false);
		const answer = result.json();
		expect(answer.shared_repos).toEqual([
			{ repo: "acme/data", boards: [1, 10], served_by: null },
			{ repo: "acme/importer", boards: [1, 10], served_by: null },
			{ repo: "acme/web", boards: [1, 10], served_by: null },
		]);
		expect(answer.inputs_needed).toEqual([
			"repo_boards.acme/data",
			"repo_boards.acme/importer",
			"repo_boards.acme/web",
		]);
		expect(answer.proposal).toBeNull();
		expect(answer.file).toBeNull();
		expect(answer.next).toBe(
			"Show the person each repository in shared_repos and the boards that hold it. One board serves each repository, so ask the person which board serves each one. Then call propose_settings again with the same projects and their answers in repo_boards.",
		);
		expect(
			answer.boards.map((board: { project: number }) => board.project),
		).toEqual([1, 10]);
	});

	it("still offers no file while one shared repository is not placed", async () => {
		crossOwner();

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				projects: [1, 10],
				repo_boards: { "acme/web": 10, "acme/data": 1 },
				...appIds,
			})
		).json();

		expect(answer.shared_repos).toEqual([
			{ repo: "acme/data", boards: [1, 10], served_by: 1 },
			{ repo: "acme/importer", boards: [1, 10], served_by: null },
			{ repo: "acme/web", boards: [1, 10], served_by: 10 },
		]);
		expect(answer.inputs_needed).toEqual(["repo_boards.acme/importer"]);
		expect(answer.proposal).toBeNull();
		expect(answer.file).toBeNull();
	});

	it("offers a file the loader accepts once each shared repository is placed, in any case", async () => {
		crossOwner();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				projects: [1, 10],
				repo_boards: { "ACME/Web": 1, "acme/importer": 10, "acme/data": 1 },
				...appIds,
			})
		).json();

		expect(proposal.shared_repos).toEqual([
			{ repo: "acme/data", boards: [1, 10], served_by: 1 },
			{ repo: "acme/importer", boards: [1, 10], served_by: 10 },
			{ repo: "acme/web", boards: [1, 10], served_by: 1 },
		]);
		expect(proposal.inputs_needed).toEqual([]);
		expect(
			proposal.boards.map((board: { repos: string[] }) => board.repos),
		).toEqual([["acme/data", "acme/web"], ["acme/importer"]]);
		expect(
			parseSettings(proposal.file).boards.map((board) => board.repos),
		).toEqual([["acme/data", "acme/web"], ["acme/importer"]]);
	});

	it("refuses a board that serves no repository once the shared ones are placed elsewhere", async () => {
		crossOwner();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [1, 8],
			repo_boards: { "acme/web": 1, "acme/importer": 1 },
			...appIds,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the board acme#8 serves no repository of acme, because repo_boards places each repository it holds on another board. Place a repository on it in repo_boards, or leave it out of projects.",
		);
	});

	it("refuses a chosen board with no repository, and places one there through repo_boards", async () => {
		crossOwner();

		const refused = await call("propose_settings", {
			owner: "acme",
			projects: [7, 12],
			...appIds,
		});
		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				projects: [7, 12],
				repo_boards: { "acme/new": 12 },
				...appIds,
			})
		).json();

		expect(refused.isError).toBe(true);
		expect(refused.text).toBe(
			"the board acme#12 serves no repository of acme. Place a repository on it in repo_boards, or leave it out of projects.",
		);
		expect(
			parseSettings(proposal.file).boards.map((board) => board.repos),
		).toEqual([["acme/pipeline"], ["acme/new"]]);
	});

	it("points at repo_boards when a chosen board has more items than were read", async () => {
		fake({
			graphql: {
				SurveyBoard: boardsRoute({
					1: [{ repos: ["acme/web"] }],
					7: Array.from({ length: 60 }, (_, index) => ({
						repos: ["acme/pipeline"],
						next: String(index + 1),
					})),
				}),
			},
		});

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				projects: [1, 7],
				...appIds,
			})
		).json();

		expect(proposal.boards[1].all_items_read).toBe(false);
		expect(proposal.boards[1].notes).toContain(
			"The board has more items than were read, so the repository list may be incomplete, and a repository it holds may be shared with another chosen board without being listed in shared_repos. Pass any missing repository in repo_boards.",
		);
		expect(proposal.boards[0].notes).not.toContain(
			"The board has more items than were read, so the repository list may be incomplete, and a repository it holds may be shared with another chosen board without being listed in shared_repos. Pass any missing repository in repo_boards.",
		);
	});

	it("moves a repository that only one chosen board holds onto another chosen board", async () => {
		crossOwner();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				projects: [3, 7],
				repo_boards: { "acme/docs": 7 },
				...appIds,
			})
		).json();

		expect(proposal.shared_repos).toEqual([]);
		expect(
			proposal.boards.map((board: { repos: string[] }) => board.repos),
		).toEqual([["acme/site"], ["acme/docs", "acme/pipeline"]]);
		expect(
			parseSettings(proposal.file).boards.map((board) => board.repos),
		).toEqual([["acme/site"], ["acme/docs", "acme/pipeline"]]);
	});

	it("refuses a move that leaves a board with no repository", async () => {
		crossOwner();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [3, 7],
			repo_boards: { "acme/pipeline": 3 },
			...appIds,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the board acme#7 serves no repository of acme, because repo_boards places each repository it holds on another board. Place a repository on it in repo_boards, or leave it out of projects.",
		);
	});

	it("maps each chosen board's states from its own Status columns", async () => {
		fake({
			graphql: {
				SurveyBoard: boardsRoute(
					{ 1: [{ repos: ["acme/web"] }], 7: [{ repos: ["acme/pipeline"] }] },
					{
						columns: {
							1: orgColumns,
							7: ["Todo", "Doing", "Code review", "Parked", "Shipped"],
						},
					},
				),
			},
		});

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				projects: [1, 7],
				...appIds,
			})
		).json();

		expect(proposal.proposal.boards[0].statuses).toEqual({
			triage: "Inbox",
			backlog: "Backlog",
			ready: "Ready",
			development: "In Progress",
			review: "In review",
			approved: "Approved",
			escalated: "Blocked",
			done: "Done",
		});
		expect(proposal.proposal.boards[1].statuses).toEqual({
			triage: "Triage",
			backlog: "Backlog",
			ready: "Todo",
			development: "Doing",
			review: "Code review",
			approved: "Approved",
			escalated: "Escalated",
			done: "Shipped",
		});
		expect(proposal.boards[0].unmapped_columns).toEqual(["Someday"]);
		expect(proposal.boards[1].unmapped_columns).toEqual(["Parked"]);
		expect(proposal.boards[1].states).toContainEqual({
			state: "development",
			column: "Doing",
			on_board: true,
		});
		expect(proposal.boards[1].states).toContainEqual({
			state: "triage",
			column: "Triage",
			on_board: false,
		});
		expect(parseSettings(proposal.file).boards[1]?.statuses.ready).toBe("Todo");
	});

	it("treats one repository in two letter cases as one shared repository, placed by a lowercase key", async () => {
		fake({
			graphql: {
				SurveyBoard: boardsRoute({
					1: [{ repos: ["acme/Web", "acme/api"] }],
					10: [{ repos: ["acme/web", "acme/data"] }],
				}),
			},
		});

		const shared = (
			await call("propose_settings", {
				owner: "acme",
				projects: [1, 10],
				...appIds,
			})
		).json();
		const placed = (
			await call("propose_settings", {
				owner: "acme",
				projects: [1, 10],
				repo_boards: { "acme/web": 10 },
				...appIds,
			})
		).json();

		expect(shared.shared_repos).toEqual([
			{ repo: "acme/Web", boards: [1, 10], served_by: null },
		]);
		expect(shared.inputs_needed).toEqual(["repo_boards.acme/Web"]);
		expect(placed.shared_repos).toEqual([
			{ repo: "acme/Web", boards: [1, 10], served_by: 10 },
		]);
		expect(
			parseSettings(placed.file).boards.map((board) => board.repos),
		).toEqual([["acme/api"], ["acme/Web", "acme/data"]]);
	});

	it("carries each board's notes while a shared repository has no board, and warns about unread items", async () => {
		fake({
			graphql: {
				SurveyBoard: boardsRoute({
					1: [{ repos: ["acme/web", "other/lib"] }],
					10: Array.from({ length: 60 }, (_, index) => ({
						repos: ["acme/web"],
						next: String(index + 1),
					})),
				}),
			},
		});

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				projects: [1, 10],
				...appIds,
			})
		).json();

		expect(answer.proposal).toBeNull();
		expect(answer.boards[0].notes).toContain(
			"Items from other/lib are on the board. A settings file governs only its own owner, so they are left out.",
		);
		expect(answer.boards[1].all_items_read).toBe(false);
		expect(answer.boards[1].notes).toContain(
			"The board has more items than were read, so the repository list may be incomplete, and a repository it holds may be shared with another chosen board without being listed in shared_repos. Pass any missing repository in repo_boards.",
		);
		expect(answer.boards[0].notes).not.toContain(
			"The board has more items than were read, so the repository list may be incomplete, and a repository it holds may be shared with another chosen board without being listed in shared_repos. Pass any missing repository in repo_boards.",
		);
	});

	it("refuses another owner's repository in repo_boards with the loader's message", async () => {
		crossOwner();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [3, 7],
			repo_boards: { "other/lib": 7 },
			...appIds,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml is not valid settings:\n- boards[1].repos[1]: the repository must belong to acme, whose .github repository holds this file",
		);
	});

	it("proposes token identities for several boards of a user account", async () => {
		fake({
			graphql: {
				SurveyBoard: boardsRoute(
					{ 2: [{ repos: ["solo/app"] }], 5: [{ repos: ["solo/site"] }] },
					{ typename: "User", login: "solo" },
				),
			},
		});

		const proposal = (
			await call("propose_settings", { owner: "solo", projects: [2, 5] })
		).json();

		expect(proposal.owner_type).toBe("user");
		expect(Object.keys(proposal.proposal.identities)).toEqual([
			"build-token",
			"review-token",
		]);
		expect(proposal.notes).toContain(
			"An App cannot reach a user-owned board, so the proposal uses token identities.",
		);
		expect(
			parseSettings(proposal.file).boards.map((board) => [
				board.ownerType,
				board.repos,
			]),
		).toEqual([
			["user", ["solo/app"]],
			["user", ["solo/site"]],
		]);
	});

	it("refuses more than 100 repositories in repo_boards before reading anything", async () => {
		const { calls } = crossOwner();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [1],
			repo_boards: Object.fromEntries(
				Array.from({ length: 101 }, (_, index) => [`acme/repo-${index}`, 1]),
			),
		});

		expect(result.isError).toBe(true);
		expect(result.text).toContain("repo_boards takes at most 100 repositories");
		expect(calls).toEqual([]);
	});

	it("refuses one repository placed on two boards under two spellings", async () => {
		crossOwner();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [1, 10],
			repo_boards: { "acme/web": 1, "ACME/WEB": 10 },
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"repo_boards places acme/web and ACME/WEB on different boards, and they are one repository",
		);
	});

	it.each([
		[
			{ project: 1, projects: [1, 7] },
			"pass project for one board or projects for several, not both",
		],
		[
			{ project: 1, repo_boards: { "acme/web": 1 } },
			"repo_boards applies only with projects",
		],
		[
			{ projects: [1, 7], repos: ["acme/web"] },
			"with projects, place each added repository on a board in repo_boards",
		],
		[{ projects: [1, 7, 1] }, "projects names the board 1 more than once"],
		[
			{ projects: [1, 10], repo_boards: { "acme/web": 8 } },
			"repo_boards places acme/web on the board 8, which is not in projects",
		],
	])("refuses %o before reading anything", async (inputs, message) => {
		const { calls } = crossOwner();

		const result = await call("propose_settings", { owner: "acme", ...inputs });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(message);
		expect(calls).toEqual([]);
	});

	it("refuses projects beside an edited proposal", async () => {
		const { calls } = fake();

		const result = await call("propose_settings", {
			owner: "acme",
			projects: [1],
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"pass either a proposal to check, or the board inputs to build one, not both",
		);
		expect(calls).toEqual([]);
	});
});

const base = "/repos/acme/.github";

interface Remote {
	files: Record<string, { sha: string; text: string }>;
	branches: Record<string, string>;
	pulls: { number: number; html_url: string; head: string }[];
}

const fileReply = (file: { sha: string; text: string }): Reply => ({
	status: 200,
	body: {
		type: "file",
		sha: file.sha,
		encoding: "base64",
		content: Buffer.from(file.text).toString("base64"),
	},
});

function remote(state: Remote, extra: Record<string, Reply | Route> = {}) {
	return fake({
		rest: {
			[`GET ${base}`]: { status: 200, body: { default_branch: "main" } },
			[`GET ${base}/pulls`]: (entry) => {
				const query = new URLSearchParams(entry.search);
				return {
					status: 200,
					body: state.pulls.filter(
						(pull) =>
							query.get("state") === "open" &&
							query.get("head") === `acme:${pull.head}`,
					),
				};
			},
			[`GET ${base}/contents/.workbench-board.yml`]: (entry) => {
				const ref = new URLSearchParams(entry.search).get("ref") ?? "";
				const file = state.files[ref];
				return file === undefined
					? { status: 404, body: { message: "Not Found" } }
					: fileReply(file);
			},
			[`GET ${base}/git/ref/heads/main`]: {
				status: 200,
				body: { object: { sha: "c0ffee" } },
			},
			[`POST ${base}/git/refs`]: (entry) => {
				const ref = String(entry.body?.ref).replace("refs/heads/", "");
				if (ref in state.branches) {
					return {
						status: 422,
						body: { message: "Reference already exists" },
					};
				}
				state.branches[ref] = String(entry.body?.sha);
				const main = state.files.main;
				if (main !== undefined) state.files[ref] = { ...main };
				return { status: 201, body: { ref: entry.body?.ref } };
			},
			[`PUT ${base}/contents/.workbench-board.yml`]: (entry) => {
				const branch = String(entry.body?.branch);
				state.files[branch] = {
					sha: "new-sha",
					text: Buffer.from(String(entry.body?.content), "base64").toString(),
				};
				return { status: 200, body: { content: { sha: "new-sha" } } };
			},
			[`POST ${base}/pulls`]: (entry) => {
				const pull = {
					number: 7,
					html_url: "https://github.com/acme/.github/pull/7",
					head: String(entry.body?.head),
				};
				state.pulls.push(pull);
				return { status: 201, body: pull };
			},
			...extra,
		},
	});
}

const writes = (calls: Call[]) =>
	calls.filter((entry) => entry.method !== "GET");

async function acceptedFile() {
	fake();
	const { file } = (
		await call("propose_settings", { owner: "acme", proposal: accepted })
	).json();
	return file as string;
}

const branchOf = (text: string) =>
	`workbench-board/settings-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;

describe("open_settings_pr", () => {
	it("creates a branch and the file, and opens a pull request as the person's gh login", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = { files: {}, branches: {}, pulls: [] };
		const { calls } = remote(state);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			created: true,
			replaces: false,
			pull_request: {
				number: 7,
				url: "https://github.com/acme/.github/pull/7",
			},
			branch,
			message:
				"opened a pull request that adds .workbench-board.yml to acme/.github",
		});
		expect(
			calls.map(({ method, path, search }) => `${method} ${path}${search}`),
		).toEqual([
			`GET ${base}`,
			`GET ${base}/pulls?state=open&head=acme%3A${encodeURIComponent(branch)}`,
			`GET ${base}/contents/.workbench-board.yml?ref=main`,
			`GET ${base}/git/ref/heads/main`,
			`POST ${base}/git/refs`,
			`GET ${base}/contents/.workbench-board.yml?ref=${encodeURIComponent(branch)}`,
			`PUT ${base}/contents/.workbench-board.yml`,
			`POST ${base}/pulls`,
		]);
		for (const entry of calls) expect(entry.auth).toBe(adminToken);
		const [ref, put, pull] = writes(calls);
		expect(ref?.body).toEqual({ ref: `refs/heads/${branch}`, sha: "c0ffee" });
		expect(put?.body).toEqual({
			message: "Add the workbench-board settings",
			content: Buffer.from(file).toString("base64"),
			branch,
		});
		expect(state.files[branch]?.text).toBe(file);
		expect(state.files.main).toBeUndefined();
		expect(pull?.body).toMatchObject({
			title: "Add the workbench-board settings",
			head: branch,
			base: "main",
		});
		const body = String(pull?.body?.body);
		expect(body).toContain(
			"This pull request adds `.workbench-board.yml`, the settings file that workbench-board reads for the boards and repositories of acme.",
		);
		expect(body).toContain(
			'- The board acme#4 serves acme/api. Its states and Status columns: triage is "Inbox", backlog is "Ready", development is "In progress", review is "In review", done is "Done".',
		);
		expect(body).toContain(
			"- holmes works as review, as the App identity review-app.",
		);
		expect(body).not.toContain("replaces");
		for (const name of ["BUILD_APP_KEY", "REVIEW_APP_KEY", "keychain"]) {
			expect(body).not.toContain(name);
		}
		expectNoSecret(
			result.text + JSON.stringify(calls.map((entry) => entry.body)),
		);
	});

	it("replaces an existing file and says so", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = {
			files: { main: { sha: "old-sha", text: "boards: []\n" } },
			branches: {},
			pulls: [],
		};
		const { calls } = remote(state);

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result.replaces).toBe(true);
		expect(result.message).toBe(
			"opened a pull request that replaces .workbench-board.yml in acme/.github",
		);
		const [, put, pull] = writes(calls);
		expect(put?.body).toEqual({
			message: "Replace the workbench-board settings",
			content: Buffer.from(file).toString("base64"),
			branch,
			sha: "old-sha",
		});
		expect(pull?.body?.title).toBe("Replace the workbench-board settings");
		expect(String(pull?.body?.body)).toContain(
			"The file already exists on main. This pull request replaces all of it.",
		);
		expect(state.files.main?.text).toBe("boards: []\n");
	});

	it("opens no second pull request for the same proposal", async () => {
		await acceptedFile();
		const state: Remote = { files: {}, branches: {}, pulls: [] };
		const { calls } = remote(state);

		const first = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();
		const writesBefore = writes(calls).length;
		const second = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(first.created).toBe(true);
		expect(second).toEqual({
			created: false,
			pull_request: first.pull_request,
			branch: first.branch,
			message:
				"a pull request for this proposal is already open, so no second one was opened",
		});
		expect(writes(calls)).toHaveLength(writesBefore);
		expect(state.pulls).toHaveLength(1);
	});

	it("reuses the branch of an earlier run that holds the file, and only opens the pull request", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = {
			files: { [branch]: { sha: "kept", text: file } },
			branches: { [branch]: "c0ffee" },
			pulls: [],
		};
		const { calls } = remote(state);

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result.created).toBe(true);
		expect(
			writes(calls).map(({ method, path }) => `${method} ${path}`),
		).toEqual([`POST ${base}/git/refs`, `POST ${base}/pulls`]);
	});

	it("returns the open pull request when one appears while it opens its own", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = { files: {}, branches: {}, pulls: [] };
		const { calls } = remote(state, {
			[`POST ${base}/pulls`]: () => {
				state.pulls.push({
					number: 9,
					html_url: "https://github.com/acme/.github/pull/9",
					head: branch,
				});
				return {
					status: 422,
					body: { message: "A pull request already exists" },
				};
			},
		});

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result).toEqual({
			created: false,
			pull_request: {
				number: 9,
				url: "https://github.com/acme/.github/pull/9",
			},
			branch,
			message:
				"a pull request for this proposal is already open, so no second one was opened",
		});
		expect(
			writes(calls).map(({ method, path }) => `${method} ${path}`),
		).toEqual([
			`POST ${base}/git/refs`,
			`PUT ${base}/contents/.workbench-board.yml`,
			`POST ${base}/pulls`,
		]);
		expect(calls.at(-1)).toMatchObject({
			method: "GET",
			path: `${base}/pulls`,
		});
	});

	it("names the leftover branch to delete when it is already part of the default branch", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const { calls } = remote(
			{
				files: { [branch]: { sha: "kept", text: file } },
				branches: { [branch]: "c0ffee" },
				pulls: [],
			},
			{
				[`POST ${base}/pulls`]: {
					status: 422,
					body: { message: "Validation Failed" },
				},
				[`GET ${base}/compare/main...${branch}`]: {
					status: 200,
					body: { ahead_by: 0 },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			`the branch ${branch} in acme/.github is already part of main, so GitHub opens no pull request from it. Delete that branch, then run open_settings_pr again.`,
		);
		expect(
			writes(calls).map(({ method, path }) => `${method} ${path}`),
		).toEqual([`POST ${base}/git/refs`, `POST ${base}/pulls`]);
	});

	for (const [label, compare] of [
		[
			"a branch ahead of the default branch",
			{ status: 200, body: { ahead_by: 1 } },
		],
		[
			"a comparison that fails",
			{ status: 500, body: { message: "Server Error" } },
		],
	] as const) {
		it(`reports a refused pull request when none is open, with ${label}`, async () => {
			const file = await acceptedFile();
			remote(
				{ files: {}, branches: {}, pulls: [] },
				{
					[`POST ${base}/pulls`]: {
						status: 422,
						body: { message: "Validation Failed" },
					},
					[`GET ${base}/compare/main...${branchOf(file)}`]: compare,
				},
			);

			const result = await call("open_settings_pr", {
				owner: "acme",
				proposal: accepted,
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				`POST ${base}/pulls failed with 422: Validation Failed`,
			);
		});
	}

	it("reports a refused pull request when none is open", async () => {
		await acceptedFile();
		remote(
			{ files: {}, branches: {}, pulls: [] },
			{
				[`POST ${base}/pulls`]: {
					status: 422,
					body: { message: "Validation Failed" },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			`POST ${base}/pulls failed with 422: Validation Failed`,
		);
	});

	it("opens nothing when the default branch already holds the file", async () => {
		const file = await acceptedFile();
		const { calls } = remote({
			files: { main: { sha: "same", text: file } },
			branches: {},
			pulls: [],
		});

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result).toEqual({
			created: false,
			pull_request: null,
			branch: null,
			message: "main already holds this file, so no pull request is needed",
		});
		expect(writes(calls)).toEqual([]);
	});

	it("reports a missing .github repository with how to create it, and creates nothing", async () => {
		await acceptedFile();
		const { calls } = fake();

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub finds no .github repository of acme that the setup login can read, so no pull request was opened. This tool never creates that repository, because creating a repository for acme is your decision. To create it, run gh repo create acme/.github --public --add-readme, or create a repository named .github under acme on GitHub with a README. A public repository lets CI read the settings with the GitHub Actions token. Then run open_settings_pr again.",
		);
		expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
			`GET ${base}`,
		]);
	});

	it("refuses a default branch with the name of the settings branch, writing nothing", async () => {
		const file = await acceptedFile();
		const { calls } = remote(
			{ files: {}, branches: {}, pulls: [] },
			{
				[`GET ${base}`]: {
					status: 200,
					body: { default_branch: branchOf(file) },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the default branch of acme/.github has the name of the settings branch, so no pull request was opened",
		);
		expect(writes(calls)).toEqual([]);
	});

	it("reports a .github repository with no commit, and writes nothing", async () => {
		await acceptedFile();
		const { calls } = remote(
			{ files: {}, branches: {}, pulls: [] },
			{
				[`GET ${base}/git/ref/heads/main`]: {
					status: 409,
					body: { message: "Git Repository is empty." },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github has no commit on its default branch yet, so no pull request was opened. Add a first commit, such as a README, then run open_settings_pr again.",
		);
		expect(writes(calls)).toEqual([]);
	});

	it("refuses a proposal whose App id is still an input, calling nothing", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted) as Record<string, unknown> & {
			identities: Record<string, { appId: unknown }>;
		};
		const buildApp = edited.identities["build-app"];
		if (buildApp !== undefined) buildApp.appId = null;

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"fill these fields before opening a pull request: identities.build-app.appId",
		);
		expect(calls).toEqual([]);
	});

	it("refuses an invalid proposal with the loader's messages, calling nothing", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted);
		edited.boards[0].owner = "other";

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml is not valid settings:\n- boards[0].owner: the board must belong to acme, whose .github repository holds this file",
		);
		expect(calls).toEqual([]);
	});
});

describe("settings tools in CI", () => {
	for (const [tool, args] of [
		["list_boards", { owner: "acme" }],
		["propose_settings", { owner: "acme", project: 4 }],
		["open_settings_pr", { owner: "acme", proposal: accepted }],
	] as const) {
		for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }] as Record<
			string,
			string
		>[]) {
			it(`${tool} refuses with ${Object.keys(env)[0]} set, before any call`, async () => {
				const { calls, commands } = fake({
					env: { ...env, GITHUB_TOKEN: adminToken },
				});

				const result = await call(tool, args);

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"list_boards, propose_settings, open_settings_pr, open_chores_pr and check_chores act as the person who runs them, through their own gh login, so they do not run in CI. Run them on your own machine.",
				);
				expect(calls).toEqual([]);
				expect(commands).toEqual([]);
			});
		}
	}
});

describe("mapColumns", () => {
	it.each([
		[
			[
				"Needs triage",
				"Backlog",
				"To do",
				"Doing",
				"Code review",
				"Ready to merge",
				"On hold",
				"Shipped",
			],
		],
		[
			[
				"untriaged",
				"BACKLOG",
				"Up next",
				"WIP",
				"Needs review",
				"Accepted",
				"Needs input",
				"Closed",
			],
		],
		[
			[
				"New",
				"Backlog",
				"Todo",
				"In development",
				"Review",
				"Ready for merge",
				"Blocked",
				"Released",
			],
		],
		[
			[
				"Inbox",
				"Backlog",
				"Ready for development",
				"In progress",
				"In review",
				"Approved",
				"Escalated",
				"Completed",
			],
		],
	])(
		"maps the common column names %j to the eight states in order",
		(columns) => {
			const mapped = mapColumns(columns);

			expect(Object.keys(mapped.statuses)).toEqual([
				"triage",
				"backlog",
				"ready",
				"development",
				"review",
				"approved",
				"escalated",
				"done",
			]);
			expect(Object.values(mapped.statuses)).toEqual(columns);
			expect(mapped.added).toEqual([]);
			expect(mapped.unmapped).toEqual([]);
		},
	);

	it("maps Ready to the ready state and proposes a new Backlog column", () => {
		const mapped = mapColumns(["Ready"]);

		expect(mapped.statuses.ready).toBe("Ready");
		expect(mapped.statuses.backlog).toBe("Backlog");
		expect(mapped.added).toContainEqual({
			state: "backlog",
			column: "Backlog",
		});
	});
});

const singleSelect = (name: string) => ({ name, dataType: "SINGLE_SELECT" });
const numberField = (name: string) => ({ name, dataType: "NUMBER" });

const liveFields = [
	singleSelect("Status"),
	{ name: "Title", dataType: "TITLE" },
	singleSelect("Business Value"),
	singleSelect("Time Sensitive"),
	singleSelect("Risk Reduction"),
	singleSelect("Size"),
	numberField("Priority"),
	numberField("Estimate"),
	{ name: "Claimed by", dataType: "TEXT" },
];

const liveMap = {
	business_value: "Business Value",
	time_criticality: "Time Sensitive",
	risk_reduction: "Risk Reduction",
	job_size: "Size",
};

function fieldBoard(fields: FieldPage[] | Record<number, FieldPage[]>) {
	return fake({
		graphql: {
			SurveyBoard: boardsRoute({
				4: [{ repos: ["acme/api"] }],
				7: [{ repos: ["acme/docs"] }],
			}),
			SurveyFields: Array.isArray(fields)
				? fieldsRoute(fields)
				: (entry) =>
						fieldsRoute(
							(fields as Record<number, FieldPage[]>)[
								Number(entry.variables?.number)
							] ?? [{ fields: [] }],
						)(entry),
		},
	});
}

const keptMapNote =
	"The board's fields map was kept from the existing settings file of acme, so scoring goes on with the same fields.";

const unreadNote =
	"The board has more fields than were read, so a scoring field may be missing from its fields map, and two fields that fit one logical field may not be reported. Check the board's fields, and edit the board's fields map in the proposal.";

const fieldNotesIn = (answer: { notes: string[] }) =>
	answer.notes.filter((note) => /field/i.test(note));

async function proposeFor(fields: FieldPage["fields"]) {
	fieldBoard([{ fields }]);
	const result = await call("propose_settings", {
		owner: "acme",
		project: 4,
		identities: "tokens",
	});
	expect(result.isError).toBe(false);
	return result.json();
}

describe("propose_settings fields map", () => {
	it("maps the live board's four scoring fields, leaves the default Priority out, and the loader accepts the file", async () => {
		const { calls } = fieldBoard([{ fields: [...liveFields, null, {}] }]);

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
			...appIds,
		});

		expect(result.isError).toBe(false);
		const answer = result.json();
		expect(answer.proposal.boards[0].fields).toEqual(liveMap);
		expect(parseSettings(answer.file).boards[0]?.fields).toEqual(liveMap);
		expect(answer.fields).toEqual({
			"acme#4": { ...liveMap, priority: "Priority" },
		});
		expect(answer.all_fields_read).toBe(true);
		expect(answer.notes.filter((note: string) => /field/i.test(note))).toEqual(
			[],
		);
		const reads = calls.filter((entry) => entry.operation === "SurveyFields");
		expect(reads.map(({ variables, auth }) => ({ variables, auth }))).toEqual([
			{
				variables: { owner: "acme", number: 4, after: null },
				auth: adminToken,
			},
		]);
		expect(reads[0]?.query).toContain("fields(first: 100, after: $after)");
	});

	it("names a priority field that is not called Priority", async () => {
		const answer = await proposeFor([
			numberField("WSJF"),
			singleSelect("Size"),
		]);

		expect(answer.proposal.boards[0].fields).toEqual({
			priority: "WSJF",
			job_size: "Size",
		});
		expect(answer.fields).toEqual({
			"acme#4": { priority: "WSJF", job_size: "Size" },
		});
	});

	it("gives each chosen board its own fields map", async () => {
		fieldBoard({
			4: [{ fields: liveFields }],
			7: [{ fields: [singleSelect("Effort"), numberField("WSJF Score")] }],
		});

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				projects: [4, 7],
				identities: "tokens",
			})
		).json();

		expect(
			answer.proposal.boards.map(
				(board: { project: number; fields?: object }) => [
					board.project,
					board.fields,
				],
			),
		).toEqual([
			[4, liveMap],
			[7, { priority: "WSJF Score", job_size: "Effort" }],
		]);
		expect(parseSettings(answer.file).boards).toHaveLength(2);
		expect(answer.boards[1].notes).toContain(
			"The board has no field for business_value, time_criticality and risk_reduction, so scoring skips them.",
		);
	});

	it("says when two fields fit one logical field, and maps neither", async () => {
		const answer = await proposeFor([
			singleSelect("Size"),
			singleSelect("Job size"),
			singleSelect("Business Value"),
			numberField("Priority"),
			numberField("WSJF"),
		]);

		expect(answer.proposal.boards[0].fields).toEqual({
			business_value: "Business Value",
		});
		expect(answer.notes).toEqual(
			expect.arrayContaining([
				'The fields "Size", "Job size" could each be job_size, so nothing is mapped for job_size. Name the one that scoring writes as job_size in the board\'s fields map in the proposal.',
				'The fields "Priority", "WSJF" could each be priority, so nothing is mapped for priority. Name the one that scoring writes as priority in the board\'s fields map in the proposal. When the fields map leaves priority out, the number field named Priority is used.',
			]),
		);
	});

	it("names the other logical fields when the only candidates are ambiguous", async () => {
		const answer = await proposeFor([
			singleSelect("Size"),
			singleSelect("Job size"),
		]);

		expect(answer.proposal.boards[0]).not.toHaveProperty("fields");
		expect(fieldNotesIn(answer)).toEqual([
			'The fields "Size", "Job size" could each be job_size, so nothing is mapped for job_size. Name the one that scoring writes as job_size in the board\'s fields map in the proposal.',
			"The board has no field for business_value, time_criticality and risk_reduction, so scoring skips them.",
		]);
	});

	it("names the other logical fields when the only candidate has the wrong type", async () => {
		const answer = await proposeFor([numberField("Size")]);

		expect(answer.proposal.boards[0]).not.toHaveProperty("fields");
		expect(fieldNotesIn(answer)).toEqual([
			'The field "Size" could be job_size, but it is NUMBER, and scoring writes job_size as a single select, so it is not mapped.',
			"The board has no field for business_value, time_criticality and risk_reduction, so scoring skips them.",
		]);
	});

	it("maps no field of a type that scoring cannot write, and says why", async () => {
		const answer = await proposeFor([
			numberField("Size"),
			{ name: "Business Value", dataType: "TEXT" },
			singleSelect("Priority"),
			singleSelect("Risk Reduction"),
		]);

		expect(answer.proposal.boards[0].fields).toEqual({
			risk_reduction: "Risk Reduction",
		});
		expect(fieldNotesIn(answer)).toEqual([
			'The field "Priority" could be priority, but it is SINGLE_SELECT, and scoring writes priority as a number, so it is not mapped. Rename the field "Priority" on the board, or name another number field as priority in the board\'s fields map in the proposal, because setup_board cannot add the number field Priority beside it.',
			'The field "Business Value" could be business_value, but it is TEXT, and scoring writes business_value as a single select, so it is not mapped.',
			'The field "Size" could be job_size, but it is NUMBER, and scoring writes job_size as a single select, so it is not mapped.',
			"The board has no field for time_criticality, so scoring skips it.",
		]);
	});

	it("names the other number fields beside the advice to rename a single select named Priority", async () => {
		const answer = await proposeFor([
			singleSelect("Priority"),
			numberField("Rank"),
			singleSelect("Size"),
		]);

		expect(answer.proposal.boards[0].fields).toEqual({ job_size: "Size" });
		expect(fieldNotesIn(answer)).toEqual([
			'The field "Priority" could be priority, but it is SINGLE_SELECT, and scoring writes priority as a number, so it is not mapped. Rename the field "Priority" on the board, or name another number field as priority in the board\'s fields map in the proposal, because setup_board cannot add the number field Priority beside it.',
			'No number field was recognised as priority. If one of the number fields "Rank" holds it, name it as priority in the board\'s fields map in the proposal.',
			"The board has no field for business_value, time_criticality and risk_reduction, so scoring skips them.",
		]);
	});

	it("names a field of the wrong type that another field was used over", async () => {
		const answer = await proposeFor([
			numberField("Size"),
			singleSelect("Effort"),
		]);

		expect(answer.proposal.boards[0].fields).toEqual({ job_size: "Effort" });
		expect(answer.notes).toContain(
			'The field "Size" could be job_size, but it is NUMBER, and scoring writes job_size as a single select, so it is not mapped. "Effort" is used as job_size instead.',
		);
	});

	it("names the number fields that may hold priority when none is recognised", async () => {
		const answer = await proposeFor([
			singleSelect("Size"),
			numberField("Rank"),
			numberField("Estimate"),
		]);

		expect(answer.proposal.boards[0].fields).toEqual({ job_size: "Size" });
		expect(fieldNotesIn(answer)).toEqual([
			'No number field was recognised as priority. If one of the number fields "Rank" holds it, name it as priority in the board\'s fields map in the proposal. Otherwise setup_board adds a number field named Priority.',
			"The board has no field for business_value, time_criticality and risk_reduction, so scoring skips them.",
		]);
	});

	it("says nothing about priority when the board has no number field", async () => {
		const answer = await proposeFor([singleSelect("Size")]);

		expect(fieldNotesIn(answer)).toEqual([
			"The board has no field for business_value, time_criticality and risk_reduction, so scoring skips them.",
		]);
	});

	it("names only single-select fields as candidates for the four inputs", async () => {
		const answer = await proposeFor([
			singleSelect("Status"),
			singleSelect("Business Value"),
			singleSelect("Impact"),
			singleSelect("Team"),
			numberField("Rank"),
			{ name: "Notes", dataType: "TEXT" },
		]);

		expect(answer.proposal.boards[0].fields).toEqual({
			business_value: "Business Value",
		});
		expect(fieldNotesIn(answer)).toEqual([
			'No number field was recognised as priority. If one of the number fields "Rank" holds it, name it as priority in the board\'s fields map in the proposal. Otherwise setup_board adds a number field named Priority.',
			'No field was recognised as time_criticality, risk_reduction and job_size. If one of the single-select fields "Impact", "Team" holds one of them, name it in the board\'s fields map in the proposal. Otherwise scoring skips them.',
		]);
	});

	it("gives a board with no scoring field no fields map", async () => {
		const answer = await proposeFor([
			singleSelect("Status"),
			{ name: "Title", dataType: "TITLE" },
			numberField("Estimate"),
		]);

		expect(answer.proposal.boards[0]).not.toHaveProperty("fields");
		expect(answer.fields).toEqual({ "acme#4": { priority: "Priority" } });
		expect(fieldNotesIn(answer)).toEqual([
			"The board has no scoring field that was recognised, so the board gets no fields map, and triage skips scoring there.",
		]);
	});

	it("gives a board whose only scoring field is Priority no fields map, and no warning about it", async () => {
		const answer = await proposeFor([
			singleSelect("Status"),
			numberField("Priority"),
		]);

		expect(answer.proposal.boards[0]).not.toHaveProperty("fields");
		expect(fieldNotesIn(answer)).toEqual([
			"The board has no field for business_value, time_criticality, risk_reduction and job_size, so scoring skips them.",
		]);
	});

	it("reads every page of the board's fields", async () => {
		const { calls } = fieldBoard([
			{ fields: [singleSelect("Business Value")], next: "1" },
			{ fields: [singleSelect("Size")] },
		]);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(answer.proposal.boards[0].fields).toEqual({
			business_value: "Business Value",
			job_size: "Size",
		});
		expect(answer.all_fields_read).toBe(true);
		expect(
			calls
				.filter((entry) => entry.operation === "SurveyFields")
				.map((entry) => entry.variables?.after),
		).toEqual([null, "1"]);
	});

	it("says when the board has more fields than were read", async () => {
		const pages = Array.from({ length: 11 }, (_, index) => ({
			fields: index === 0 ? [singleSelect("Size")] : [],
			next: String(index + 1),
		}));
		const { calls } = fieldBoard(pages);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(
			calls.filter((entry) => entry.operation === "SurveyFields"),
		).toHaveLength(10);
		expect(answer.all_fields_read).toBe(false);
		expect(answer.proposal.boards[0].fields).toEqual({ job_size: "Size" });
		expect(answer.notes).toContain(unreadNote);
	});

	it("stops when a fields page says there is more but gives no cursor", async () => {
		const { calls } = fake({
			graphql: {
				SurveyBoard: surveyRoute("Organization", orgColumns, [
					{ repos: ["acme/api"] },
				]),
				SurveyFields: {
					status: 200,
					body: {
						data: {
							repositoryOwner: {
								projectV2: {
									fields: {
										pageInfo: { hasNextPage: true, endCursor: null },
										nodes: [singleSelect("Size")],
									},
								},
							},
						},
					},
				},
			},
		});

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(
			calls.filter((entry) => entry.operation === "SurveyFields"),
		).toHaveLength(1);
		expect(answer.all_fields_read).toBe(false);
		expect(answer.notes).toContain(unreadNote);
	});

	it("refuses when the board's fields cannot be found", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute("Organization", orgColumns, [
					{ repos: ["acme/api"] },
				]),
				SurveyFields: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: null } } },
				},
			},
		});

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toContain("GitHub finds no project acme#4");
	});
});

describe("propose_settings fields map with an existing settings file", () => {
	const settingsPath = "/repos/acme/.github/contents/.workbench-board.yml";

	function withFile(
		file: object,
		fields: FieldPage["fields"],
		options: {
			pages?: FieldPage[];
			boards?: Record<number, Page[]>;
		} = {},
	) {
		return fake({
			graphql: {
				SurveyBoard: boardsRoute(
					options.boards ?? {
						4: [{ repos: ["acme/api"] }],
						7: [{ repos: ["acme/docs"] }],
					},
				),
				SurveyFields: fieldsRoute(options.pages ?? [{ fields }]),
			},
			rest: {
				[`GET ${settingsPath}`]: {
					status: 200,
					body: {
						type: "file",
						encoding: "base64",
						content: Buffer.from(stringify(file)).toString("base64"),
					},
				},
			},
		});
	}

	const kept = { priority: "WSJF", job_size: "Effort" };

	it("keeps the board's existing fields map as it is, even when the board's fields read differently", async () => {
		withFile(
			{ ...accepted, boards: [{ ...acceptedBoard, fields: kept }] },
			liveFields,
		);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(answer.proposal.boards[0].fields).toEqual(kept);
		expect(parseSettings(answer.file).boards[0]?.fields).toEqual(kept);
		expect(
			(answer.existing_file_changes ?? []).filter((change: string) =>
				change.includes("names the field"),
			),
		).toEqual([]);
		expect(fieldNotesIn(answer)).toEqual([
			keptMapNote,
			'The kept fields map leaves out business_value ("Business Value"), time_criticality ("Time Sensitive") and risk_reduction ("Risk Reduction"), which the board has. It names "WSJF", "Effort", which the board does not have. The map stays as it is. To change it, edit the board\'s fields map in the proposal.',
		]);
	});

	it("says nothing more about a kept map that matches the board", async () => {
		withFile(
			{ ...accepted, boards: [{ ...acceptedBoard, fields: liveMap }] },
			liveFields,
		);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(answer.proposal.boards[0].fields).toEqual(liveMap);
		expect(fieldNotesIn(answer)).toEqual([keptMapNote]);
	});

	it("names a kept map's field that the board does not have, when nothing is left out", async () => {
		withFile(
			{
				...accepted,
				boards: [{ ...acceptedBoard, fields: { job_size: "Effort" } }],
			},
			[numberField("Priority")],
		);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(fieldNotesIn(answer)).toEqual([
			keptMapNote,
			'The kept fields map names "Effort", which the board does not have. The map stays as it is. To change it, edit the board\'s fields map in the proposal.',
		]);
	});

	it("keeps the map and says so when the board's fields were not all read", async () => {
		withFile(
			{ ...accepted, boards: [{ ...acceptedBoard, fields: kept }] },
			[],
			{
				pages: Array.from({ length: 11 }, (_, index) => ({
					fields: index === 0 ? [singleSelect("Business Value")] : [],
					next: String(index + 1),
				})),
			},
		);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(answer.all_fields_read).toBe(false);
		expect(answer.proposal.boards[0].fields).toEqual(kept);
		expect(fieldNotesIn(answer)).toEqual([
			unreadNote,
			keptMapNote,
			'The kept fields map leaves out business_value ("Business Value"), which the board has. The map stays as it is. To change it, edit the board\'s fields map in the proposal.',
		]);
	});

	it("gives field notes for the answer that waits for a shared repository's board", async () => {
		withFile(
			{
				...accepted,
				boards: [{ ...acceptedBoard, repos: ["acme/api"], fields: liveMap }],
			},
			[singleSelect("Size"), singleSelect("Job size")],
			{
				boards: {
					4: [{ repos: ["acme/api"] }],
					7: [{ repos: ["acme/api", "acme/docs"] }],
				},
			},
		);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				projects: [4, 7],
				identities: "tokens",
			})
		).json();

		expect(answer.proposal).toBeNull();
		expect(answer.inputs_needed).toEqual(["repo_boards.acme/api"]);
		expect(fieldNotesIn(answer.boards[0])).toEqual([
			keptMapNote,
			'The kept fields map names "Business Value", "Time Sensitive", "Risk Reduction", which the board does not have. The map stays as it is. To change it, edit the board\'s fields map once the proposal is offered.',
		]);
		expect(fieldNotesIn(answer.boards[1])).toEqual([
			'The fields "Size", "Job size" could each be job_size, so nothing is mapped for job_size. Name the one that scoring writes as job_size in the board\'s fields map once the proposal is offered.',
			"The board has no field for business_value, time_criticality and risk_reduction, so scoring skips them.",
		]);
	});

	it("reads the board's fields when the existing file maps fields only for another board", async () => {
		withFile(
			{
				...accepted,
				boards: [
					{ ...acceptedBoard, repos: ["acme/api"] },
					{ ...acceptedBoard, project: 7, repos: ["acme/docs"], fields: kept },
				],
			},
			liveFields,
		);

		const answer = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(answer.proposal.boards[0].fields).toEqual(liveMap);
		expect(answer.notes).not.toContain(
			"The board's fields map was kept from the existing settings file of acme, so scoring goes on with the same fields.",
		);
		expect(answer.existing_file_changes).toEqual(
			expect.arrayContaining([
				'The board acme#4 names the field job_size nothing in the existing settings file and "Size" in this proposal.',
			]),
		);
	});
});

describe("mapFields", () => {
	it.each([
		["Business value", "business_value"],
		["time-sensitive", "time_criticality"],
		["Time Criticality", "time_criticality"],
		["Urgency", "time_criticality"],
		["RR/OE", "risk_reduction"],
		["Risk Reduction & Opportunity Enablement", "risk_reduction"],
		["Job Size", "job_size"],
		["effort", "job_size"],
	])("recognises %s as %s", (name, logical) => {
		expect(mapFields([singleSelectField(name)]).fields).toEqual({
			[logical]: name,
		});
	});

	it("maps a number field named in another case than Priority, because only the exact name is the default", () => {
		expect(mapFields([{ name: "PRIORITY", type: "NUMBER" }]).fields).toEqual({
			priority: "PRIORITY",
		});
	});

	it("never takes Estimate as the job size", () => {
		const mapped = mapFields([
			{ name: "Estimate", type: "NUMBER" },
			singleSelectField("Estimate points"),
		]);

		expect(mapped.fields).toBeUndefined();
		expect(mapped.unrecognised).toContain("job_size");
	});
});

function singleSelectField(name: string) {
	return { name, type: "SINGLE_SELECT" };
}
